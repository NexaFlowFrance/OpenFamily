import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';

// Meals dragged around the planner (issue #174): a meal moves to another day
// or meal of the day, and swaps with the one already there.

beforeAll(startSuite);
afterAll(stopSuite);

let parent: { token: string; user: { id: string } };

beforeEach(async () => {
    await resetState();
    parent = await registerWithPassword('parent@example.org');
});

const auth = (token = parent.token) => ({ Authorization: `Bearer ${token}` });
const plan = async (date: string, meal_type: string, custom_meal: string) =>
    (await request(app).post('/api/meal-plans').set(auth()).send({ date, meal_type, custom_meal })).body.data.id as string;
const move = (id: string, body: Record<string, unknown>, token = parent.token) =>
    request(app).post(`/api/meal-plans/${id}/move`).set(auth(token)).send(body);
const slots = async () => {
    const res = await request(app).get('/api/meal-plans?start_date=2026-12-01&end_date=2026-12-31').set(auth());
    return (res.body.data as { date: string; meal_type: string; custom_meal: string }[])
        .map((meal) => `${String(meal.date).slice(0, 10)} ${meal.meal_type} ${meal.custom_meal}`)
        .sort();
};

describe('moving a meal', () => {
    it('goes to an empty slot, another week included', async () => {
        const id = await plan('2026-12-14', 'Dîner', 'Soup');
        const res = await move(id, { date: '2026-12-22', meal_type: 'Déjeuner' });
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({ id, swapped_with: null });
        expect(await slots()).toEqual(['2026-12-22 Déjeuner Soup']);
    });

    it('swaps with the meal already there', async () => {
        const soup = await plan('2026-12-14', 'Dîner', 'Soup');
        const pasta = await plan('2026-12-15', 'Dîner', 'Pasta');
        const res = await move(soup, { date: '2026-12-15', meal_type: 'Dîner' });
        expect(res.body.data).toEqual({ id: soup, swapped_with: pasta });
        expect(await slots()).toEqual(['2026-12-14 Dîner Pasta', '2026-12-15 Dîner Soup']);
    });

    it('stays put when dropped where it is', async () => {
        const soup = await plan('2026-12-14', 'Dîner', 'Soup');
        expect((await move(soup, { date: '2026-12-14', meal_type: 'Dîner' })).body.data.swapped_with).toBeNull();
        expect(await slots()).toEqual(['2026-12-14 Dîner Soup']);
    });

    it('refuses nonsense, and the meals of another family', async () => {
        const soup = await plan('2026-12-14', 'Dîner', 'Soup');
        expect((await move(soup, { date: '14/12/2026', meal_type: 'Dîner' })).status).toBe(400);
        expect((await move(soup, { date: '2026-12-15' })).status).toBe(400);
        expect((await move('not-an-id', { date: '2026-12-15', meal_type: 'Dîner' })).status).toBe(404);

        const other = await registerWithPassword('other@example.org');
        expect((await move(soup, { date: '2026-12-15', meal_type: 'Dîner' }, other.token)).status).toBe(404);
        expect(await slots()).toEqual(['2026-12-14 Dîner Soup']);
    });
});
