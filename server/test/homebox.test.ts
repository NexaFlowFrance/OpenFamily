import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { syncHomebox, testHomeboxConnection } from '../src/services/integrations/homebox';
import { encryptCredentials } from '../src/utils/crypto';
import { issueAccessToken } from '../src/lib/authTokens';

// Homebox maintenance and warranty end dates as calendar appointments, read
// from a stand-in for Homebox's REST API (/api/v1).

const KEY = 'homebox-test-key';

interface Entity {
    id: string;
    name: string;
    archived?: boolean;
    isLocation?: boolean;
    warrantyExpires?: string;
    lifetimeWarranty?: boolean;
    warrantyDetails?: string;
    description?: string;
    quantity?: number;
    location?: string;
    tags?: string[];
}

interface Maintenance {
    id: string;
    name: string;
    description?: string;
    scheduledDate: string;
    completedDate: string;
    itemID: string;
    itemName: string;
}

let entities: Entity[];
let maintenance: Maintenance[];
let failEntity: string | null;
let failSearch: boolean;
let paths: string[];
let homebox: http.Server;
let baseUrl: string;
let userId: string;
let token: string;

const reply = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
};

beforeAll(async () => {
    await startSuite();
    homebox = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://homebox');
        paths.push(`${url.pathname}${url.search}`);
        if (url.pathname === '/api/v1/status') return reply(res, 200, { health: true, build: { version: 'v0.27.1' } });
        if (req.headers.authorization !== `Bearer ${KEY}`) return reply(res, 401, { error: 'unauthorized' });
        if (url.pathname === '/api/v1/users/self') return reply(res, 200, { item: { name: 'Raine' } });
        if (url.pathname === '/api/v1/maintenance') {
            // Like Homebox 0.27: no status, no list.
            if (url.searchParams.get('status') !== 'scheduled') return reply(res, 500, { error: 'unknown status' });
            return reply(res, 200, maintenance.filter((entry) => !entry.completedDate));
        }
        if (url.pathname === '/api/v1/entities') {
            const page = Number(url.searchParams.get('page') ?? 1);
            const pageSize = Number(url.searchParams.get('pageSize') ?? 50);
            const q = (url.searchParams.get('q') ?? '').toLowerCase();
            if (q && failSearch) return reply(res, 500, { error: 'boom' });
            const found = q ? entities.filter((entity) => entity.name.toLowerCase().includes(q)) : entities;
            const items = found.slice((page - 1) * pageSize, page * pageSize).map((entity) => ({
                id: entity.id, assetId: '000-001', name: entity.name, description: entity.description ?? '',
                quantity: entity.quantity ?? 1, insured: false, purchasePrice: 0, soldDate: '',
                archived: Boolean(entity.archived),
                entityType: { isLocation: Boolean(entity.isLocation) },
                // Like Homebox 0.27: a list names what holds the item as `parent`, and has no `location`.
                ...(entity.location ? { parent: { id: `loc-${entity.location}`, name: entity.location, entityType: { isLocation: true } } } : {}),
                tags: (entity.tags ?? []).map((name) => ({ id: `tag-${name}`, name, color: '' })),
            }));
            return reply(res, 200, { items, page, pageSize, total: found.length });
        }
        const one = /^\/api\/v1\/entities\/([^/]+)$/.exec(url.pathname);
        if (one) {
            if (one[1] === failEntity) return reply(res, 500, { error: 'boom' });
            const entity = entities.find((candidate) => candidate.id === one[1]);
            if (!entity) return reply(res, 404, { error: 'not found' });
            return reply(res, 200, { warrantyExpires: '', lifetimeWarranty: false, warrantyDetails: '', ...entity });
        }
        return reply(res, 404, { error: 'not found' });
    });
    await new Promise<void>((resolve) => homebox.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(homebox.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise<void>((resolve) => homebox.close(() => resolve()));
    await stopSuite();
});

beforeEach(async () => {
    await resetState();
    paths = [];
    failEntity = null;
    failSearch = false;
    entities = [
        { id: 'drill', name: 'Drill', warrantyExpires: '2099-04-30', warrantyDetails: 'Receipt in the drawer' },
        { id: 'kettle', name: 'Kettle', warrantyExpires: '2001-01-01' },
        { id: 'safe', name: 'Safe', warrantyExpires: '2099-01-01', lifetimeWarranty: true },
        { id: 'old-tv', name: 'Old TV', warrantyExpires: '2099-02-02', archived: true },
        { id: 'garage', name: 'Garage', warrantyExpires: '2099-03-03', isLocation: true },
        { id: 'sofa', name: 'Sofa' },
    ];
    maintenance = [
        { id: 'm1', name: 'Replace brushes', description: 'Carbon brushes', scheduledDate: '2099-01-15', completedDate: '', itemID: 'drill', itemName: 'Drill' },
        { id: 'm2', name: 'Descale', scheduledDate: '2099-01-10', completedDate: '2099-01-11', itemID: 'kettle', itemName: 'Kettle' },
    ];
    const registered = await registerWithPassword('parent@example.org');
    userId = registered.user.id;
    token = registered.token;
    await query("UPDATE users SET language = 'en' WHERE id = $1", [userId]);
});

