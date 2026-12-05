import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { syncHomebox, testHomeboxConnection } from '../src/services/integrations/homebox';
import { encryptCredentials } from '../src/utils/crypto';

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
            const items = entities.slice((page - 1) * pageSize, page * pageSize).map((entity) => ({
                id: entity.id, name: entity.name, archived: Boolean(entity.archived),
                entityType: { isLocation: Boolean(entity.isLocation) },
            }));
            return reply(res, 200, { items, page, pageSize, total: entities.length });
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
        `SELECT title, description, start_time::text AS start, end_time::text AS "end", is_all_day, external_uid
         FROM appointments WHERE user_id = $1 ORDER BY start_time, title`,
        [userId]
    )).rows;

describe('syncing Homebox into the calendar', () => {
    it('adds the planned maintenance and the running warranties as all-day appointments', async () => {
        expect(await sync()).toEqual({ imported: 2, errors: 0 });
        expect(await calendar()).toEqual([
            {
                title: 'Drill: Replace brushes', description: `Carbon brushes\n\n${baseUrl}/item/drill`,
                start: '2099-01-15 00:00:00', end: '2099-01-15 23:59:00', is_all_day: true, external_uid: 'homebox:maintenance:m1',
            },
            {
                title: 'Warranty ends: Drill', description: `Receipt in the drawer\n\n${baseUrl}/item/drill`,
                start: '2099-04-30 00:00:00', end: '2099-04-30 23:59:00', is_all_day: true, external_uid: 'homebox:warranty:drill',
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
        const uids = (await calendar()).map((row) => row.external_uid);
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
            `INSERT INTO appointments (title, start_time, end_time, user_id, external_uid)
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
