import http from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { compilePersonMatchers, eventDedupSignature, matchPeopleInEvent } from '../src/lib/calendarMatching';
import { syncSubscription } from '../src/lib/calendarSources';

// Events from another calendar given to the family members they name, and the
// same event coming twice. Nothing written in OpenFamily is ever deleted or
// changed for it, and people chosen by hand stay.

const feeds = new Map<string, string>();
let feedServer: http.Server;
let feedBase = '';

beforeAll(async () => {
    await startSuite();
    feedServer = http.createServer((req, res) => {
        const body = feeds.get(req.url ?? '');
        if (body === undefined) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'Content-Type': 'text/calendar' }).end(body);
    });
    await new Promise<void>((resolve) => feedServer.listen(0, '127.0.0.1', () => resolve()));
    feedBase = `http://127.0.0.1:${(feedServer.address() as any).port}`;
});
afterAll(async () => {
    await new Promise<void>((resolve) => feedServer.close(() => resolve()));
    await stopSuite();
});

let parent: { token: string; user: { id: string } };
const bearer = () => ({ Authorization: `Bearer ${parent.token}` });

beforeEach(async () => {
    await resetState();
    feeds.clear();
    parent = await registerWithPassword('parent@example.org');
});

type Ev = { uid: string; title: string; day: string; from?: string; to?: string; description?: string; attendee?: string };
const ics = (events: Ev[]) => [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN',
    ...events.flatMap((e) => [
        'BEGIN:VEVENT',
        `UID:${e.uid}`,
        `DTSTART:${e.day.replace(/-/g, '')}T${(e.from ?? '10:00').replace(':', '')}00`,
        `DTEND:${e.day.replace(/-/g, '')}T${(e.to ?? '11:00').replace(':', '')}00`,
        `SUMMARY:${e.title}`,
        ...(e.description ? [`DESCRIPTION:${e.description}`] : []),
        ...(e.attendee ? [`ATTENDEE;CN=${e.attendee}:mailto:someone@example.org`] : []),
        'END:VEVENT',
    ]),
    'END:VCALENDAR',
].join('\r\n');

const member = async (name: string, color: string, match_aliases?: string[]) =>
    (await request(app).post('/api/family').set(bearer()).send({ name, color, match_aliases })).body.data as { id: string; match_aliases: string[] };

const importFile = (events: Ev[], params = '') =>
    request(app).post(`/api/calendar/import${params}`).set(bearer()).set('Content-Type', 'text/calendar').send(ics(events));

const follow = async (path: string, events: Ev[], body: Record<string, unknown> = {}) => {
    feeds.set(path, ics(events));
    const res = await request(app).post('/api/calendar/subscriptions').set(bearer()).send({ url: feedBase + path, ...body });
    expect(res.status).toBe(200);
    return res.body.data as { id: string; match_members: boolean };
};

const stored = async () => (await query(
    `SELECT id, title, notes, color, family_member_ids, subscription_id, members_set_by_hand
     FROM appointments ORDER BY title, created_at`,
)).rows;

const listed = async (day = '2027-01-10') => (await request(app)
    .get(`/api/appointments?start_date=${day}T00:00:00&end_date=${day}T23:59:59`).set(bearer())).body.data as any[];

describe('finding family members in an event', () => {
    const people = compilePersonMatchers([
        { id: 'anne', name: 'Anne Martin', color: '#16A34A', aliases: ['Nan'] },
        { id: 'tom', name: 'Tom Martin', color: '#2563EB' },
        { id: 'lea', name: 'Léa', color: '#DC2626' },
        { id: 'ming', name: '小明', color: '#7C3AED' },
    ]);

    it('reads the title, in the order it names people', () => {
        expect(matchPeopleInEvent({ title: 'Concert, Tom and Anne', description: null }, people)).toEqual(['tom', 'anne']);
        expect(matchPeopleInEvent({ title: "Lea's swimming", description: null }, people)).toEqual(['lea']);
        expect(matchPeopleInEvent({ title: 'NAN at the dentist', description: null }, people)).toEqual(['anne']);
        expect(matchPeopleInEvent({ title: '小明上学', description: null }, people)).toEqual(['ming']);
    });

    it('does not find a name inside another word', () => {
        expect(matchPeopleInEvent({ title: 'Tomato harvest', description: null }, people)).toEqual([]);
        expect(matchPeopleInEvent({ title: 'Annex meeting', description: null }, people)).toEqual([]);
    });

    it('reads the attendees, and the description only when nothing else named anyone', () => {
        expect(matchPeopleInEvent({ title: 'Work', description: 'Call Anne if late', attendees: ['Tom Martin'] }, people)).toEqual(['tom']);
        expect(matchPeopleInEvent({ title: 'Work', description: 'Call Anne if late' }, people)).toEqual(['anne']);
    });

    it('recognises the same event, whatever its spelling of spaces and accents', () => {
        const a = eventDedupSignature({ title: 'Fête  de Léa', start: '2027-01-10T10:00:00', end: '2027-01-10T11:00:00', allDay: false });
        const b = eventDedupSignature({ title: 'fete de lea', start: '2027-01-10 10:00:00', end: '2027-01-10 11:00:00', allDay: false });
        expect(a).toBe(b);
    });
});

