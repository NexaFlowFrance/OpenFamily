import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { issueAccessToken } from '../src/lib/authTokens';
import { checkReminders } from '../src/lib/reminderScheduler';

// Each account's own notifications: in the bell, on its browsers, and on the
// phone app, whose background check reads them with a token of its own.

beforeAll(startSuite);
afterAll(stopSuite);

let owner: { token: string; user: { id: string } };
let partner: { token: string; user: { id: string } };
let partnerMember: string;

beforeEach(async () => {
    await resetState();
    owner = await registerWithPassword('owner@example.org', 'correct-horse-1', 'Alex');
    partner = await registerWithPassword('partner@example.org', 'correct-horse-1', 'Sam');
    const joined = await query('UPDATE users SET family_owner_id = $1 WHERE id = $2 RETURNING *', [owner.user.id, partner.user.id]);
    partner = { ...partner, token: issueAccessToken(joined.rows[0]) };
    partnerMember = (await query(
        "INSERT INTO family_members (user_id, name, color, linked_user_id) VALUES ($1, 'Sam', '#16A34A', $2) RETURNING id",
        [owner.user.id, partner.user.id],
    )).rows[0].id;
});

const LOGOUT_ALL = '/api/auth/logout-all';
const as = (who: { token: string }) => ({ Authorization: `Bearer ${who.token}` });
const inbox = async (who: { token: string }) =>
    ((await request(app).get('/api/notifications').set(as(who))).body.data as Array<{ type: string; title: string }>).map((n) => n.type);
const notify = (userId: string, type: string, title = 'Hello', url = '/') => query(
    'INSERT INTO notifications (user_id, title, message, type, url) VALUES ($1, $2, $3, $4, $5)',
    [userId, title, `${title}!`, type, url],
);

describe("an account's inbox", () => {
    it('holds what was sent to that account, not to the family', async () => {
        await request(app).post('/api/tasks').set(as(owner)).send({ title: 'Bins', assigned_to: [partnerMember] });
        await notify(owner.user.id, 'family_join_request');

        expect(await inbox(partner)).toEqual(['task_assigned']);
        expect(await inbox(owner)).toEqual(['family_join_request']);
        expect((await request(app).get('/api/notifications/unread-count').set(as(partner))).body.data.count).toBe(1);

        // Read all is the member's own.
        await request(app).put('/api/notifications/read-all').set(as(partner));
        expect((await request(app).get('/api/notifications/unread-count').set(as(owner))).body.data.count).toBe(1);
    });

    it('moves a browser filed under the owner to the member who sends it again', async () => {
        const keys = { auth: 'a', p256dh: 'b' };
        await query('INSERT INTO push_subscriptions (user_id, endpoint, keys) VALUES ($1, $2, $3)', [owner.user.id, 'https://push.example/1', keys]);
        await request(app).post('/api/notifications/subscribe').set(as(partner)).send({ endpoint: 'https://push.example/1', keys });
        const rows = (await query('SELECT user_id FROM push_subscriptions WHERE endpoint = $1', ['https://push.example/1'])).rows;
        expect(rows).toEqual([{ user_id: partner.user.id }]);
    });

    it('reminds every account of the family, each in its language', async () => {
        await query("UPDATE users SET language = 'en' WHERE id = $1", [owner.user.id]);
        await query("UPDATE users SET language = 'fr' WHERE id = $1", [partner.user.id]);
        await query(
            `INSERT INTO appointments (user_id, title, start_time, end_time, reminder_minutes)
             VALUES ($1, 'Dentist', '2030-05-10T10:00:00', '2030-05-10T11:00:00', ARRAY[30])`,
            [owner.user.id],
        );
        await checkReminders(new Date(2030, 4, 10, 9, 30, 10));
        const sent = (await query(
            "SELECT user_id, title, message, url FROM notifications WHERE type = 'appointment_reminder' ORDER BY user_id = $1 DESC",
            [owner.user.id],
        )).rows;
        expect(sent).toHaveLength(2);
        expect(sent.map((row: { user_id: string }) => row.user_id)).toEqual([owner.user.id, partner.user.id]);
        expect(sent[0].message).toMatch(/30 minutes/);
        expect(sent[1].message).toMatch(/Dans 30 minutes/);
        expect(sent[1].url).toBe('/calendar');
        // Once only, however many passes.
        await checkReminders(new Date(2030, 4, 10, 9, 30, 40));
        expect((await query("SELECT count(*)::int AS n FROM notifications WHERE type = 'appointment_reminder'")).rows[0].n).toBe(2);
    });
});

