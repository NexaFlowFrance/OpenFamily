import request from 'supertest';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { checkReminders } from '../src/lib/reminderScheduler';

beforeAll(startSuite);
afterAll(stopSuite);

let auth: { Authorization: string };
let id: string;
beforeEach(async () => {
    await resetState();
    const parent = await registerWithPassword('parent@example.org');
    auth = { Authorization: `Bearer ${parent.token}` };
    await query("UPDATE users SET timezone = 'UTC' WHERE id = $1", [parent.user.id]);
    const created = await request(app).post('/api/appointments').set(auth).send({
        title: 'Piano', start_time: '2027-01-22T09:00:00', end_time: '2027-01-22T10:00:00',
        recurrence_frequency: 'weekly', recurrence_until: '2027-01-29', reminder_minutes: [],
    }).expect(200);
    id = created.body.data.id;
});

const change = (date: string, fields: Record<string, unknown>) => request(app)
    .put(`/api/appointments/${id}/occurrences/${date}`).set(auth).send(fields).expect(200);
const list = async (from: string, to: string) => (await request(app).get('/api/appointments')
    .set(auth).query({ start_date: from, end_date: to }).expect(200)).body.data;

it('moves the last occurrence beyond the series end and keeps its original identity exactly once', async () => {
    await change('2027-01-29', { start_time: '2027-02-02T09:00:00', end_time: '2027-02-02T10:00:00' });
    const moved = { occurrence_id: `${id}:2027-01-29`, occurrence_date: '2027-01-29', start_time: '2027-02-02T09:00:00' };
    const first = { occurrence_date: '2027-01-22' };
    expect(await list('2027-01-01T00:00', '2027-01-31T23:59')).toMatchObject([first]);
    expect(await list('2027-02-01T00:00', '2027-02-28T23:59')).toMatchObject([moved]);
    expect(await list('2027-01-01T00:00', '2027-02-28T23:59')).toMatchObject([first, moved]);
    await request(app).delete(`/api/appointments/${id}/occurrences/2027-01-29`).set(auth).expect(200);
    expect(await list('2027-01-01T00:00', '2027-02-28T23:59')).toMatchObject([first]);
});

it('moves before the series start, carrying the original duration across midnight', async () => {
    await change('2027-01-22', { start_time: '2026-12-31T23:30:00' });
    expect(await list('2027-01-01T00:00', '2027-01-01T00:15')).toMatchObject([
        { occurrence_date: '2027-01-22', start_time: '2026-12-31T23:30:00', end_time: '2027-01-01T00:30:00' },
    ]);
    expect(await list('2027-01-01T00:31', '2027-01-01T23:59')).toEqual([]);
});

it('uses the new hours for a same-day edit and ignores overrides outside the weekly schedule', async () => {
    await change('2027-01-22', { start_time: '2027-01-22T15:00:00', end_time: '2027-01-22T16:00:00' });
    await change('2027-01-23', { start_time: '2027-01-22T15:30:00' });
    expect(await list('2027-01-22T09:00', '2027-01-22T10:00')).toEqual([]);
    expect(await list('2027-01-22T15:00', '2027-01-22T16:00')).toMatchObject([{ occurrence_date: '2027-01-22' }]);
});

it('sends a reminder set only on the moved occurrence once, at its new time', async () => {
    await change('2027-01-29', {
        start_time: '2027-02-02T09:00:00', end_time: '2027-02-02T10:00:00', reminder_minutes: [30],
    });
    const reminders = async () => (await query(
        "SELECT id FROM notifications WHERE related_id = $1 AND type = 'appointment_reminder'", [id]
    )).rows;
    await checkReminders(new Date('2027-01-29T08:30:05Z'));
    expect(await reminders()).toHaveLength(0);
    await checkReminders(new Date('2027-02-02T08:30:05Z'));
    await checkReminders(new Date('2027-02-02T08:31:05Z'));
    expect(await reminders()).toHaveLength(1);
});
