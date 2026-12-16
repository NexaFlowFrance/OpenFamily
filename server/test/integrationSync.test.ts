import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { encryptCredentials } from '../src/utils/crypto';
import { pantryLocation } from '../src/services/integrations/grocy';
import { mealieShoppingLine, splitMealieNote } from '../src/services/integrations/mealie';
import { runDueIntegrationSyncs } from '../src/lib/integrationSync';

// Issues #176 (syncs that run by themselves), #177 (Mealie's shopping lists,
// with amounts and units) and #178 (Grocy's stock in the pantry), against
// stand-ins for Grocy's and Mealie's APIs.

const GROCY_KEY = 'grocy-test-key';
const MEALIE_KEY = 'mealie-test-key';

let grocyShopping: Array<Record<string, unknown>>;
let grocyStock: Array<Record<string, unknown>>;
let mealieLists: Record<string, Array<Record<string, unknown>>>;
let mealieScope: 'households' | 'groups';
let calls: string[];
let server: http.Server;
let baseUrl: string;
let userId: string;
let token: string;

const reply = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
};

beforeAll(async () => {
    await startSuite();
    server = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://stand-in');
        calls.push(url.pathname);
        // Grocy
        if (url.pathname.startsWith('/grocy/')) {
            if (req.headers['grocy-api-key'] !== GROCY_KEY) return reply(res, 401, { error_message: 'unauthorized' });
            const path = url.pathname.slice('/grocy'.length);
            if (path === '/api/objects/shopping_list') return reply(res, 200, grocyShopping);
            if (path === '/api/objects/products') return reply(res, 200, [
                { id: 1, name: 'Milk', location_id: 2, qu_id_stock: 3, qu_id_purchase: 3 },
                { id: 2, name: 'Peas', location_id: 4, qu_id_stock: 5, qu_id_purchase: 5 },
                { id: 3, name: 'Rice', location_id: 1, qu_id_stock: 6, qu_id_purchase: 6 },
            ]);
            // Grocy 4 answers some numbers as strings.
            if (path === '/api/objects/quantity_units') return reply(res, 200, [
                { id: '3', name: 'Bottle', name_plural: 'Bottles' },
                { id: '5', name: 'Pack', name_plural: 'Packs' },
                { id: '6', name: 'Gram', name_plural: 'Grams' },
            ]);
            if (path === '/api/objects/locations') return reply(res, 200, [
                { id: 1, name: 'Pantry', is_freezer: 0 },
                { id: 2, name: 'Fridge', is_freezer: 0 },
                { id: 4, name: 'Chest', is_freezer: '1' },
            ]);
            if (path === '/api/stock') return reply(res, 200, grocyStock);
            return reply(res, 404, {});
        }
        // Mealie
        if (url.pathname.startsWith('/mealie/')) {
            if (req.headers.authorization !== `Bearer ${MEALIE_KEY}`) return reply(res, 401, { detail: 'unauthorized' });
            const path = url.pathname.slice('/mealie'.length);
            if (path === '/api/recipes') return reply(res, 200, { items: [], page: 1, per_page: 50, total: 0, total_pages: 0 });
            const prefix = `/api/${mealieScope}/shopping/lists`;
            if (path === prefix) return reply(res, 200, { items: Object.keys(mealieLists).map((id) => ({ id, name: id })) });
            if (path.startsWith(`${prefix}/`)) {
                const id = decodeURIComponent(path.slice(prefix.length + 1));
                return reply(res, 200, { id, listItems: mealieLists[id] ?? [] });
            }
            return reply(res, 404, { detail: 'Not Found' });
        }
        return reply(res, 404, {});
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopSuite();
});

beforeEach(async () => {
    await resetState();
    calls = [];
    mealieScope = 'households';
    grocyShopping = [
        { id: 10, product_id: 1, amount: 2, qu_id: 3, note: 'the organic one', done: 0 },
        { id: 11, product_id: null, amount: 1, note: 'Birthday candles', done: 0 },
    ];
    grocyStock = [
        { product_id: 1, amount: '2', best_before_date: '2099-01-05', product: { id: 1, name: 'Milk', location_id: 2, qu_id_stock: 3 } },
        { product_id: 2, amount: 1, best_before_date: '2999-12-31', product: { id: 2, name: 'Peas', location_id: 4, qu_id_stock: 5 } },
        { product_id: 3, amount: 500, best_before_date: '2099-06-01', product: { id: 3, name: 'Rice', location_id: 1, qu_id_stock: 6 } },
    ];
    mealieLists = {
        weekly: [
            { id: 'm1', checked: false, quantity: 2, unit: { name: 'cup', pluralName: 'cups' }, food: { name: 'flour' }, note: '' },
            { id: 'm2', checked: false, quantity: 1, note: '3 eggs' },
            { id: 'm3', checked: true, quantity: 1, food: { name: 'salt' } },
        ],
    };
    const registered = await registerWithPassword('parent@example.org');
    userId = registered.user.id;
    token = registered.token;
});

