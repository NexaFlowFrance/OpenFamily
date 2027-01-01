import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { googleEventId, setGoogleEndpointsForTests } from '../src/services/integrations/googlecalendar';
import { setGooglePushDelayForTests, settleGooglePushes } from '../src/lib/integrationSync';
import { forgetFamilyTimeZones } from '../src/lib/timeZone';

// Issue #184: the family's appointments sent to a Google calendar, against a
// stand-in for Google's token endpoint and Calendar API.

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const EMAIL = 'openfamily@family-project.iam.gserviceaccount.com';
const KEY_FILE = JSON.stringify({
    type: 'service_account',
    project_id: 'family-project',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    client_email: EMAIL,
});
const CALENDAR = 'family123@group.calendar.google.com';

let events: Map<string, Record<string, unknown>>;
let role: string;
let calendars: Set<string>;
let busyOnce: boolean;
let calls: string[];
let google: http.Server;
let googleUrl: string;
let userId: string;
let token: string;

const reply = (res: http.ServerResponse, status: number, body?: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
};

const readBody = (req: http.IncomingMessage): Promise<string> => new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
});

beforeAll(async () => {
    await startSuite();
    google = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://google');
        const body = await readBody(req);
        calls.push(`${req.method} ${url.pathname}`);
        if (url.pathname === '/token') {
            // A JWT signed with the service account's key, for the calendar scope.
            const assertion = new URLSearchParams(body).get('assertion') ?? '';
            const [head, claims, signature] = assertion.split('.');
            const valid = crypto.verify('RSA-SHA256', Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(signature ?? '', 'base64url'));
            const payload = JSON.parse(Buffer.from(claims ?? '', 'base64url').toString() || '{}');
            if (!valid || payload.iss !== EMAIL || payload.scope !== 'https://www.googleapis.com/auth/calendar') {
                return reply(res, 400, { error: 'invalid_grant' });
            }
            return reply(res, 200, { access_token: 'access-1', expires_in: 3600, token_type: 'Bearer' });
        }
        if (req.headers.authorization !== 'Bearer access-1') return reply(res, 401, { error: { message: 'unauthorized' } });
        if (busyOnce && req.method === 'PUT') {
            busyOnce = false;
            return reply(res, 429, { error: { errors: [{ reason: 'rateLimitExceeded' }] } });
        }
        const parts = url.pathname.replace('/calendar/v3', '').split('/').filter(Boolean).map(decodeURIComponent);
        if (parts[0] === 'users' && parts[2] === 'calendarList') {
            if (req.method === 'GET') return reply(res, 404, { error: { message: 'Not Found' } });
            const id = JSON.parse(body).id;
            if (!calendars.has(id)) return reply(res, 404, { error: { message: 'Not Found' } });
            return reply(res, 200, { id, accessRole: role });
        }
        if (parts[0] !== 'calendars' || !calendars.has(parts[1])) return reply(res, 404, { error: { message: 'Not Found' } });
        if (parts.length === 2) return reply(res, 200, { id: parts[1], summary: 'Famille' });
        if (role === 'reader' && req.method !== 'GET') return reply(res, 403, { error: { errors: [{ reason: 'requiredAccessLevel' }] } });
        const key = `${parts[1]}/${parts[3] ?? ''}`;
        if (req.method === 'POST' && parts.length === 3) {
            const event = JSON.parse(body);
            const at = `${parts[1]}/${event.id}`;
            if (events.has(at)) return reply(res, 409, { error: { message: 'duplicate' } });
            events.set(at, event);
            return reply(res, 200, event);
        }
        if (req.method === 'PUT') {
            if (!events.has(key)) return reply(res, 404, { error: { message: 'Not Found' } });
            events.set(key, JSON.parse(body));
            return reply(res, 200, JSON.parse(body));
        }
        if (req.method === 'DELETE') {
            if (!events.delete(key)) return reply(res, 410, { error: { message: 'Gone' } });
            res.writeHead(204);
            return res.end();
        }
        return reply(res, 404, {});
    });
    await new Promise<void>((resolve) => google.listen(0, '127.0.0.1', resolve));
    googleUrl = `http://127.0.0.1:${(google.address() as AddressInfo).port}`;
    setGoogleEndpointsForTests(`${googleUrl}/token`, googleUrl, 5);
    setGooglePushDelayForTests(20);
});

