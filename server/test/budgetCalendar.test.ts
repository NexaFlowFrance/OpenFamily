import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { checkReminders } from '../src/lib/reminderScheduler';

beforeAll(startSuite);
afterAll(stopSuite);
let auth: { Authorization: string };
beforeEach(async () => {
    await resetState();
    const parent = await registerWithPassword('parent@example.org');
    auth = { Authorization: `Bearer ${parent.token}` };
    await query("UPDATE users SET timezone = 'UTC' WHERE id = $1", [parent.user.id]);
});

const appointment = async () => {
    const { body } = await request(app).get('/api/appointments').set(auth).expect(200);
    expect(body.data).toHaveLength(1);
    return body.data[0];
};

describe.each(['entries', 'recurring'])('linked budget %s', (kind) => {
    const weekly = kind === 'recurring';
    const url = `/api/budget/${kind}`;
    const dateField = weekly ? 'start_date' : 'date';
    const link = async (start: string, end: string | null) => {
        const created = await request(app).post('/api/appointments').set(auth).send({
            title: 'Piano', start_time: start, end_time: end, reminder_minutes: [30],
            recurrence_frequency: weekly ? 'weekly' : 'none',
        }).expect(200);
        const linked = await request(app).post(`/api/budget/from-appointment/${created.body.data.id}`)
            .set(auth).send({ amount: 20, category: 'Maison' }).expect(200);
        const data = linked.body.data;
        return `${url}/${weekly ? data.linked_recurring_expense_id : data.linked_budget_entry_id}`;
    };

    it('keeps the original time and reminder when only the amount changes', async () => {
        const path = await link('2027-02-01T16:00:00', '2027-02-01T17:00:00');
        const saved = await request(app).put(path).set(auth).send({
            amount: 25, [dateField]: '2027-02-01', add_to_calendar: true,
        }).expect(200);
        expect(saved.body.data.amount).toBe(25);
        expect(await appointment()).toMatchObject({
            start_time: '2027-02-01T16:00:00', end_time: '2027-02-01T17:00:00',
            is_all_day: false, reminder_minutes: [30],
        });
        const notices = async () => (await query("SELECT id FROM notifications WHERE type = 'appointment_reminder'")).rows;
        await checkReminders(new Date('2027-02-01T08:30:05Z'));
        expect(await notices()).toHaveLength(0);
        await checkReminders(new Date('2027-02-01T15:30:05Z'));
        expect(await notices()).toHaveLength(1);
    });

    it('moves both ends of an overnight appointment by the same number of days', async () => {
        const path = await link('2027-01-31T22:15:00', '2027-02-01T01:45:00');
        await request(app).put(path).set(auth).send({ [dateField]: '2026-12-31' }).expect(200);
        expect(await appointment()).toMatchObject({
            start_time: '2026-12-31T22:15:00', end_time: '2027-01-01T01:45:00', is_all_day: false,
        });
    });

    it('keeps an open end when changing the date', async () => {
        const path = await link('2027-02-01T08:15:00', null);
        await request(app).put(path).set(auth).send({ [dateField]: '2027-02-03' }).expect(200);
        expect(await appointment()).toMatchObject({ start_time: '2027-02-03T08:15:00', end_time: null });
    });

    it('still creates an all-day appointment from the budget', async () => {
        await request(app).post(url).set(auth).send({
            amount: 20, category: 'Maison', [dateField]: '2027-02-01', add_to_calendar: true,
            ...(weekly ? { label: 'Rent', recurrence_frequency: 'weekly' } : { description: 'Rent' }),
        }).expect(200);
        expect(await appointment()).toMatchObject({
            start_time: '2027-02-01T00:00:00', end_time: '2027-02-01T23:59:59', is_all_day: true,
        });
    });
});