describe('the phone app', () => {
    const register = async (who: { token: string }) => {
        const response = await request(app).post('/api/notifications/devices').set(as(who)).send({ name: 'Pixel' });
        expect(response.status).toBe(200);
        return response.body.data as { id: string; token: string };
    };
    const feed = (token: string) => request(app).get('/api/notifications/device-feed').set('Authorization', `Bearer ${token}`);

    it('gets what came after it registered, once, without reminders or what was read', async () => {
        await notify(partner.user.id, 'birthday', 'Before');
        const device = await register(partner);
        expect((await feed(device.token)).body.data).toEqual([]);

        await request(app).post('/api/tasks').set(as(owner)).send({ title: 'Bins', assigned_to: [partnerMember] });
        await notify(partner.user.id, 'appointment_reminder', 'Dentist', '/calendar');
        await notify(partner.user.id, 'birthday', 'Read already');
        await query("UPDATE notifications SET is_read = true WHERE title = 'Read already'");
        await notify(owner.user.id, 'family_join_request', 'Not yours');

        const first = await feed(device.token);
        expect(first.status).toBe(200);
        expect(first.body.data).toEqual([
            expect.objectContaining({ type: 'task_assigned', url: '/tasks', message: 'Alex vous a confié « Bins ».' }),
        ]);
        expect(Object.keys(first.body.data[0]).sort()).toEqual(['id', 'message', 'title', 'type', 'url']);
        expect((await feed(device.token)).body.data).toEqual([]);
    });

    it('does not send twice two notifications made in the same second', async () => {
        const device = await register(partner);
        await query(
            `INSERT INTO notifications (user_id, title, message, type, created_at) VALUES
             ($1, 'One', '1', 'birthday', now() + interval '1 second' + interval '1 millisecond'),
             ($1, 'Two', '2', 'birthday', now() + interval '1 second' + interval '2 milliseconds')`,
            [partner.user.id],
        );
        const firstTwo = (await feed(device.token)).body.data.map((n: { title: string }) => n.title);
        expect(firstTwo).toEqual(['One', 'Two']);
        expect((await feed(device.token)).body.data).toEqual([]);
    });

    it('stops working once the account signs out everywhere, and the row goes', async () => {
        const device = await register(partner);
        expect((await request(app).post(LOGOUT_ALL).set(as(partner))).status).toBe(200);
        expect((await feed(device.token)).status).toBe(401);
        expect((await query('SELECT count(*)::int AS n FROM notification_devices')).rows[0].n).toBe(0);
    });

    it('refuses a token it does not know, and a phone removed by its account', async () => {
        expect((await feed('ofd_nothing')).status).toBe(401);
        expect((await request(app).get('/api/notifications/device-feed')).status).toBe(401);
        const device = await register(partner);
        // Someone else cannot remove it.
        await request(app).delete(`/api/notifications/devices/${device.id}`).set(as(owner));
        expect((await feed(device.token)).status).toBe(200);
        await request(app).delete(`/api/notifications/devices/${device.id}`).set(as(partner));
        expect((await feed(device.token)).status).toBe(401);
    });

    it('keeps ten phones per account at most, and the token is not stored', async () => {
        const tokens: string[] = [];
        for (let i = 0; i < 11; i += 1) tokens.push((await register(partner)).token);
        expect((await query('SELECT count(*)::int AS n FROM notification_devices')).rows[0].n).toBe(10);
        expect((await feed(tokens[0])).status).toBe(401);
        expect((await feed(tokens[10])).status).toBe(200);
        const stored = (await query('SELECT token_hash FROM notification_devices')).rows.map((r: { token_hash: string }) => r.token_hash);
        expect(stored).not.toContain(tokens[10]);
    });
});