afterAll(async () => {
    await new Promise<void>((resolve) => google.close(() => resolve()));
    await stopSuite();
});

beforeEach(async () => {
    await resetState();
    events = new Map();
    role = 'writer';
    calendars = new Set([CALENDAR]);
    busyOnce = false;
    calls = [];
    const registered = await registerWithPassword('parent@example.com');
    token = registered.token;
    userId = registered.user.id;
    await query("UPDATE users SET timezone = 'Europe/Paris' WHERE id = $1", [userId]);
    forgetFamilyTimeZones();
});

const auth = () => ({ Authorization: `Bearer ${token}` });
const year = new Date().getFullYear() + 1;
const isoWeekday = (day: string) => ((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;

const addAppointment = async (fields: Record<string, unknown>): Promise<string> => {
    const response = await request(app).post('/api/appointments').set(auth()).send(fields);
    expect(response.status).toBe(200);
    return response.body.data.id;
};

const connect = async (fields: Record<string, unknown> = {}) => request(app).post('/api/integrations').set(auth()).send({
    type: 'googlecalendar', service_account: KEY_FILE, calendar_id: CALENDAR, ...fields,
});

const integrationRow = async () => (await query("SELECT * FROM integrations WHERE family_id = $1 AND type = 'googlecalendar'", [userId])).rows[0];

/** The first push starts on its own when the calendar is connected. */
const waitForPush = async () => {
    for (let i = 0; i < 200; i++) {
        const row = await integrationRow();
        if (row && row.status !== 'syncing' && (row.last_synced_at || row.last_error)) {
            // And the push the last change asked for, if one is still to come.
            await settleGooglePushes();
            return integrationRow();
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('The push did not finish');
};

const sentEvent = (appointmentId: string, date?: string) => events.get(`${CALENDAR}/${googleEventId(appointmentId, date)}`);

describe('Google Calendar connection test', () => {
    it('says what is wrong with the key or the calendar', async () => {
        const notKey = await request(app).post('/api/integrations/test').set(auth())
            .send({ type: 'googlecalendar', service_account: '{"client_email":"x@y"}', calendar_id: CALENDAR });
        expect(notKey.body.success).toBe(false);
        expect(notKey.body.message).toContain('compte de service');

        const ok = await request(app).post('/api/integrations/test').set(auth())
            .send({ type: 'googlecalendar', service_account: KEY_FILE, calendar_id: CALENDAR });
        expect(ok.body).toEqual({ success: true, message: 'Connecté à l\'agenda « Famille »' });

        const unknown = await request(app).post('/api/integrations/test').set(auth())
            .send({ type: 'googlecalendar', service_account: KEY_FILE, calendar_id: 'other@group.calendar.google.com' });
        expect(unknown.body.success).toBe(false);
        expect(unknown.body.message).toContain(EMAIL);

        role = 'reader';
        const readOnly = await request(app).post('/api/integrations/test').set(auth())
            .send({ type: 'googlecalendar', service_account: KEY_FILE, calendar_id: CALENDAR });
        expect(readOnly.body.success).toBe(false);
        expect(readOnly.body.message).toContain('Apporter des modifications');
    });

    it('refuses to connect without a real key, and keeps the key out of what it returns', async () => {
        const bad = await connect({ service_account: 'not json' });
        expect(bad.status).toBe(400);

        const good = await connect();
        expect(good.status).toBe(200);
        expect(good.body.data.base_url).toBe('https://www.googleapis.com');
        expect(good.body.data.config).toEqual({ calendar_id: CALENDAR });
        expect(JSON.stringify(good.body)).not.toContain('PRIVATE KEY');
        await waitForPush();
    });
});

describe('Google Calendar push', () => {
    it('sends the family\'s own appointments, series included, and nothing else', async () => {
        const dentist = await addAppointment({
            title: 'Dentist', description: 'Bring the card', location: 'Rue Haute',
            start_time: `${year}-02-10T09:00:00`, end_time: `${year}-02-10T09:30:00`, reminder_minutes: [60, 10],
        });
        const camp = await addAppointment({
            title: 'Camp', start_time: `${year}-04-06T00:00:00`, end_time: `${year}-04-08T23:59:00`, is_all_day: true,
        });
        // A weekly series set to start the day before its only weekday.
        const base = `${year}-03-03`;
        const weekday = (isoWeekday(base) % 7) + 1;
        const swim = await addAppointment({
            title: 'Swim', start_time: `${base}T18:00:00`, end_time: `${base}T19:00:00`,
            recurrence_frequency: 'weekly', recurrence_weekdays: [weekday], recurrence_until: `${year}-06-30`,
        });
        const firstSwim = `${year}-03-04`;
        const skipped = `${year}-03-11`;
        const moved = `${year}-03-18`;
        expect((await request(app).delete(`/api/appointments/${swim}/occurrences/${skipped}`).set(auth())).status).toBe(200);
        expect((await request(app).put(`/api/appointments/${swim}/occurrences/${moved}`).set(auth())
            .send({ title: 'Swim (gym B)', start_time: `${year}-04-02T19:00:00`, end_time: `${year}-04-02T20:00:00` })).status).toBe(200);
        // Not the family's own, or long past: not sent.
        const imported = await addAppointment({ title: 'Imported', start_time: `${year}-02-11T09:00:00` });
        await query("UPDATE appointments SET caldav_uid = 'nextcloud-1' WHERE id = $1", [imported]);
        const old = await addAppointment({ title: 'Old', start_time: '2020-01-10T09:00:00' });

        expect((await connect()).status).toBe(200);
        const row = await waitForPush();
        expect(row.status).toBe('connected');

        expect(sentEvent(dentist)).toMatchObject({
            id: googleEventId(dentist),
            summary: 'Dentist', description: 'Bring the card', location: 'Rue Haute',
            start: { dateTime: `${year}-02-10T09:00:00`, timeZone: 'Europe/Paris' },
            end: { dateTime: `${year}-02-10T09:30:00`, timeZone: 'Europe/Paris' },
            reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 10 }, { method: 'popup', minutes: 60 }] },
            status: 'confirmed',
        });
        expect(sentEvent(camp)).toMatchObject({
            start: { date: `${year}-04-06` }, end: { date: `${year}-04-09` }, reminders: { useDefault: true },
        });
        const days = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
        expect(sentEvent(swim)).toMatchObject({
            start: { dateTime: `${firstSwim}T18:00:00`, timeZone: 'Europe/Paris' },
            end: { dateTime: `${firstSwim}T19:00:00`, timeZone: 'Europe/Paris' },
            recurrence: [
                `RRULE:FREQ=WEEKLY;BYDAY=${days[weekday - 1]};WKST=MO;UNTIL=${year}0630T215959Z`,
                `EXDATE;TZID=Europe/Paris:${year}0311T180000,${year}0318T180000`,
            ],
        });
        expect(sentEvent(swim, moved)).toMatchObject({
            summary: 'Swim (gym B)',
            start: { dateTime: `${year}-04-02T19:00:00`, timeZone: 'Europe/Paris' },
        });
        expect(sentEvent(imported)).toBeUndefined();
        expect(sentEvent(old)).toBeUndefined();
        expect(events.size).toBe(4);
    });

    it('follows each change by itself, and sends again only what changed', async () => {
        const dentist = await addAppointment({ title: 'Dentist', start_time: `${year}-02-10T09:00:00` });
        const piano = await addAppointment({ title: 'Piano', start_time: `${year}-02-12T17:00:00` });
        await connect();
        await waitForPush();
        // No end: an hour.
        expect(sentEvent(dentist)).toMatchObject({ end: { dateTime: `${year}-02-10T10:00:00` } });

        calls = [];
        expect((await request(app).put(`/api/appointments/${dentist}`).set(auth()).send({ title: 'Dentist (Dr Roy)' })).status).toBe(200);
        await settleGooglePushes();
        expect(sentEvent(dentist)).toMatchObject({ summary: 'Dentist (Dr Roy)' });
        expect(calls.filter((call) => call.startsWith('PUT'))).toEqual([`PUT /calendar/v3/calendars/${encodeURIComponent(CALENDAR)}/events/${googleEventId(dentist)}`]);

        expect((await request(app).delete(`/api/appointments/${piano}`).set(auth())).status).toBe(200);
        await settleGooglePushes();
        expect(sentEvent(piano)).toBeUndefined();
        expect(sentEvent(dentist)).toBeDefined();
        expect((await query('SELECT count(*)::int AS n FROM google_calendar_events')).rows[0].n).toBe(1);
    });

    it('puts back an event its record lost, waits when Google is busy, and can run by itself', async () => {
        const dentist = await addAppointment({ title: 'Dentist', start_time: `${year}-02-10T09:00:00` });
        await connect();
        await waitForPush();
        // The record is lost, the event is still in Google: written over, not twice.
        await query('DELETE FROM google_calendar_events');
        busyOnce = true;
        const row = await integrationRow();
        const sync = await request(app).post(`/api/integrations/${row.id}/sync`).set(auth());
        expect(sync.status).toBe(200);
        expect(sync.body.data).toMatchObject({ created: 0, updated: 1, errors: 0 });
        expect(events.size).toBe(1);
        expect(sentEvent(dentist)).toBeDefined();

        const auto = await request(app).put(`/api/integrations/${row.id}/auto-sync`).set(auth()).send({ hours: 6 });
        expect(auto.status).toBe(200);
    });

    it('says so when the calendar is no longer shared with the account', async () => {
        await addAppointment({ title: 'Dentist', start_time: `${year}-02-10T09:00:00` });
        await connect();
        await waitForPush();
        role = 'reader';
        const row = await integrationRow();
        const sync = await request(app).post(`/api/integrations/${row.id}/sync`).set(auth());
        expect(sync.status).toBe(500);
        expect(sync.body.error).toContain(EMAIL);
        expect((await integrationRow()).status).toBe('error');
    });

    it('takes its events away from the calendar when disconnected', async () => {
        await addAppointment({ title: 'Dentist', start_time: `${year}-02-10T09:00:00` });
        await addAppointment({ title: 'Piano', start_time: `${year}-02-12T17:00:00` });
        events.set(`${CALENDAR}/someone-else`, { summary: 'Written in Google' });
        await connect();
        await waitForPush();
        expect(events.size).toBe(3);
        const row = await integrationRow();
        expect((await request(app).delete(`/api/integrations/${row.id}`).set(auth())).status).toBe(200);
        for (let i = 0; i < 100 && events.size > 1; i++) await new Promise((resolve) => setTimeout(resolve, 20));
        expect([...events.keys()]).toEqual([`${CALENDAR}/someone-else`]);
    });

    it('starts again on a new calendar when the family chooses another', async () => {
        const dentist = await addAppointment({ title: 'Dentist', start_time: `${year}-02-10T09:00:00` });
        await connect();
        await waitForPush();
        const other = 'other@group.calendar.google.com';
        calendars.add(other);
        await query("UPDATE integrations SET last_synced_at = NULL WHERE family_id = $1", [userId]);
        await connect({ calendar_id: other });
        await waitForPush();
        expect(events.get(`${other}/${googleEventId(dentist)}`)).toMatchObject({ summary: 'Dentist' });
    });
});
