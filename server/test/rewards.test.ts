import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, query, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';

// Reward points are a ledger: every line adds or removes points, and the
// balance is their sum. A pay-out may never take more than what is there, even
// when the same button is pressed twice, or on two devices at the same moment.

beforeAll(startSuite);
afterAll(stopSuite);

let parent: { token: string; user: { id: string } };

beforeEach(async () => {
    await resetState();
    parent = await registerWithPassword('parent@example.org');
});

const bearer = () => ({ Authorization: `Bearer ${parent.token}` });
const post = (path: string, body: object = {}) => request(app).post(path).set(bearer()).send(body);

const childWith = async (name: string, points: number): Promise<string> => {
    const member = await post('/api/family', { name, role: 'child' });
    expect(member.status).toBe(200);
    const id = member.body.data.id as string;
    expect((await post('/api/rewards/adjust', { member_id: id, points })).status).toBe(200);
    return id;
};

const ledger = async (memberId: string) => {
    const lines = await query("SELECT points, type FROM reward_transactions WHERE member_id = $1 ORDER BY created_at", [memberId]);
    return {
        balance: lines.rows.reduce((sum, line) => sum + line.points, 0),
        payOuts: lines.rows.filter((line) => line.type === 'redeem').map((line) => line.points as number),
    };
};

// Without the lock the two requests both pass in most attempts, not in all of
// them: several rounds make a regression all but certain to show.
const ROUNDS = 8;

describe('paying out points', () => {
    it('takes the points once and refuses what is no longer there', async () => {
        const child = await childWith('Kid', 100);

        const paid = await post('/api/rewards/redeem', { member_id: child, points: 100 });
        expect(paid.status).toBe(200);
        expect(paid.body.data).toMatchObject({ points: -100, type: 'redeem' });

        const again = await post('/api/rewards/redeem', { member_id: child, points: 1 });
        expect(again.status).toBe(400);
        expect(await ledger(child)).toEqual({ balance: 0, payOuts: [-100] });
    });

    it('pays once when the same pay-out arrives twice at the same moment', async () => {
        for (let round = 0; round < ROUNDS; round++) {
            const child = await childWith(`Kid ${round}`, 100);

            const answers = await Promise.all([
                post('/api/rewards/redeem', { member_id: child, points: 100 }),
                post('/api/rewards/redeem', { member_id: child, points: 100 }),
            ]);

            expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400]);
            expect(await ledger(child)).toEqual({ balance: 0, payOuts: [-100] });
        }
    });
});

describe('a savings goal that is reached', () => {
    it('is paid out once when it is marked as reached twice at the same moment', async () => {
        const settings = await request(app).get('/api/rewards/settings').set(bearer());
        const pointsValue = Number(settings.body.data.points_value);
        expect(pointsValue).toBeGreaterThan(0);

        for (let round = 0; round < ROUNDS; round++) {
            const child = await childWith(`Saver ${round}`, 100);
            // A goal worth 60 of the 100 points.
            const goal = await post('/api/rewards/goals', { member_id: child, title: 'Bike', target_amount: Math.round(60 * pointsValue * 100) / 100 });
            expect(goal.status).toBe(200);

            const answers = await Promise.all([
                post(`/api/rewards/goals/${goal.body.data.id}/achieve`),
                post(`/api/rewards/goals/${goal.body.data.id}/achieve`),
            ]);

            expect(answers.map((answer) => answer.status).sort()).toEqual([200, 404]);
            expect(await ledger(child)).toEqual({ balance: 40, payOuts: [-60] });
        }
    });
});
