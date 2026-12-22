import { familyTimeZone } from '../lib/timeZone';
import express, { Router } from 'express';
import { getClient, query } from '../db';
import { authMiddleware, requireParent, AuthRequest } from '../middleware/auth';
import { broadcast } from '../lib/broadcaster';
import logger from '../lib/logger';
import { encryptCredentials } from '../utils/crypto';
import {
    CalendarSourceError,
    MAX_ICS_BYTES,
    MAX_SUBSCRIPTIONS,
    fetchIcs,
    loadExistingSignatures,
    loadFamilyMatchers,
    normalizeCalendarUrl,
    parseForStorage,
    regiveSubscriptionEvents,
    storeEvents,
    syncSubscription,
} from '../lib/calendarSources';
import { resolveEvents } from '../lib/calendarMatching';

const router = Router();
// This router shares /api/calendar with the public iCal feed
// (/api/calendar/:token/openfamily.ics, read by Google, Apple and Outlook
// without a session). A router.use(authMiddleware) here would run for every
// /api/calendar request and answer 401 to the feed, as it did in 1.8.0: each
// route checks the login itself.

const normalizeColor = (value: unknown, fallback: string): string => {
    const color = typeof value === 'string' ? value.trim().toUpperCase() : '';
    return /^#[0-9A-F]{6}$/.test(color) ? color : fallback;
};

const isOn = (value: unknown): boolean => value === true || value === 'true' || value === '1' || value === 1;

/** Only this family's members; anything else is dropped. */
const familyMemberIds = async (value: unknown, userId: string): Promise<string[]> => {
    const wanted = (Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [])
        .map((id) => String(id).trim())
        .filter(Boolean);
    if (wanted.length === 0) return [];
    const found = await query(
        'SELECT id FROM family_members WHERE user_id = $1 AND id::text = ANY($2::text[])',
        [userId, wanted]
    );
    const valid = new Set(found.rows.map((r: any) => String(r.id)));
    return wanted.filter((id) => valid.has(id));
};

const sourceErrorResponse = (res: express.Response, error: unknown, context: string) => {
    if (error instanceof CalendarSourceError) {
        return res.status(400).json({ success: false, error: error.code });
    }
    logger.error(context, { error: error instanceof Error ? error.message : String(error) });
    return res.status(500).json({ success: false, error: 'Internal server error' });
};

const publicSubscription = (row: any) => ({
    id: row.id,
    name: row.name,
    url_host: row.url_host,
    color: row.color,
    family_member_ids: Array.isArray(row.family_member_ids) ? row.family_member_ids : [],
    match_members: Boolean(row.match_members),
    last_synced_at: row.last_synced_at,
    last_error: row.last_error,
    event_count: row.event_count,
    created_at: row.created_at,
});

const userLanguage = async (req: AuthRequest) => {
    const r = await query('SELECT language FROM users WHERE id = $1', [req.actualUserId ?? req.userId]);
    return r.rows[0]?.language ?? 'fr';
};

// ─── one-off .ics file import ───────────────────────────────────────────────
// The file is the raw request body (text/calendar), read here after the login
// and parent checks, with its own size limit. ?match=1 gives each event to the
// family members it names. An event the calendar already has is left out.