const connect = async (type: 'grocy' | 'mealie') => {
    const res = await request(app)
        .post('/api/integrations')
        .set('Authorization', `Bearer ${token}`)
        .send({ type, base_url: `${baseUrl}/${type}`, apiKey: type === 'grocy' ? GROCY_KEY : MEALIE_KEY });
    expect(res.status).toBe(200);
    return res.body.data.id as string;
};

const sync = (id: string) => request(app).post(`/api/integrations/${id}/sync`).set('Authorization', `Bearer ${token}`);

const shopping = async () =>
    (await query(
        'SELECT name, quantity::float AS quantity, unit, notes FROM shopping_items WHERE user_id = $1 ORDER BY name',
        [userId]
    )).rows;

const pantry = async () =>
    (await query(
        `SELECT name, quantity::float AS quantity, unit, location, expires_on::text AS expires_on, grocy_product_id
         FROM pantry_items WHERE user_id = $1 ORDER BY name`,
        [userId]
    )).rows;

describe('Grocy', () => {
    it('brings over the shopping list with amounts and units, and the stock into the pantry', async () => {
        const id = await connect('grocy');
        const res = await sync(id);
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({ imported: 2, errors: 0, stock: 3 });
        expect(await shopping()).toEqual([
            { name: 'Birthday candles', quantity: 1, unit: null, notes: null },
            { name: 'Milk', quantity: 2, unit: 'Bottles', notes: 'the organic one' },
        ]);
        expect(await pantry()).toEqual([
            { name: 'Milk', quantity: 2, unit: 'Bottles', location: 'fridge', expires_on: '2099-01-05', grocy_product_id: '1' },
            { name: 'Peas', quantity: 1, unit: 'Pack', location: 'freezer', expires_on: null, grocy_product_id: '2' },
            { name: 'Rice', quantity: 500, unit: 'Grams', location: 'cupboard', expires_on: '2099-06-01', grocy_product_id: '3' },
        ]);
    });

    it('keeps the pantry in step with the stock, and leaves what was added by hand', async () => {
        await query("INSERT INTO pantry_items (user_id, name, location) VALUES ($1, 'Jam', 'cupboard'), ($1, 'rice', 'cupboard')", [userId]);
        const id = await connect('grocy');
        await sync(id);
        // The hand-made "rice" became Grocy's Rice rather than a second line.
        expect((await pantry()).map((item) => [item.name, item.grocy_product_id])).toEqual([
            ['Jam', null], ['Milk', '1'], ['Peas', '2'], ['Rice', '3'],
        ]);

        grocyStock = grocyStock.filter((entry) => entry.product_id !== 2);
        grocyStock[0] = { ...grocyStock[0], amount: 1 };
        await sync(id);
        expect((await pantry()).map((item) => [item.name, item.quantity, item.unit])).toEqual([
            ['Jam', null, null], ['Milk', 1, 'Bottle'], ['Rice', 500, 'Grams'],
        ]);
    });

    it('does not bring back an item ticked or removed here', async () => {
        const id = await connect('grocy');
        await sync(id);
        await query("DELETE FROM shopping_items WHERE user_id = $1 AND name = 'Milk'", [userId]);
        await query("UPDATE shopping_items SET is_checked = true WHERE user_id = $1", [userId]);
        const again = await sync(id);
        expect(again.body.data.imported).toBe(0);
        expect((await shopping()).map((item) => item.name)).toEqual(['Birthday candles']);

        // Milk asked for again in Grocy is a new line there: it comes over.
        grocyShopping.push({ id: 12, product_id: 1, amount: 1, qu_id: 3, done: 0 });
        expect((await sync(id)).body.data.imported).toBe(1);
    });

    it('places a location by what it is', () => {
        expect(pantryLocation({ id: 1, name: 'Réfrigérateur' })).toBe('fridge');
        expect(pantryLocation({ id: 1, name: 'Kühlschrank' })).toBe('fridge');
        expect(pantryLocation({ id: 1, name: 'Garage', is_freezer: 1 })).toBe('freezer');
        expect(pantryLocation({ id: 1, name: 'Cellar' })).toBe('cupboard');
        expect(pantryLocation(undefined)).toBe('cupboard');
    });
});

