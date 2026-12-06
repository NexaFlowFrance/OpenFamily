import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';

// The limit on the routes that call another server (30 in 15 minutes). The
// shopping, pantry and meal pages read the list of integrations each time
// they open, to know what to offer: that read asks nobody outside.

let token = '';

beforeAll(async () => {
    await startSuite();
    await resetState();
    token = (await registerWithPassword('parent@example.org')).token;
});
afterAll(stopSuite);

const get = (path: string) => request(app).get(path).set('Authorization', `Bearer ${token}`);

describe('the limit on routes that call another server', () => {
    it('does not count reading the list of integrations', async () => {
        for (let i = 0; i < 40; i += 1) {
            const response = await get('/api/integrations');
            expect(response.status).toBe(200);
        }
    });

    it('still stops the calls that go out', async () => {
        const statuses: number[] = [];
        for (let i = 0; i < 31; i += 1) {
            statuses.push((await get('/api/integrations/homebox/search?q=drill')).status);
        }
        // No Homebox is connected: 404 until the limit, then refused.
        expect(statuses.slice(0, 30).every((status) => status === 404)).toBe(true);
        expect(statuses[30]).toBe(429);
    });
});
