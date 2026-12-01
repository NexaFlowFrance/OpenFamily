import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { issueAccessToken } from '../src/lib/authTokens';

// Being told when a task is given to you (#160): a member linked to an account
// hears of it in the app (and by push on that account's devices).

beforeAll(startSuite);
afterAll(stopSuite);

let owner: { token: string; user: { id: string } };
let partner: { token: string; user: { id: string } };
let ownerMember: string;
let partnerMember: string;
let child: string;

beforeEach(async () => {
    await resetState();
    owner = await registerWithPassword('owner@example.org', 'correct-horse-1', 'Alex');
    partner = await registerWithPassword('partner@example.org', 'correct-horse-1', 'Sam');
    // Sam's account joins Alex's family.
    const joined = await query('UPDATE users SET family_owner_id = $1 WHERE id = $2 RETURNING *', [owner.user.id, partner.user.id]);
    // A session opened after joining carries the family.
    partner = { ...partner, token: issueAccessToken(joined.rows[0]) };
    const member = async (name: string, linked: string | null) => (await query(
        "INSERT INTO family_members (user_id, name, color, linked_user_id) VALUES ($1, $2, '#16A34A', $3) RETURNING id",
        [owner.user.id, name, linked],
    )).rows[0].id as string;
    ownerMember = await member('Alex', owner.user.id);
    partnerMember = await member('Sam', partner.user.id);
    child = await member('Mia', null);
});

const as = (who: { token: string }) => ({ Authorization: `Bearer ${who.token}` });
const notices = async (userId: string) => (await query(
    "SELECT title, message FROM notifications WHERE user_id = $1 AND type = 'task_assigned' ORDER BY created_at", [userId],
)).rows as { title: string; message: string }[];

describe('a task given to someone', () => {
    it('tells the account behind the member, in its language, naming who gave it', async () => {
        await query("UPDATE users SET language = 'fr' WHERE id = $1", [partner.user.id]);
        const created = await request(app).post('/api/tasks').set(as(owner)).send({ title: 'Take out the bins', assigned_to: [partnerMember] });
        expect(created.status).toBe(200);
        expect(await notices(partner.user.id)).toEqual([
            { title: '📋 Nouvelle tâche pour vous', message: 'Alex vous a confié « Take out the bins ».' },
        ]);
    });

    it('does not tell the person who gave it, nor a member without an account', async () => {
        await request(app).post('/api/tasks').set(as(owner)).send({ title: 'Shopping', assigned_to: [ownerMember, child] });
        expect(await notices(owner.user.id)).toEqual([]);
        expect((await query("SELECT count(*)::int AS n FROM notifications WHERE type = 'task_assigned'")).rows[0].n).toBe(0);
    });

    it('works the other way round, from a shared account to the owner', async () => {
        await query("UPDATE users SET language = 'en' WHERE id = $1", [owner.user.id]);
        await request(app).post('/api/tasks').set(as(partner)).send({ title: 'Call the plumber', assigned_to: [ownerMember] });
        expect((await notices(owner.user.id)).map((n) => n.message)).toEqual(['Sam gave you "Call the plumber".']);
    });

    it('tells only the people added when a task changes hands', async () => {
        const id = (await request(app).post('/api/tasks').set(as(owner)).send({ title: 'Homework help', assigned_to: [child] })).body.data.id;
        expect(await notices(partner.user.id)).toEqual([]);

        await request(app).put(`/api/tasks/${id}`).set(as(owner)).send({ assigned_to: [child, partnerMember] });
        expect(await notices(partner.user.id)).toHaveLength(1);

        // Already on it: not told again, whatever else changes.
        await request(app).put(`/api/tasks/${id}`).set(as(owner)).send({ title: 'Maths homework help', assigned_to: [partnerMember] });
        await request(app).put(`/api/tasks/${id}`).set(as(owner)).send({ is_completed: true });
        expect(await notices(partner.user.id)).toHaveLength(1);
    });

    it('is not told to someone who turned it off, and the choice is theirs', async () => {
        const off = await request(app).put('/api/auth/notification-preferences').set(as(partner)).send({ task_assigned: false });
        expect(off.body.data).toEqual({ task_assigned: false });
        expect((await request(app).get('/api/auth/notification-preferences').set(as(partner))).body.data).toEqual({ task_assigned: false });
        // The owner's own choice is untouched.
        expect((await request(app).get('/api/auth/notification-preferences').set(as(owner))).body.data).toEqual({ task_assigned: true });

        await request(app).post('/api/tasks').set(as(owner)).send({ title: 'Mow the lawn', assigned_to: [partnerMember] });
        expect(await notices(partner.user.id)).toEqual([]);

        expect((await request(app).put('/api/auth/notification-preferences').set(as(partner)).send({ task_assigned: 'no' })).status).toBe(400);
    });
});
