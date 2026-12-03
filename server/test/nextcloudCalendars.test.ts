import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { parseNextcloudCalendarSettings } from '../src/services/integrations/nextcloud';
import { encryptCredentials } from '../src/utils/crypto';

// Nextcloud calendars, chosen one by one and given to family members (#118,
// an idea of marianpaul), read from a stand-in for Nextcloud's CalDAV server.

const USER = 'alice';
const ROOT = `/remote.php/dav/calendars/${USER}/`;
const WORK = `${ROOT}work/`;
const KIDS = `${ROOT}kids/`;
const FOLDER = '/cloud';

const pad = (n: number) => String(n).padStart(2, '0');
const inDays = (days: number) => {
    const d = new Date(Date.now() + days * 86400000);
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
};
const event = (uid: string, title: string, day: string) =>
    `BEGIN:VEVENT\r\nUID:${uid}\r\nSUMMARY:${title}\r\nDTSTART:${day}T090000Z\r\nDTEND:${day}T100000Z\r\nEND:VEVENT\r\n`;
const EVENTS: Record<string, string> = {
    [WORK]: event('work-1', 'Team meeting', inDays(3)),
    [KIDS]: event('kids-1', 'Football', inDays(4)) + event('kids-2', 'Piano', inDays(5)),
};

let nextcloud: http.Server;
let baseUrl: string;
let reports: string[] = [];
let parent: { token: string; user: { id: string } };
let mia: string;
let noah: string;