describe('Mealie shopping lists', () => {
    it('brings over what is left to buy, with the amounts Mealie parsed and those a note starts with', async () => {
        const id = await connect('mealie');
        const res = await sync(id);
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({ imported: 0, errors: 0, shopping: 2 });
        expect(await shopping()).toEqual([
            { name: 'Eggs', quantity: 3, unit: null, notes: null },
            { name: 'flour', quantity: 2, unit: 'cups', notes: null },
        ]);
        expect((await sync(id)).body.data.shopping).toBe(0);
    });

    it('reads the lists of Mealie 1, kept per group', async () => {
        mealieScope = 'groups';
        const id = await connect('mealie');
        expect((await sync(id)).body.data.shopping).toBe(2);
        expect(calls).toContain('/mealie/api/households/shopping/lists');
        expect(calls).toContain('/mealie/api/groups/shopping/lists/weekly');
    });

    it('turns a line into a name, an amount and a unit', () => {
        expect(mealieShoppingLine({ id: 'a', quantity: 1, unit: { name: 'tablespoon', abbreviation: 'tbsp', useAbbreviation: true }, food: { name: 'oil' } }))
            .toEqual({ name: 'oil', quantity: 1, unit: 'tbsp', notes: null });
        expect(mealieShoppingLine({ id: 'b', quantity: 3, food: { name: 'onion', pluralName: 'onions' }, note: 'red' }))
            .toEqual({ name: 'onions', quantity: 3, unit: null, notes: 'red' });
        expect(mealieShoppingLine({ id: 'c', quantity: 1, note: '' })).toBeNull();
        expect(splitMealieNote('500 g farine')).toEqual({ name: 'Farine', quantity: 500, unit: 'g' });
        expect(splitMealieNote("2 c. à s. d'huile")).toEqual({ name: 'Huile', quantity: 2, unit: 'c. à s.' });
        expect(splitMealieNote('1/2 lemon')).toEqual({ name: 'Lemon', quantity: 0.5, unit: null });
        expect(splitMealieNote('Salt and pepper')).toEqual({ name: 'Salt and pepper', quantity: null, unit: null });
        expect(splitMealieNote('12')).toEqual({ name: '12', quantity: null, unit: null });
    });
});

describe('syncs that run by themselves', () => {
    const setAuto = (id: string, hours: unknown) =>
        request(app).put(`/api/integrations/${id}/auto-sync`).set('Authorization', `Bearer ${token}`).send({ hours });

    it('is off until a parent chooses an interval, and accepts only the offered ones', async () => {
        const id = await connect('grocy');
        const list = await request(app).get('/api/integrations').set('Authorization', `Bearer ${token}`);
        expect(list.body.data[0].auto_sync_hours).toBe(0);
        expect((await setAuto(id, 5)).status).toBe(400);
        expect((await setAuto(id, 6)).body.data.auto_sync_hours).toBe(6);
        expect((await setAuto('00000000-0000-4000-8000-000000000000', 6)).status).toBe(404);
    });

    it('runs what is due, once per interval, a failure included', async () => {
        const grocy = await connect('grocy');
        await connect('mealie');
        await setAuto(grocy, 1);

        expect(await runDueIntegrationSyncs()).toBe(1);
        expect((await shopping()).length).toBe(2);
        // Not due again within the hour.
        expect(await runDueIntegrationSyncs()).toBe(0);

        // A failed attempt waits for the next interval too.
        await query("UPDATE integrations SET last_attempt_at = NOW() - INTERVAL '2 hours', base_url = $2 WHERE id = $1", [grocy, `${baseUrl}/nowhere`]);
        expect(await runDueIntegrationSyncs()).toBe(0);
        const row = (await query('SELECT status, last_error, last_attempt_at > NOW() - INTERVAL \'1 minute\' AS tried FROM integrations WHERE id = $1', [grocy])).rows[0];
        expect(row).toMatchObject({ status: 'error', tried: true });
        expect(await runDueIntegrationSyncs()).toBe(0);
    });

    it('is not offered for Immich, whose photos are read when shown', async () => {
        const res = await request(app)
            .post('/api/integrations')
            .set('Authorization', `Bearer ${token}`)
            .send({ type: 'immich', base_url: `${baseUrl}/immich`, apiKey: 'x' });
        expect((await setAuto(res.body.data.id, 6)).status).toBe(404);
        expect((await setAuto(res.body.data.id, 0)).status).toBe(200);
    });
});

describe('a task due at a time', () => {
    it('keeps the time, and a bare day stays a day', async () => {
        const auth = { Authorization: `Bearer ${token}` };
        const timed = await request(app).post('/api/tasks').set(auth).send({ title: 'Bins out', due_date: '2026-12-16T19:00' });
        const day = await request(app).post('/api/tasks').set(auth).send({ title: 'Call the school', due_date: '2026-12-17' });
        expect(timed.body.data.due_date).toBe('2026-12-16T19:00:00');
        expect(day.body.data.due_date).toBe('2026-12-17T00:00:00');

        const changed = await request(app).put(`/api/tasks/${timed.body.data.id}`).set(auth).send({ due_date: '2026-12-16' });
        expect(changed.body.data.due_date).toBe('2026-12-16T00:00:00');
    });
});

describe('recipe ingredients onto the shopping list', () => {
    it('keeps the amount and unit a line said', async () => {
        const res = await request(app)
            .post('/api/recipes/add-to-shopping')
            .set('Authorization', `Bearer ${token}`)
            .send({ recipeName: 'Pancakes', items: [{ name: 'Flour', quantity: 250, unit: 'g' }, 'Salt', { name: 'Eggs', quantity: 3, unit: null }, { name: 'Milk', quantity: 'lots', unit: 'l' }] });
        expect(res.body).toMatchObject({ success: true, addedCount: 4 });
        expect(await shopping()).toEqual([
            { name: 'Eggs', quantity: 3, unit: null, notes: 'Pancakes' },
            { name: 'Flour', quantity: 250, unit: 'g', notes: 'Pancakes' },
            { name: 'Milk', quantity: null, unit: null, notes: 'Pancakes' },
            { name: 'Salt', quantity: null, unit: null, notes: 'Pancakes' },
        ]);
    });
});