// What an import would do, without writing anything: how many events, for
// whom, and how many the calendar already has.
router.post(
    '/import/preview',
    authMiddleware,
    requireParent,
    express.text({ type: () => true, limit: MAX_ICS_BYTES }),
    async (req: AuthRequest, res) => {
        try {
            const ics = typeof req.body === 'string' ? req.body : '';
            const parsed = parseForStorage(ics, await userLanguage(req), false, await familyTimeZone(req.userId!));
            const people = isOn(req.query.match) ? await loadFamilyMatchers(req.userId!) : [];
            const color = normalizeColor(req.query.color, '#3B82F6');
            const memberIds = await familyMemberIds(req.query.member_ids, req.userId!);
            const { items, inFileDuplicates } = resolveEvents(parsed.events, { people, color, memberIds });
            const known = await loadExistingSignatures(req.userId!);
            // Imported before from this file: brought up to date, not added again.
            const imported = new Set((await query(
                'SELECT external_uid FROM appointments WHERE user_id = $1 AND subscription_id IS NULL AND external_uid IS NOT NULL',
                [req.userId]
            )).rows.map((r: any) => r.external_uid));

            const byMember = new Map(people.map((p) => [p.id, 0]));
            let shared = 0;
            let unmatched = 0;
            let alreadyThere = 0;
            let toUpdate = 0;
            const sample: any[] = [];
            for (const item of items) {
                const again = imported.has(item.event.uid);
                const exists = !again && known.has(item.signature);
                if (again) toUpdate++;
                if (exists) {
                    alreadyThere++;
                    continue;
                }
                for (const id of item.matched) byMember.set(id, (byMember.get(id) ?? 0) + 1);
                if (item.matched.length >= 2) shared++;
                if (item.matched.length === 0) unmatched++;
                if (sample.length < 8 && !again) {
                    sample.push({
                        title: item.event.title,
                        start: item.event.start,
                        all_day: item.event.allDay,
                        color: item.color,
                        family_member_ids: item.memberIds,
                    });
                }
            }
            res.json({
                success: true,
                data: {
                    name: parsed.name,
                    total: items.length,
                    to_add: items.length - alreadyThere - toUpdate,
                    to_update: toUpdate,
                    already_there: alreadyThere,
                    listed_twice: inFileDuplicates,
                    truncated: parsed.truncated,
                    shared,
                    unmatched,
                    by_member: people.map((p) => ({ id: p.id, name: p.name, color: p.color, count: byMember.get(p.id) ?? 0 })),
                    sample,
                },
            });
        } catch (error) {
            return sourceErrorResponse(res, error, 'calendar_import.preview_failed');
        }
    }
);

router.post(
    '/import',
    authMiddleware,
    requireParent,
    express.text({ type: () => true, limit: MAX_ICS_BYTES }),
    async (req: AuthRequest, res) => {
        try {
            const ics = typeof req.body === 'string' ? req.body : '';
            const parsed = parseForStorage(ics, await userLanguage(req), false, await familyTimeZone(req.userId!));
            const client = await getClient();
            try {
                await client.query('BEGIN');
                const stored = await storeEvents(client, {
                    userId: req.userId!,
                    subscriptionId: null,
                    color: normalizeColor(req.query.color, '#3B82F6'),
                    memberIds: await familyMemberIds(req.query.member_ids, req.userId!),
                    events: parsed.events,
                    removeMissing: false,
                    people: isOn(req.query.match) ? await loadFamilyMatchers(req.userId!) : [],
                    skipExisting: true,
                });
                await client.query('COMMIT');
                broadcast(req.userId!, { type: 'update', entity: 'appointments', action: 'created' });
                res.json({
                    success: true,
                    data: { ...stored, total: parsed.events.length, truncated: parsed.truncated, name: parsed.name },
                });
            } catch (error) {
                await client.query('ROLLBACK').catch(() => undefined);
                throw error;
            } finally {
                client.release();
            }
        } catch (error) {
            return sourceErrorResponse(res, error, 'calendar_import.failed');
        }
    }
);

// ─── followed calendars ─────────────────────────────────────────────────────
router.get('/subscriptions', authMiddleware, async (req: AuthRequest, res) => {
    try {
        const result = await query(
            'SELECT * FROM calendar_subscriptions WHERE user_id = $1 ORDER BY created_at ASC',
            [req.userId]
        );
        res.json({ success: true, data: result.rows.map(publicSubscription) });
    } catch (error) {
        return sourceErrorResponse(res, error, 'calendar_subscriptions.list_failed');
    }
});

