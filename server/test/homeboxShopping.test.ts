import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { encryptCredentials } from '../src/utils/crypto';

// A bought shopping item added to the family's Homebox inventory with one
// button, against a stand-in for Homebox's REST API (/api/v1).

const KEY = 'homebox-test-key';

interface Received {
    method: string;
    path: string;
    authorization?: string;
    body: unknown;
}

let received: Received[];
let failCreate: boolean;
let createDelayMs: number;
let homebox: http.Server;
let baseUrl: string;
let userId: string;
let token: string;

beforeAll(async () => {
    await startSuite();
    homebox = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : null;
            received.push({ method: req.method ?? '', path: req.url ?? '', authorization: req.headers.authorization, body });
            const reply = (status: number, payload: unknown) => {
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(payload));
            };
            if (req.headers.authorization !== `Bearer ${KEY}`) return reply(401, { error: 'unauthorized' });
            if (req.method === 'POST' && req.url === '/api/v1/entities') {
                if (failCreate) return reply(500, { error: 'boom' });
                const answer = () => reply(201, { id: `entity-${received.length}`, name: body.name, quantity: body.quantity ?? 1 });
                return createDelayMs ? void setTimeout(answer, createDelayMs) : answer();
            }
            return reply(404, { error: 'not found' });
        });
    });
    await new Promise<void>((resolve) => homebox.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(homebox.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise<void>((resolve) => homebox.close(() => resolve()));
    await stopSuite();
});

const connect = (family: string, url = baseUrl) => query(
    `INSERT INTO integrations (family_id, type, display_name, base_url, encrypted_credentials, config, status)
     VALUES ($1, 'homebox', 'Homebox', $2, $3, '{}'::jsonb, 'connected')`,
    [family, url, encryptCredentials({ apiKey: KEY })]
);

const addItem = async (family: string, fields: Record<string, unknown> = {}) => (await query(
    `INSERT INTO shopping_items (user_id, name, category, quantity, unit, notes, is_checked)
     VALUES ($1, $2, 'Menage', $3, $4, $5, $6) RETURNING id`,
    [family, fields.name ?? 'Drill', fields.quantity ?? null, fields.unit ?? null, fields.notes ?? null, fields.is_checked ?? true]
)).rows[0].id as string;

const send = (id: string, as = token) =>
    request(app).post(`/api/shopping/${id}/homebox`).set('Authorization', `Bearer ${as}`).send({});

const storedId = async (id: string) =>
    (await query('SELECT homebox_entity_id FROM shopping_items WHERE id = $1', [id])).rows[0].homebox_entity_id;

beforeEach(async () => {
    await resetState();
    received = [];
    failCreate = false;
    createDelayMs = 0;
    const registered = await registerWithPassword('parent@example.org');
    userId = registered.user.id;
    token = registered.token;
});

describe('adding a bought item to Homebox', () => {
    it('creates the item with the key, keeps its id and answers its page', async () => {
        await connect(userId);
        const id = await addItem(userId, { name: 'Cordless drill', quantity: 2, notes: 'Bosch, 18 V' });

        const response = await send(id);
        expect(response.status).toBe(200);
        expect(received).toEqual([{
            method: 'POST', path: '/api/v1/entities', authorization: `Bearer ${KEY}`,
            body: { name: 'Cordless drill', description: 'Bosch, 18 V', quantity: 2 },
        }]);
        expect(response.body.data).toMatchObject({
            id, homebox_entity_id: 'entity-1', homebox_url: `${baseUrl}/item/entity-1`,
        });
        expect(await storedId(id)).toBe('entity-1');

        const listed = await request(app).get('/api/shopping').set('Authorization', `Bearer ${token}`);
        expect(listed.body.data[0].homebox_entity_id).toBe('entity-1');
    });

    it('writes an amount that is not a count into the description, and Homebox counts one', async () => {
        await connect(userId);
        const flour = await addItem(userId, { name: 'Flour', quantity: 500, unit: 'g', notes: 'Type 55' });
        const milk = await addItem(userId, { name: 'Milk', quantity: 1.5 });
        expect((await send(flour)).status).toBe(200);
        expect((await send(milk)).status).toBe(200);
        expect(received.map((entry) => entry.body)).toEqual([
            { name: 'Flour', description: '500 g\n\nType 55' },
            { name: 'Milk', description: '1.5' },
        ]);
    });

    it('sends no quantity and an empty description when the item has neither', async () => {
        await connect(userId);
        const id = await addItem(userId, { name: 'Soap' });
        expect((await send(id)).status).toBe(200);
        expect(received[0].body).toEqual({ name: 'Soap', description: '' });
    });

    it('refuses an item not bought yet', async () => {
        await connect(userId);
        const id = await addItem(userId, { is_checked: false });
        expect((await send(id)).status).toBe(409);
        expect(received).toEqual([]);
    });

    it('adds an item only once', async () => {
        await connect(userId);
        const id = await addItem(userId);
        expect((await send(id)).status).toBe(200);
        expect((await send(id)).status).toBe(409);
        expect(received).toHaveLength(1);
        expect(await storedId(id)).toBe('entity-1');
    });

    it('creates one Homebox item when two clicks arrive at once', async () => {
        await connect(userId);
        const id = await addItem(userId);
        createDelayMs = 200;
        const statuses = (await Promise.all([send(id), send(id)])).map((response) => response.status).sort();
        expect(statuses).toEqual([200, 409]);
        expect(received.filter((entry) => entry.method === 'POST')).toHaveLength(1);
        expect(await storedId(id)).toMatch(/^entity-/);
    });

    it('does not reach the item of another family', async () => {
        await connect(userId);
        const other = await registerWithPassword('other@example.org');
        const id = await addItem(other.user.id);
        expect((await send(id)).status).toBe(404);
        expect(received).toEqual([]);
        expect(await storedId(id)).toBeNull();
    });

    it('answers 404 without a Homebox integration', async () => {
        const id = await addItem(userId);
        expect((await send(id)).status).toBe(404);
        expect(await storedId(id)).toBeNull();
    });

    it('refuses an unsafe Homebox address', async () => {
        await connect(userId, 'http://169.254.169.254');
        const id = await addItem(userId);
        expect((await send(id)).status).toBe(400);
        expect(await storedId(id)).toBeNull();
    });

    it('stores nothing when Homebox fails', async () => {
        await connect(userId);
        failCreate = true;
        const id = await addItem(userId);
        const response = await send(id);
        expect(response.status).toBe(502);
        expect(response.body.success).toBe(false);
        expect(await storedId(id)).toBeNull();
    });
});
