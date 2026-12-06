import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { issueAccessToken } from '../src/lib/authTokens';

// The family's accounts and what each holds (#167): a balance known on a date,
// then the income, expenses and transfers recorded on the account since.

let parent: { token: string; user: { id: string } };

beforeAll(startSuite);
afterAll(stopSuite);
beforeEach(async () => {
    await resetState();
    parent = await registerWithPassword('parent@example.org');
});

const bearer = (token = parent.token) => ({ Authorization: `Bearer ${token}` });
const balances = async (asOf: string) =>
    (await request(app).get(`/api/budget/accounts?as_of=${asOf}`).set(bearer())).body.data as {
        as_of: string; total: number; accounts: { id: string; name: string; kind: string; balance: number; initial_balance: number; opening_date: string }[];
    };
const balanceOf = async (id: string, asOf: string) => (await balances(asOf)).accounts.find((a) => a.id === id)?.balance;
const account = async (body: Record<string, unknown>) => {
    const res = await request(app).post('/api/budget/accounts').set(bearer()).send(body);
    expect(res.status).toBe(200);
    return res.body.data.id as string;
};
const entry = (body: Record<string, unknown>) =>
    request(app).post('/api/budget/entries').set(bearer()).send({ category: 'Autre', is_expense: true, ...body });
const transfer = (body: Record<string, unknown>) => request(app).post('/api/budget/transfers').set(bearer()).send(body);