const multistatus = (responses: string) =>
    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:x1="http://apple.com/ns/ical/">${responses}</d:multistatus>`;
const response = (href: string, type: string, name: string | null, color: string | null) => `<d:response><d:href>${href}</d:href>`
    + `<d:propstat><d:prop><d:resourcetype>${type}</d:resourcetype>${name !== null ? `<d:displayname>${name}</d:displayname>` : ''}`
    + `${color ? `<x1:calendar-color>${color}</x1:calendar-color>` : ''}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`
    // What a server answers for the properties a collection does not have.
    + `<d:propstat><d:prop>${name === null ? '<d:displayname/>' : ''}${color ? '' : '<x1:calendar-color/>'}</d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`;

beforeAll(async () => {
    await startSuite();
    nextcloud = http.createServer((req, res) => {
        if (req.headers.authorization !== `Basic ${Buffer.from(`${USER}:secret`).toString('base64')}`) { res.writeHead(401).end(); return; }
        // The same Nextcloud, also as if installed in a folder of its site.
        const folder = req.url?.startsWith(`${FOLDER}/`) ? FOLDER : '';
        const url = (req.url ?? '').slice(folder.length);
        if (req.method === 'PROPFIND' && url === ROOT) {
            res.writeHead(207, { 'Content-Type': 'application/xml' }).end(multistatus(
                response(folder + ROOT, '<d:collection/>', null, null)
                + response(folder + WORK, '<d:collection/><cal:calendar/>', 'Work', '#0082C9FF')
                + response(folder + KIDS, '<d:collection/><cal:calendar/>', 'Kids &amp; school', null)
                + response(`${folder}${ROOT}inbox/`, '<d:collection/><cal:schedule-inbox/>', null, null),
            ));
            return;
        }
        if (req.method === 'REPORT' && EVENTS[url]) {
            reports.push(req.url!);
            res.writeHead(207, { 'Content-Type': 'application/xml' }).end(multistatus(
                `<d:response><d:href>${req.url}e.ics</d:href><d:propstat><d:prop><cal:calendar-data>BEGIN:VCALENDAR\r\n${EVENTS[url]}END:VCALENDAR</cal:calendar-data></d:prop></d:propstat></d:response>`,
            ));
            return;
        }
        res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => nextcloud.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(nextcloud.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise((resolve) => nextcloud.close(resolve));
    await stopSuite();
});

let integrationId: string;
beforeEach(async () => {
    await resetState();
    reports = [];
    parent = await registerWithPassword('parent@example.org');
    const member = async (name: string) => (await query(
        "INSERT INTO family_members (user_id, name, color) VALUES ($1, $2, '#16A34A') RETURNING id", [parent.user.id, name],
    )).rows[0].id as string;
    mia = await member('Mia');
    noah = await member('Noah');
    integrationId = (await query(
        `INSERT INTO integrations (family_id, type, display_name, base_url, encrypted_credentials, config, status)
         VALUES ($1, 'nextcloud', 'Nextcloud', $2, $3, '{}'::jsonb, 'connected') RETURNING id`,
        [parent.user.id, baseUrl, encryptCredentials({ username: USER, password: 'secret' })],
    )).rows[0].id;
});

const bearer = { get Authorization() { return `Bearer ${parent.token}`; } };
const calendars = () => request(app).get('/api/integrations/nextcloud/calendars').set(bearer);
const choose = (body: unknown) => request(app).put('/api/integrations/nextcloud/calendars').set(bearer).send(body as object);
const sync = () => request(app).post(`/api/integrations/${integrationId}/sync`).set(bearer);
const imported = async () => (await query(
    'SELECT title, color, family_member_ids FROM appointments WHERE user_id = $1 ORDER BY title', [parent.user.id],
)).rows as { title: string; color: string; family_member_ids: string[] }[];

describe('the calendars of a Nextcloud account', () => {
    it('are listed with their name and colour, all imported by default, for nobody in particular', async () => {
        const res = await calendars();
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([
            { href: WORK, name: 'Work', color: '#0082c9', enabled: true, member_ids: [] },
            { href: KIDS, name: 'Kids & school', color: null, enabled: true, member_ids: [] },
        ]);
    });

    it('as before, all are imported when nothing was chosen', async () => {
        expect((await sync()).body.data).toMatchObject({ imported: 3, errors: 0 });
        expect((await imported()).map((a) => a.title)).toEqual(['Football', 'Piano', 'Team meeting']);
    });

    it('can be left out, and given to members whose events they become', async () => {
        const saved = await choose({ calendars: [
            { href: WORK, enabled: false, member_ids: [] },
            { href: KIDS, enabled: true, member_ids: [mia, noah] },
        ] });
        expect(saved.status).toBe(200);
        expect((await calendars()).body.data).toEqual([
            { href: WORK, name: 'Work', color: '#0082c9', enabled: false, member_ids: [] },
            { href: KIDS, name: 'Kids & school', color: null, enabled: true, member_ids: [mia, noah] },
        ]);

        await sync();
        expect(reports).toEqual([KIDS]);
        const rows = await imported();
        expect(rows.map((a) => a.title)).toEqual(['Football', 'Piano']);
        for (const row of rows) expect(row.family_member_ids).toEqual([mia, noah]);
    });

    it('gives the people to events imported before, but not to one whose people were set by hand', async () => {
        await sync();
        await query("UPDATE appointments SET family_member_ids = $1::jsonb WHERE title = 'Piano'", [JSON.stringify([noah])]);

        await choose({ calendars: [{ href: KIDS, enabled: true, member_ids: [mia] }] });
        await sync();
        const rows = Object.fromEntries((await imported()).map((a) => [a.title, a.family_member_ids]));
        expect(rows).toEqual({ Football: [mia], Piano: [noah], 'Team meeting': [] });
    });

    it('takes the colour of its calendar when an event has none of its own', async () => {
        await sync();
        expect((await imported()).find((a) => a.title === 'Team meeting')?.color).toBe('#0082c9');
    });

    it('forgets a member removed from the family, so the list can be saved again', async () => {
        await choose({ calendars: [{ href: KIDS, enabled: true, member_ids: [mia, noah] }] });
        await query('DELETE FROM family_members WHERE id = $1', [noah]);

        const kids = (await calendars()).body.data.find((c: { href: string }) => c.href === KIDS);
        expect(kids.member_ids).toEqual([mia]);
        expect((await choose({ calendars: [kids] })).status).toBe(200);

        await sync();
        for (const row of await imported()) {
            if (row.title !== 'Team meeting') expect(row.family_member_ids).toEqual([mia]);
        }
    });

    it('work with a Nextcloud installed in a folder of its site', async () => {
        await query('UPDATE integrations SET base_url = $1 WHERE id = $2', [`${baseUrl}${FOLDER}`, integrationId]);
        const listed = (await calendars()).body.data as { href: string }[];
        expect(listed.map((c) => c.href)).toEqual([FOLDER + WORK, FOLDER + KIDS]);

        expect((await choose({ calendars: [{ href: FOLDER + KIDS, enabled: false, member_ids: [] }] })).status).toBe(200);
        expect((await sync()).body.data).toMatchObject({ imported: 1, errors: 0 });
        expect(reports).toEqual([FOLDER + WORK]);
    });

    it('keeps the choice when Nextcloud is connected again', async () => {
        await choose({ calendars: [{ href: WORK, enabled: false, member_ids: [] }] });
        const again = await request(app).post('/api/integrations').set(bearer)
            .send({ type: 'nextcloud', base_url: baseUrl, username: USER, password: 'secret' });
        expect(again.status).toBe(200);
        expect(again.body.data.config.calendars).toEqual([{ href: WORK, enabled: false, member_ids: [] }]);
    });

    it('refuses what it cannot keep, and a member of another family', async () => {
        expect(parseNextcloudCalendarSettings('x')).toBeNull();
        expect(parseNextcloudCalendarSettings([{ href: 'https://evil.example/', enabled: true }])).toBeNull();
        expect(parseNextcloudCalendarSettings([{ href: `${ROOT}../../`, enabled: true }])).toBeNull();
        expect(parseNextcloudCalendarSettings([{ href: WORK, enabled: 'yes' }])).toBeNull();
        expect(parseNextcloudCalendarSettings([{ href: WORK, enabled: true, member_ids: ['nope'] }])).toBeNull();

        expect((await choose({ calendars: [{ href: WORK, enabled: true, member_ids: ['nope'] }] })).status).toBe(400);
        const stranger = await registerWithPassword('stranger@example.org');
        const theirs = (await query(
            "INSERT INTO family_members (user_id, name, color) VALUES ($1, 'Zoe', '#16A34A') RETURNING id", [stranger.user.id],
        )).rows[0].id;
        expect((await choose({ calendars: [{ href: WORK, enabled: true, member_ids: [theirs] }] })).status).toBe(400);
        expect((await request(app).get('/api/integrations/nextcloud/calendars')).status).toBe(401);
    });
});