describe('importing a file', () => {
    it('gives each event to the people it names, in the colour of the first one', async () => {
        const anne = await member('Anne', '#16A34A');
        const tom = await member('Tom', '#2563EB');
        const res = await importFile([
            { uid: '1', title: 'Anne dentist', day: '2027-01-10' },
            { uid: '2', title: 'Concert, Tom and Anne', day: '2027-01-11' },
            { uid: '3', title: 'Bins out', day: '2027-01-12' },
        ], '?match=1&color=%23F97316');
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ created: 3, skipped: 0 });
        const rows = await stored();
        expect(rows.map((r) => [r.title, r.color, r.family_member_ids])).toEqual([
            ['Anne dentist', '#16A34A', [anne.id]],
            ['Bins out', '#F97316', []],
            ['Concert, Tom and Anne', '#2563EB', [tom.id, anne.id]],
        ]);
    });

    it('without matching, keeps one colour for all, as before', async () => {
        await member('Anne', '#16A34A');
        await importFile([{ uid: '1', title: 'Anne dentist', day: '2027-01-10' }], '?color=%23F97316');
        expect((await stored()).map((r) => [r.color, r.family_member_ids])).toEqual([['#F97316', []]]);
    });

    it('leaves out an event the calendar already has, and deletes or changes nothing written in OpenFamily', async () => {
        const anne = await member('Anne', '#16A34A');
        const mine = await request(app).post('/api/appointments').set(bearer()).send({
            title: 'Swimming', start_time: '2027-01-10T10:00:00', end_time: '2027-01-10T11:00:00', notes: 'Blue bag', reminder_minutes: [30],
        });
        await request(app).post('/api/appointments').set(bearer()).send({
            title: 'Swimming', start_time: '2027-01-10T10:00:00', end_time: '2027-01-10T11:00:00',
        });

        const res = await importFile([
            { uid: 'a', title: 'swimming', day: '2027-01-10' },
            { uid: 'b', title: 'Anne dentist', day: '2027-01-11' },
            { uid: 'c', title: 'Anne dentist', day: '2027-01-11' },
        ], '?match=1');
        expect(res.body.data).toMatchObject({ created: 1, skipped: 2 });

        const rows = await stored();
        expect(rows.filter((r) => r.title === 'Swimming')).toHaveLength(2);
        expect(rows.find((r) => r.id === mine.body.data.id)).toMatchObject({ notes: 'Blue bag', family_member_ids: [] });
        expect(rows.find((r) => r.title === 'Anne dentist')).toMatchObject({ family_member_ids: [anne.id] });
    });

    it('shows what it would do before, without writing anything', async () => {
        const anne = await member('Anne', '#16A34A');
        await request(app).post('/api/appointments').set(bearer()).send({ title: 'Swimming', start_time: '2027-01-10T10:00:00', end_time: '2027-01-10T11:00:00' });
        const preview = await request(app).post('/api/calendar/import/preview?match=1').set(bearer()).set('Content-Type', 'text/calendar').send(ics([
            { uid: 'a', title: 'Swimming', day: '2027-01-10' },
            { uid: 'b', title: 'Anne dentist', day: '2027-01-11' },
            { uid: 'c', title: 'Concert, Anne', day: '2027-01-12' },
        ]));
        expect(preview.status).toBe(200);
        expect(preview.body.data).toMatchObject({ total: 3, to_add: 2, already_there: 1, unmatched: 0, shared: 0 });
        expect(preview.body.data.by_member).toEqual([{ id: anne.id, name: 'Anne', color: '#16A34A', count: 2 }]);
        expect(await stored()).toHaveLength(1);
    });
});