describe('the accounts of a family', () => {
    it('are none at first, and the budget works without them', async () => {
        expect(await balances('2026-01-31')).toEqual({ as_of: '2026-01-31', accounts: [], total: 0 });
        expect((await entry({ amount: 12, date: '2026-01-10' })).status).toBe(200);
    });

    it('hold their first balance, plus the income and minus the expenses put on them since', async () => {
        const main = await account({ name: 'Main account', kind: 'checking', initial_balance: 1000, opening_date: '2026-01-01' });
        await entry({ amount: 200, date: '2026-01-10', account_id: main });
        await entry({ amount: 50, date: '2026-01-15', is_expense: false, account_id: main });
        // Already in the first balance: it happened before the day it was known.
        await entry({ amount: 30, date: '2025-12-31', account_id: main });
        // On no account.
        await entry({ amount: 70, date: '2026-01-12' });

        expect(await balanceOf(main, '2026-01-12')).toBe(800);
        const end = await balances('2026-01-31');
        expect(end.accounts).toEqual([
            { id: main, name: 'Main account', kind: 'checking', initial_balance: 1000, opening_date: '2026-01-01', balance: 850 },
        ]);
        expect(end.total).toBe(850);
        // The months after carry it over.
        expect(await balanceOf(main, '2026-06-30')).toBe(850);
    });

    it('move money between them without changing what the family has', async () => {
        const main = await account({ name: 'Main', initial_balance: 1000, opening_date: '2026-01-01' });
        const savings = await account({ name: 'Savings', kind: 'savings', initial_balance: 0.1, opening_date: '2026-01-01' });
        expect((await transfer({ from_account_id: main, to_account_id: savings, amount: 300.2, date: '2026-01-20', note: 'Holidays' })).status).toBe(200);

        expect(await balanceOf(main, '2026-01-19')).toBe(1000);
        const after = await balances('2026-01-31');
        expect(after.accounts.map((a) => a.balance)).toEqual([699.8, 300.3]);
        expect(after.total).toBe(1000.1);

        const listed = await request(app).get('/api/budget/transfers?start_date=2026-01-01&end_date=2026-01-31').set(bearer());
        expect(listed.body.data).toMatchObject([
            { from_account_name: 'Main', to_account_name: 'Savings', amount: 300.2, date: '2026-01-20', note: 'Holidays' },
        ]);
        expect((await request(app).delete(`/api/budget/transfers/${listed.body.data[0].id}`).set(bearer())).status).toBe(200);
        expect(await balanceOf(main, '2026-01-31')).toBe(1000);
    });

    it('count every occurrence of a recurring item put on them', async () => {
        const main = await account({ name: 'Main', initial_balance: 1000, opening_date: '2026-01-01' });
        const recurring = (body: Record<string, unknown>) => request(app).post('/api/budget/recurring').set(bearer())
            .send({ category: 'Maison', recurrence_frequency: 'monthly', recurrence_interval: 1, account_id: main, ...body });
        expect((await recurring({ label: 'Rent', amount: 400, start_date: '2026-01-05' })).status).toBe(200);
        // Started before the balance was known: only what falls after counts.
        expect((await recurring({ label: 'Salary', amount: 2000, start_date: '2025-11-28', is_expense: false })).status).toBe(200);

        // Rent on 5 January, February and March; salary on 28 January and February.
        expect(await balanceOf(main, '2026-03-10')).toBe(1000 - 3 * 400 + 2 * 2000);
        expect(await balanceOf(main, '2026-01-04')).toBe(1000);
    });

    it('follow an item that changes account, and leave it alone when a change says nothing of it', async () => {
        const main = await account({ name: 'Main', initial_balance: 100, opening_date: '2026-01-01' });
        const cash = await account({ name: 'Cash', kind: 'cash', initial_balance: 20, opening_date: '2026-01-01' });
        const created = await entry({ amount: 15, date: '2026-01-10', account_id: main });
        const id = created.body.data.id as string;
        const change = (body: Record<string, unknown>) => request(app).put(`/api/budget/entries/${id}`).set(bearer()).send(body);

        await change({ description: 'Bread' });
        expect(await balanceOf(main, '2026-01-31')).toBe(85);
        await change({ account_id: cash });
        expect((await balances('2026-01-31')).accounts.map((a) => a.balance)).toEqual([100, 5]);
        await change({ account_id: null });
        expect((await balances('2026-01-31')).accounts.map((a) => a.balance)).toEqual([100, 20]);

        const listed = await request(app).get('/api/budget/entries?start_date=2026-01-01&end_date=2026-01-31').set(bearer());
        expect(listed.body.data[0]).toMatchObject({ description: 'Bread', account_id: null, account_name: null });
    });

    it('can be renamed and corrected, and removed without losing what was recorded', async () => {
        const main = await account({ name: 'Main', initial_balance: 100, opening_date: '2026-01-01' });
        const savings = await account({ name: 'Savings', kind: 'savings' });
        await entry({ amount: 40, date: '2026-01-10', account_id: main });
        await transfer({ from_account_id: main, to_account_id: savings, amount: 10, date: '2026-01-11' });

        const renamed = await request(app).put(`/api/budget/accounts/${main}`).set(bearer()).send({ name: 'Joint account', initial_balance: 0 });
        expect(renamed.status).toBe(200);
        expect((await balances('2026-01-31')).accounts[0]).toMatchObject({ name: 'Joint account', balance: -50 });

        expect((await request(app).delete(`/api/budget/accounts/${main}`).set(bearer())).status).toBe(200);
        expect((await balances('2026-01-31')).accounts.map((a) => a.name)).toEqual(['Savings']);
        expect((await query('SELECT account_id FROM budget_entries WHERE user_id = $1', [parent.user.id])).rows).toEqual([{ account_id: null }]);
        expect((await query('SELECT 1 FROM budget_transfers WHERE user_id = $1', [parent.user.id])).rows).toEqual([]);
    });

    it('refuse what makes no sense, and the accounts of another family', async () => {
        const main = await account({ name: 'Main' });
        const stranger = await registerWithPassword('stranger@example.org');
        const theirs = (await request(app).post('/api/budget/accounts').set(bearer(stranger.token)).send({ name: 'Theirs' })).body.data.id as string;

        const create = (body: Record<string, unknown>) => request(app).post('/api/budget/accounts').set(bearer()).send(body);
        expect((await create({ name: ' ' })).status).toBe(400);
        expect((await create({ name: 'x', kind: 'offshore' })).status).toBe(400);
        expect((await create({ name: 'x', initial_balance: 'lots' })).status).toBe(400);
        expect((await create({ name: 'x', opening_date: '2026-02-31' })).status).toBe(400);
        expect((await request(app).get('/api/budget/accounts?as_of=soon').set(bearer())).status).toBe(400);

        expect((await transfer({ from_account_id: main, to_account_id: main, amount: 5 })).status).toBe(400);
        expect((await transfer({ from_account_id: main, to_account_id: theirs, amount: 5 })).status).toBe(400);
        expect((await transfer({ from_account_id: main, to_account_id: theirs, amount: 0 })).status).toBe(400);
        expect((await entry({ amount: 5, date: '2026-01-10', account_id: theirs })).status).toBe(400);
        expect((await entry({ amount: 5, date: '2026-01-10', account_id: 'nope' })).status).toBe(400);
        expect((await request(app).put(`/api/budget/accounts/${theirs}`).set(bearer()).send({ name: 'Mine' })).status).toBe(404);
        expect((await request(app).delete(`/api/budget/accounts/${theirs}`).set(bearer())).status).toBe(404);
        expect((await request(app).get('/api/budget/accounts')).status).toBe(401);
    });

    it('are a parent\'s to manage; a child can look', async () => {
        const main = await account({ name: 'Main' });
        const created = await query(
            `INSERT INTO users (email, name, role, family_owner_id) VALUES ('child@example.org', 'Child', 'enfant', $1)
             RETURNING id, family_owner_id, token_version`,
            [parent.user.id],
        );
        const child = issueAccessToken(created.rows[0]);
        expect((await request(app).get('/api/budget/accounts').set(bearer(child))).body.data.accounts).toHaveLength(1);
        expect((await request(app).post('/api/budget/accounts').set(bearer(child)).send({ name: 'Pocket' })).status).toBe(403);
        expect((await request(app).delete(`/api/budget/accounts/${main}`).set(bearer(child))).status).toBe(403);
        expect((await request(app).post('/api/budget/transfers').set(bearer(child)).send({})).status).toBe(403);
    });

    it('come back from an export with their items and transfers', async () => {
        const main = await account({ name: 'Main', initial_balance: 1000, opening_date: '2026-01-01' });
        const savings = await account({ name: 'Savings', kind: 'savings', opening_date: '2026-01-01' });
        await entry({ amount: 200, date: '2026-01-10', account_id: main });
        await transfer({ from_account_id: main, to_account_id: savings, amount: 300, date: '2026-01-20' });
        const before = await balances('2026-01-31');

        const exported = await request(app).get('/api/data/export').set(bearer());
        expect(exported.status).toBe(200);
        await query('DELETE FROM budget_entries WHERE user_id = $1', [parent.user.id]);
        await query('DELETE FROM budget_accounts WHERE user_id = $1', [parent.user.id]);
        expect((await balances('2026-01-31')).accounts).toEqual([]);

        const imported = await request(app).post('/api/data/import').set(bearer()).send(exported.body.data);
        expect(imported.status).toBe(200);
        expect(await balances('2026-01-31')).toEqual(before);
    });
});
