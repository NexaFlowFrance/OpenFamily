import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, registerWithPassword, resetState, startSuite, stopSuite } from './helpers';
import { nextSevenDays } from '../src/services/ai/assistant';
import { ollamaContextFor } from '../src/services/ai/ollama';

// The quick add (issue #186): the dates a small model is given, the request
// sent to Ollama, and what the review screen is told about unusable items.

let parent: { token: string; user: { id: string } };
let ollama: http.Server;
let baseUrl: string;
let reply: unknown = { items: [] };
let rejectThink = false;
const bodies: Array<Record<string, unknown>> = [];

beforeAll(async () => {
    await startSuite();
    ollama = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
            const body = JSON.parse(raw || '{}') as Record<string, unknown>;
            bodies.push(body);
            if (rejectThink && 'think' in body) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'invalid think value' }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: { role: 'assistant', content: JSON.stringify(reply) } }));
        });
    });
    await new Promise<void>((resolve) => ollama.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise<void>((resolve) => ollama.close(() => resolve()));
    await stopSuite();
});

beforeEach(async () => {
    await resetState();
    reply = { items: [] };
    rejectThink = false;
    bodies.length = 0;
    parent = await registerWithPassword('parent@example.org');
    await request(app)
        .put('/api/ai/settings')
        .set('Authorization', `Bearer ${parent.token}`)
        .send({ provider: 'ollama', base_url: baseUrl, model: 'qwen3.5:4b', enabled: true })
        .expect(200);
});

afterEach(() => {
    ollama.closeAllConnections();
});

const parse = (text: string) =>
    request(app).post('/api/ai/parse').set('Authorization', `Bearer ${parent.token}`).send({ text });

describe('the quick add prompt', () => {
    it('spells out the seven days after today, each weekday once', () => {
        // Thursday 31 December 2026: the list runs into the next year.
        const days = nextSevenDays(new Date(2026, 11, 31, 22, 30));
        expect(days).toEqual([
            '- vendredi 2027-01-01',
            '- samedi 2027-01-02',
            '- dimanche 2027-01-03',
            '- lundi 2027-01-04',
            '- mardi 2027-01-05',
            '- mercredi 2027-01-06',
            '- jeudi 2027-01-07',
        ]);
    });

    it('sends the days to the model, and asks Ollama not to think first', async () => {
        await parse('dentist thursday at 3pm').expect(200);
        expect(bodies).toHaveLength(1);
        expect(bodies[0].think).toBe(false);
        expect(typeof bodies[0].format).toBe('object');
        const system = (bodies[0].messages as Array<{ role: string; content: string }>)[0].content;
        for (const line of nextSevenDays()) expect(system).toContain(line);
        expect(system).toContain('sans année');
        // A short prompt keeps the model's own context window.
        expect(bodies[0].options).toBeUndefined();
    });

    it("asks for a larger context only when the prompt outgrows Ollama's default", () => {
        expect(ollamaContextFor('a'.repeat(2000), 'b'.repeat(2000))).toBeUndefined();
        // 180 recipes of about 65 characters each, as in issue #194.
        const recipes = Array.from({ length: 180 }, (_, i) => `- id: 0f8fad5b-d9cb-469f-a165-70867728${String(i).padStart(4, '0')} | Recipe ${i} (Plat)`).join('\n');
        const context = ollamaContextFor('x'.repeat(900), recipes)!;
        expect(context).toBeGreaterThan(4096);
        expect(context % 2048).toBe(0);
        expect(ollamaContextFor('', 'c'.repeat(200000))).toBe(32768);
    });

    it('falls back to the plain JSON mode, without think, when Ollama refuses the request', async () => {
        rejectThink = true;
        reply = { items: [{ type: 'task', title: 'Laundry' }] };
        const response = await parse('laundry').expect(200);
        expect(bodies).toHaveLength(2);
        expect(bodies[1].format).toBe('json');
        expect('think' in bodies[1]).toBe(false);
        expect(response.body.data.items).toHaveLength(1);
    });
});

describe('items the model sent but that cannot be used', () => {
    it('are counted for the review screen', async () => {
        reply = {
            items: [
                { type: 'task', title: 'Put the laundry away' },
                { type: 'task', title: '' },
                { type: 'appointment', title: 'Dentist', start_time: 'thursday 3pm' },
                { type: 'shopping_item', title: 'Milk', category: 'Alimentation' },
            ],
        };
        const response = await parse('laundry, dentist, milk').expect(200);
        expect(response.body.data.items.map((item: { type: string }) => item.type)).toEqual(['task', 'shopping_item']);
        expect(response.body.data.skipped).toBe(2);
    });

    it('are zero when everything was read', async () => {
        reply = { items: [{ type: 'task', title: 'Laundry' }] };
        const response = await parse('laundry').expect(200);
        expect(response.body.data.skipped).toBe(0);
    });
});