describe('a followed calendar', () => {
    it('gives its events to the people they name, and keeps the people chosen by hand at each refresh', async () => {
        const anne = await member('Anne', '#16A34A');
        const tom = await member('Tom', '#2563EB');
        const sub = await follow('/home.ics', [{ uid: '1', title: 'Anne dentist', day: '2027-01-10' }], { match_members: true });
        expect(sub.match_members).toBe(true);
        const [event] = await stored();
        expect(event.family_member_ids).toEqual([anne.id]);

        const changed = await request(app).put(`/api/appointments/${event.id}`).set(bearer()).send({ family_member_ids: [tom.id] });
        expect(changed.status).toBe(200);
        await syncSubscription(sub.id);
        expect((await stored())[0]).toMatchObject({ family_member_ids: [tom.id], members_set_by_hand: true });
    });

    it('settles: a refresh with nothing new changes nothing', async () => {
        await member('Anne', '#16A34A');
        const sub = await follow('/home.ics', [{ uid: '1', title: 'Anne dentist', day: '2027-01-10', attendee: 'Anne' }], { match_members: true });
        expect(await syncSubscription(sub.id)).toMatchObject({ created: 0, updated: 0, unchanged: 1, removed: 0 });
    });

    it('switched on later, gives the events it already has; switched off, gives them back to the calendar', async () => {
        const anne = await member('Anne', '#16A34A');
        const sub = await follow('/home.ics', [{ uid: '1', title: 'Anne dentist', day: '2027-01-10' }], { color: '#F97316' });
        expect((await stored())[0]).toMatchObject({ color: '#F97316', family_member_ids: [] });

        await request(app).put(`/api/calendar/subscriptions/${sub.id}`).set(bearer()).send({ match_members: true });
        expect((await stored())[0]).toMatchObject({ color: '#16A34A', family_member_ids: [anne.id] });

        await request(app).put(`/api/calendar/subscriptions/${sub.id}`).set(bearer()).send({ match_members: false });
        expect((await stored())[0]).toMatchObject({ color: '#F97316', family_member_ids: [] });
    });

    it('finds a member added to the family at the next refresh', async () => {
        const sub = await follow('/home.ics', [{ uid: '1', title: 'Nan at the dentist', day: '2027-01-10' }], { match_members: true });
        expect((await stored())[0].family_member_ids).toEqual([]);
        const anne = await member('Anne', '#16A34A', ['Nan']);
        expect(anne.match_aliases).toEqual(['Nan']);
        await syncSubscription(sub.id);
        expect((await stored())[0].family_member_ids).toEqual([anne.id]);
    });

    it('shared by two homes, is shown once for the people of both, and unfollowing one keeps the other', async () => {
        const anne = await member('Anne', '#16A34A');
        const tom = await member('Tom', '#2563EB');
        const first = await follow('/one.ics', [{ uid: 'x1', title: 'Family dinner', day: '2027-01-10' }], { family_member_ids: [anne.id] });
        await follow('/two.ics', [{ uid: 'x2', title: 'Family dinner', day: '2027-01-10' }], { family_member_ids: [tom.id] });

        expect(await stored()).toHaveLength(2);
        const shown = await listed();
        expect(shown).toHaveLength(1);
        expect(shown[0].family_members_data.map((m: any) => m.id)).toEqual([anne.id, tom.id]);

        await request(app).delete(`/api/calendar/subscriptions/${first.id}`).set(bearer());
        const left = await listed();
        expect(left).toHaveLength(1);
        expect(left[0].family_member_ids).toEqual([tom.id]);
    });

    it('never folds an event written in OpenFamily into a followed one', async () => {
        await follow('/one.ics', [{ uid: 'x1', title: 'Family dinner', day: '2027-01-10' }]);
        await request(app).post('/api/appointments').set(bearer()).send({ title: 'Family dinner', start_time: '2027-01-10T10:00:00', end_time: '2027-01-10T11:00:00' });
        expect(await listed()).toHaveLength(2);
    });
});

describe('nicknames', () => {
    it('are kept clean, and travel with an export', async () => {
        const anne = await member('Anne', '#16A34A', [' Nan ', 'nan', '', 'Mum']);
        expect(anne.match_aliases).toEqual(['Nan', 'Mum']);
        const exported = await request(app).get('/api/data/export').set(bearer());
        expect(exported.status).toBe(200);
        expect(exported.body.data.family_members[0].match_aliases).toEqual(['Nan', 'Mum']);
    });
});