const sync = (key = KEY) => syncHomebox('integration-id', userId, baseUrl, encryptCredentials({ apiKey: key }));

const calendar = async () =>
    (await query(
        `SELECT title, description, start_time::text AS start, end_time::text AS "end", is_all_day, caldav_uid
         FROM appointments WHERE user_id = $1 ORDER BY start_time, title`,
        [userId]
    )).rows;

describe('syncing Homebox into the calendar', () => {
    it('adds the planned maintenance and the running warranties as all-day appointments', async () => {
        expect(await sync()).toEqual({ imported: 2, errors: 0 });
        expect(await calendar()).toEqual([
            {
                title: 'Drill: Replace brushes', description: `Carbon brushes\n\n${baseUrl}/item/drill`,
                start: '2099-01-15 00:00:00', end: '2099-01-15 23:59:00', is_all_day: true, caldav_uid: 'homebox:maintenance:m1',
            },
            {
                title: 'Warranty ends: Drill', description: `Receipt in the drawer\n\n${baseUrl}/item/drill`,
                start: '2099-04-30 00:00:00', end: '2099-04-30 23:59:00', is_all_day: true, caldav_uid: 'homebox:warranty:drill',
            },
        ]);
        expect(paths).toContain('/api/v1/maintenance?status=scheduled');
    });

    it('writes the titles in the family language', async () => {
        await query("UPDATE users SET language = 'fr' WHERE id = $1", [userId]);
        await sync();
        expect((await calendar()).map((row) => row.title)).toEqual(['Drill : Replace brushes', 'Fin de garantie : Drill']);
    });

    it('leaves out done maintenance, lifetime and past warranties, archived items and locations', async () => {
        await sync();
        const uids = (await calendar()).map((row) => row.caldav_uid);
        expect(uids).not.toContain('homebox:maintenance:m2');
        for (const id of ['kettle', 'safe', 'old-tv', 'garage', 'sofa']) expect(uids).not.toContain(`homebox:warranty:${id}`);
        expect(paths).not.toContain('/api/v1/entities/old-tv');
        expect(paths).not.toContain('/api/v1/entities/garage');
    });

    it('reads every page of a large inventory', async () => {
        entities = Array.from({ length: 230 }, (_, i) => ({ id: `item-${i}`, name: `Item ${i}`, warrantyExpires: '2099-06-01' }));
        maintenance = [];
        expect(await sync()).toEqual({ imported: 230, errors: 0 });
    });

    it('changes nothing when nothing changed, and follows what changed in Homebox', async () => {
        await sync();
        expect(await sync()).toEqual({ imported: 0, errors: 0 });

        maintenance[0].scheduledDate = '2099-02-20';
        entities[0].name = 'Cordless drill';
        maintenance[0].itemName = 'Cordless drill';
        expect(await sync()).toEqual({ imported: 2, errors: 0 });
        expect((await calendar()).map((row) => [row.title, row.start])).toEqual([
            ['Cordless drill: Replace brushes', '2099-02-20 00:00:00'],
            ['Warranty ends: Cordless drill', '2099-04-30 00:00:00'],
        ]);

        maintenance[0].completedDate = '2099-02-20';
        entities[0].warrantyExpires = '';
        await sync();
        expect(await calendar()).toEqual([]);
    });

    it('leaves the other appointments alone', async () => {
        await query(
            `INSERT INTO appointments (title, start_time, end_time, user_id, caldav_uid)
             VALUES ('Dentist', '2099-01-01 09:00', '2099-01-01 10:00', $1, NULL),
                    ('Imported', '2099-01-02 09:00', '2099-01-02 10:00', $1, 'event@example.org')`,
            [userId]
        );
        await sync();
        entities = [];
        maintenance = [];
        await sync();
        expect((await calendar()).map((row) => row.title)).toEqual(['Dentist', 'Imported']);
    });

    it('keeps one appointment per date after the family data is restored', async () => {
        await sync();
        const synced = await calendar();
        // An import keeps caldav_uid but not the fingerprint, and gives new ids.
        const rows = await query(
            `SELECT title, start_time, end_time, is_all_day, caldav_uid FROM appointments WHERE user_id = $1`,
            [userId]
        );
        await query('DELETE FROM appointments WHERE user_id = $1', [userId]);
        for (const row of rows.rows) {
            await query(
                `INSERT INTO appointments (title, start_time, end_time, is_all_day, caldav_uid, user_id)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [row.title, row.start_time, row.end_time, row.is_all_day, row.caldav_uid, userId]
            );
        }
        await sync();
        expect(await calendar()).toEqual(synced);
    });

    it('changes nothing when a read fails', async () => {
        await sync();
        const before = await calendar();
        maintenance = [];
        failEntity = 'drill';
        await expect(sync()).rejects.toThrow('Homebox API error: 500');
        expect(await calendar()).toEqual(before);
    });

    it('refuses a wrong key', async () => {
        await expect(sync('wrong')).rejects.toThrow('Homebox API error: 401');
        expect(await calendar()).toEqual([]);
    });
});

describe('testing the connection', () => {
    it('names the version and the account', async () => {
        expect(await testHomeboxConnection(baseUrl, KEY)).toEqual({ success: true, message: 'Connecte a Homebox v0.27.1 (Raine)' });
    });

    it('says when the key is refused', async () => {
        expect(await testHomeboxConnection(baseUrl, 'wrong')).toEqual({ success: false, message: 'Cle API refusee' });
    });
});

describe('disconnecting Homebox', () => {
    it('takes its appointments out of the calendar', async () => {
        const created = await query(
            `INSERT INTO integrations (family_id, type, display_name, base_url, encrypted_credentials, config, status)
             VALUES ($1, 'homebox', 'Homebox', $2, $3, '{}'::jsonb, 'connected') RETURNING id`,
            [userId, baseUrl, encryptCredentials({ apiKey: KEY })]
        );
        await sync();
        expect(await calendar()).toHaveLength(2);

        const response = await request(app).delete(`/api/integrations/${created.rows[0].id}`).set('Authorization', `Bearer ${token}`);
        expect(response.status).toBe(200);
        expect(await calendar()).toEqual([]);
    });
});


describe('searching Homebox', () => {
    const connect = (url = baseUrl, key = KEY) => query(
        `INSERT INTO integrations (family_id, type, display_name, base_url, encrypted_credentials, config, status)
         VALUES ($1, 'homebox', 'Homebox', $2, $3, '{}'::jsonb, 'connected')`,
        [userId, url, encryptCredentials({ apiKey: key })]
    );
    const search = (q: string | null, as = token) => {
        const req = request(app).get(`/api/integrations/homebox/search${q === null ? '' : `?q=${encodeURIComponent(q)}`}`);
        return as ? req.set('Authorization', `Bearer ${as}`) : req;
    };

    beforeEach(() => {
        entities = [
            { id: 'drill', name: 'Cordless drill', description: '  18 V, two batteries ', quantity: 2, location: 'Garage', tags: ['Tools', 'Power'] },
            { id: 'bits', name: 'Drill bits', quantity: 1 },
            { id: 'old-drill', name: 'Old drill', archived: true },
            { id: 'drill-shelf', name: 'Drill shelf', isLocation: true },
            { id: 'kettle', name: 'Kettle', location: 'Kitchen' },
        ];
    });

    it('answers the matching items, trimmed, with a link into Homebox', async () => {
        await connect();
        const response = await search('  drill ');
        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            success: true,
            data: [
                {
                    id: 'drill', name: 'Cordless drill', description: '18 V, two batteries', quantity: 2,
                    location: 'Garage', tags: ['Tools', 'Power'], url: `${baseUrl}/item/drill`,
                },
                { id: 'bits', name: 'Drill bits', description: '', quantity: 1, location: null, tags: [], url: `${baseUrl}/item/bits` },
            ],
        });
        // Asked once, with the words as typed (trimmed) and a page of 20.
        expect(paths).toEqual(['/api/v1/entities?q=drill&pageSize=20']);
        expect(JSON.stringify(response.body)).not.toContain(KEY);
    });

    it('passes the words on encoded', async () => {
        await connect();
        await search('saw & glue?');
        expect(paths).toEqual(['/api/v1/entities?q=saw%20%26%20glue%3F&pageSize=20']);
    });

    it('is open to every member of the family, children too', async () => {
        await connect();
        const created = await query(
            `INSERT INTO users (email, name, role, family_owner_id) VALUES ('child@example.org', 'Mia', 'enfant', $1)
             RETURNING id, family_owner_id, token_version`,
            [userId]
        );
        const child = issueAccessToken(created.rows[0]);
        const response = await search('kettle', child);
        expect(response.status).toBe(200);
        expect(response.body.data.map((item: { id: string }) => item.id)).toEqual(['kettle']);
    });

    it('wants words to look for', async () => {
        await connect();
        for (const q of [null, '', '   ', 'x'.repeat(101)]) {
            expect((await search(q)).status, String(q)).toBe(400);
        }
        expect((await search('x'.repeat(100))).status).toBe(200);
        expect(paths.filter((path) => path.startsWith('/api/v1/entities'))).toHaveLength(1);
    });

    it('says when the family has no Homebox', async () => {
        const response = await search('drill');
        expect(response.status).toBe(404);
        expect(paths).toEqual([]);
    });

    it('refuses an address it may not call', async () => {
        await connect('ftp://homebox.example.org');
        expect((await search('drill')).status).toBe(400);
    });

    it('says when Homebox fails or refuses the key', async () => {
        await connect();
        failSearch = true;
        const failing = await search('drill');
        expect(failing.status).toBe(502);
        expect(failing.body).toEqual({ success: false, error: 'Homebox indisponible' });

        failSearch = false;
        await query("UPDATE integrations SET encrypted_credentials = $2 WHERE family_id = $1", [userId, encryptCredentials({ apiKey: 'wrong' })]);
        expect((await search('drill')).status).toBe(502);
    });

    it('needs a signed-in account', async () => {
        await connect();
        expect((await search('drill', '')).status).toBe(401);
        expect(paths).toEqual([]);
    });
});