router.post('/subscriptions', authMiddleware, requireParent, async (req: AuthRequest, res) => {
    try {
        const count = await query('SELECT COUNT(*)::int AS n FROM calendar_subscriptions WHERE user_id = $1', [req.userId]);
        if (count.rows[0].n >= MAX_SUBSCRIPTIONS) {
            return res.status(400).json({ success: false, error: 'TOO_MANY' });
        }
        const url = normalizeCalendarUrl(req.body?.url);
        // Read it once before saving: a wrong address is refused right away.
        const parsed = parseForStorage(
            await fetchIcs(url.toString()),
            await userLanguage(req),
            true,
            await familyTimeZone(req.userId!),
        );
        const name = (typeof req.body?.name === 'string' && req.body.name.trim()
            ? req.body.name.trim()
            : parsed.name ?? url.hostname).slice(0, 100);
        const color = normalizeColor(req.body?.color, '#3B82F6');
        const memberIds = await familyMemberIds(req.body?.family_member_ids, req.userId!);
        const matchMembers = isOn(req.body?.match_members);
        const people = matchMembers ? await loadFamilyMatchers(req.userId!) : [];

        const client = await getClient();
        let subscription: any;
        try {
            await client.query('BEGIN');
            const inserted = await client.query(
                `INSERT INTO calendar_subscriptions
                    (user_id, name, encrypted_url, url_host, color, family_member_ids, match_members, last_synced_at, event_count)
                 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, now(), $8)
                 RETURNING *`,
                [req.userId, name, encryptCredentials({ url: url.toString() }), url.hostname.slice(0, 255),
                    color, JSON.stringify(memberIds), matchMembers, parsed.events.length]
            );
            subscription = inserted.rows[0];
            await storeEvents(client, {
                userId: req.userId!,
                subscriptionId: subscription.id,
                color,
                memberIds,
                events: parsed.events,
                removeMissing: false,
                people,
            });
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
        broadcast(req.userId!, { type: 'update', entity: 'appointments', action: 'created' });
        res.json({ success: true, data: { ...publicSubscription(subscription), truncated: parsed.truncated } });
    } catch (error) {
        return sourceErrorResponse(res, error, 'calendar_subscriptions.create_failed');
    }
});

// Name, colour, members and matching; they apply to its events too, except to
// an event whose people were chosen by hand.
router.put('/subscriptions/:id', authMiddleware, requireParent, async (req: AuthRequest, res) => {
    try {
        const current = await query(
            'SELECT * FROM calendar_subscriptions WHERE id = $1 AND user_id = $2',
            [req.params.id, req.userId]
        );
        const sub = current.rows[0];
        if (!sub) return res.status(404).json({ success: false, error: 'Not found' });

        const name = typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim().slice(0, 100) : sub.name;
        const color = req.body?.color !== undefined ? normalizeColor(req.body.color, sub.color) : sub.color;
        const memberIds: string[] = req.body?.family_member_ids !== undefined
            ? await familyMemberIds(req.body.family_member_ids, req.userId!)
            : Array.isArray(sub.family_member_ids) ? sub.family_member_ids : [];
        const matchMembers = req.body?.match_members !== undefined ? isOn(req.body.match_members) : Boolean(sub.match_members);

        const updated = await query(
            `UPDATE calendar_subscriptions SET name = $2, color = $3, family_member_ids = $4::jsonb, match_members = $5, updated_at = now()
             WHERE id = $1 RETURNING *`,
            [sub.id, name, color, JSON.stringify(memberIds), matchMembers]
        );
        // An event whose people were chosen by hand still follows the colour
        // of its calendar if it had it.
        if (color !== sub.color) {
            await query(
                'UPDATE appointments SET color = $3 WHERE subscription_id = $1 AND members_set_by_hand AND color = $2',
                [sub.id, sub.color, color]
            );
        }
        await regiveSubscriptionEvents({ query }, {
            id: sub.id, user_id: req.userId!, color, family_member_ids: memberIds, match_members: matchMembers,
        });
        broadcast(req.userId!, { type: 'update', entity: 'appointments', action: 'updated' });
        res.json({ success: true, data: publicSubscription(updated.rows[0]) });
    } catch (error) {
        return sourceErrorResponse(res, error, 'calendar_subscriptions.update_failed');
    }
});

router.post('/subscriptions/:id/sync', authMiddleware, requireParent, async (req: AuthRequest, res) => {
    try {
        const owned = await query('SELECT 1 FROM calendar_subscriptions WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
        if (owned.rows.length === 0) return res.status(404).json({ success: false, error: 'Not found' });
        const result = await syncSubscription(req.params.id);
        const row = await query('SELECT * FROM calendar_subscriptions WHERE id = $1', [req.params.id]);
        res.json({ success: true, data: { ...publicSubscription(row.rows[0]), result } });
    } catch (error) {
        return sourceErrorResponse(res, error, 'calendar_subscriptions.sync_failed');
    }
});

// Unfollowing removes its events (they belong to the source).
router.delete('/subscriptions/:id', authMiddleware, requireParent, async (req: AuthRequest, res) => {
    try {
        const removed = await query(
            'DELETE FROM calendar_subscriptions WHERE id = $1 AND user_id = $2 RETURNING id',
            [req.params.id, req.userId]
        );
        if (removed.rows.length === 0) return res.status(404).json({ success: false, error: 'Not found' });
        broadcast(req.userId!, { type: 'update', entity: 'appointments', action: 'deleted' });
        res.json({ success: true });
    } catch (error) {
        return sourceErrorResponse(res, error, 'calendar_subscriptions.delete_failed');
    }
});

export default router;
