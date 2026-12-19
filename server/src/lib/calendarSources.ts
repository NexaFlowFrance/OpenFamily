/**
 * Outside calendars in OpenFamily: a one-off .ics file import, and calendars
 * followed by address (Google Calendar's secret iCal address, Outlook, Apple,
 * Proton...) that are refreshed on a schedule.
 *
 * Events keep their source identifier (external_uid) and a fingerprint of their
 * content (external_hash): a refresh or a second import of the same file
 * updates what changed, adds what is new and, for a followed calendar, removes
 * what its source no longer has. Locally chosen members, reminders and notes
 * are kept across refreshes.
 */
import { familyTimeZone, serverTimeZone } from './timeZone';
import crypto from 'node:crypto';
import cron from 'node-cron';
import { PoolClient } from 'pg';
import { getClient, query } from '../db';
import { broadcast } from './broadcaster';
import logger from './logger';
import { safeFetch, readCappedBuffer } from './safeFetch';
import { decryptCredentials } from '../utils/crypto';
import { IcsEvent, IcsError, parseIcs } from './icsCalendar';
import {
    PersonMatcher,
    RetroactiveSmartParsePlan,
    StoredAppointmentForParse,
    eventDedupSignature,
    mergeMemberIds,
    planRetroactiveSmartParse,
    resolveAndDeduplicateEvents,
} from './calendarMatching';
import { parseStringArray } from './normalize';

export const MAX_SUBSCRIPTIONS = 10;
export const MAX_EVENTS_PER_SOURCE = 5000;
export const MAX_ICS_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const REFRESH_EVERY_MINUTES = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export type SourceErrorCode = 'INVALID_URL' | 'FETCH_FAILED' | 'NOT_ICS' | 'TOO_LARGE' | 'EMPTY';

export class CalendarSourceError extends Error {
    constructor(public code: SourceErrorCode, message?: string) {
        super(message ?? code);
    }
}

const UNTITLED: Record<string, string> = {
    fr: 'Sans titre', en: 'Untitled', pt: 'Sem título', ru: 'Без названия', es: 'Sin título', ca: 'Sense títol', zh: '无标题', de: 'Ohne Titel', ja: '無題',
};
export const untitledFor = (language: unknown): string =>
    UNTITLED[String(language ?? '').slice(0, 2)] ?? UNTITLED.fr;

/** "webcal://" is how calendar sites offer subscriptions; it is plain https. */
export function normalizeCalendarUrl(raw: unknown): URL {
    const value = typeof raw === 'string' ? raw.trim().replace(/^webcals?:\/\//i, 'https://') : '';
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new CalendarSourceError('INVALID_URL');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new CalendarSourceError('INVALID_URL');
    return url;
}

export async function fetchIcs(url: string): Promise<string> {
    let response: Response;
    try {
        response = await safeFetch(url, {
            timeoutMs: FETCH_TIMEOUT_MS,
            headers: { Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.5', 'User-Agent': 'OpenFamily calendar' },
        });
    } catch (error) {
        throw new CalendarSourceError('FETCH_FAILED', error instanceof Error ? error.message : undefined);
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new CalendarSourceError('FETCH_FAILED', `HTTP ${response.status}`);
    }
    let body: Buffer;
    try {
        body = await readCappedBuffer(response, MAX_ICS_BYTES);
    } catch {
        throw new CalendarSourceError('TOO_LARGE');
    }
    return body.toString('utf8');
}

/** Parse for storage: followed calendars keep a rolling year behind and ahead. */
export function parseForStorage(ics: string, language: unknown, followed: boolean, timeZone: string) {
    const now = Date.now();
    try {
        return parseIcs(ics, {
            timeZone,
            windowStart: followed ? new Date(now - 365 * DAY_MS) : null,
            windowEnd: new Date(now + (followed ? 365 : 2 * 365) * DAY_MS),
            untitled: untitledFor(language),
            maxEvents: MAX_EVENTS_PER_SOURCE,
        });
    } catch (error) {
        if (error instanceof IcsError) throw new CalendarSourceError(error.code === 'EMPTY' ? 'EMPTY' : 'NOT_ICS');
        throw error;
    }
}

/** Loads a family's members (with colour and optional match aliases) for smart matching. */
export async function loadFamilyMatchers(
    userId: string,
    includeIds?: string[],
    runner: { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> } = { query },
): Promise<PersonMatcher[]> {
    const res = await runner.query(
        'SELECT id, name, color, match_aliases FROM family_members WHERE user_id = $1 ORDER BY name ASC',
        [userId],
    );
    const allow = includeIds && includeIds.length > 0 ? new Set(includeIds) : null;
    return res.rows
        .filter((row: any) => !allow || allow.has(String(row.id)))
        .map((row: any) => ({
            id: String(row.id),
            name: String(row.name),
            color: String(row.color || '#3B82F6'),
            aliases: parseStringArray(row.match_aliases),
        }));
}

/** Canonical signatures of every appointment currently stored for a family. */
export async function loadExistingSignatures(userId: string): Promise<Set<string>> {
    const res = await query(
        `SELECT title, start_time, end_time, is_all_day,
                recurrence_frequency, recurrence_interval, recurrence_until
         FROM appointments
         WHERE user_id = $1`,
        [userId],
    );
    const sigs = new Set<string>();
    for (const row of res.rows) {
        sigs.add(eventDedupSignature({
            title: row.title,
            start: row.start_time,
            end: row.end_time,
            allDay: Boolean(row.is_all_day),
            recurrenceFrequency: row.recurrence_frequency,
            recurrenceInterval: row.recurrence_interval,
            recurrenceUntil: row.recurrence_until,
        }));
    }
    return sigs;
}

const fingerprint = (event: IcsEvent) =>
    crypto.createHash('sha256').update(JSON.stringify({
        title: event.title,
        description: event.description,
        location: event.location,
        start: event.start,
        end: event.end,
        allDay: event.allDay,
        recurrence: event.recurrence,
        exceptions: event.exceptions,
    })).digest('hex').slice(0, 32);

export interface StoreResult {
    created: number;
    updated: number;
    unchanged: number;
    removed: number;
    duplicatesRemoved: number;
    matchedEvents: number;
    sharedEvents: number;
    unmatchedEvents: number;
}

interface ExistingAppointmentRow {
    id: string;
    title: string;
    description: string | null;
    location: string | null;
    start_time: string;
    end_time: string | null;
    is_all_day: boolean;
    recurrence_frequency: string | null;
    recurrence_interval: number | null;
    recurrence_until: string | null;
    external_uid: string | null;
    external_hash: string | null;
    subscription_id: string | null;
    color: string | null;
    family_member_ids: string[];
    linked_budget_entry_id: string | null;
    linked_recurring_expense_id: string | null;
}

const sameIdList = (a: string[], b: string[]) =>
    a.length === b.length && a.every((v, i) => v === b[i]);

const hasBudgetLink = (row: ExistingAppointmentRow) =>
    Boolean(row.linked_budget_entry_id || row.linked_recurring_expense_id);

const canDeleteDuplicate = (row: ExistingAppointmentRow, subscriptionId: string | null) =>
    !hasBudgetLink(row) && (row.subscription_id === subscriptionId || (subscriptionId === null && row.subscription_id === null));

/**
 * Writes parsed events for one source inside the caller's transaction.
 * `subscriptionId` null means a one-off file import.
 */
export async function storeEvents(
    client: PoolClient,
    options: {
        userId: string;
        subscriptionId: string | null;
        color: string;
        memberIds: string[];
        events: IcsEvent[];
        removeMissing: boolean;
        matchMembers?: boolean;
        people?: PersonMatcher[];
        deduplicate?: boolean;
    }
): Promise<StoreResult> {
    const {
        userId,
        subscriptionId,
        color,
        memberIds,
        events,
        matchMembers = false,
        people = [],
        deduplicate = false,
    } = options;

    const resolved = resolveAndDeduplicateEvents(events, {
        mode: matchMembers ? 'smart' : 'straight',
        people,
        fallbackColor: color,
        fallbackMemberIds: memberIds,
        deduplicate,
    });
    const colorById = new Map(people.map((p) => [p.id, p.color]));

    const existingRes = deduplicate
        ? await client.query(
            `SELECT id, title, description, location, start_time, end_time, is_all_day,
                    recurrence_frequency, recurrence_interval, recurrence_until,
                    external_uid, external_hash, subscription_id, color, family_member_ids,
                    linked_budget_entry_id, linked_recurring_expense_id
             FROM appointments
             WHERE user_id = $1
             ORDER BY created_at ASC, id ASC`,
            [userId],
        )
        : await client.query(
            `SELECT id, title, description, location, start_time, end_time, is_all_day,
                    recurrence_frequency, recurrence_interval, recurrence_until,
                    external_uid, external_hash, subscription_id, color, family_member_ids,
                    linked_budget_entry_id, linked_recurring_expense_id
             FROM appointments
             WHERE user_id = $1 AND subscription_id IS NOT DISTINCT FROM $2 AND external_uid IS NOT NULL`,
            [userId, subscriptionId],
        );

    const existingRows: ExistingAppointmentRow[] = existingRes.rows.map((r: any) => ({
        ...r,
        id: String(r.id),
        subscription_id: r.subscription_id ? String(r.subscription_id) : null,
        family_member_ids: Array.isArray(r.family_member_ids) ? r.family_member_ids.map(String) : [],
    }));

    const byUid = new Map<string, ExistingAppointmentRow>();
    const bySignature = new Map<string, ExistingAppointmentRow[]>();

    for (const row of existingRows) {
        if (row.subscription_id === subscriptionId && row.external_uid) {
            byUid.set(row.external_uid, row);
        }
        if (deduplicate) {
            const sig = eventDedupSignature({
                title: row.title,
                start: row.start_time,
                end: row.end_time,
                allDay: Boolean(row.is_all_day),
                recurrenceFrequency: row.recurrence_frequency,
                recurrenceInterval: row.recurrence_interval,
                recurrenceUntil: row.recurrence_until,
            });
            const list = bySignature.get(sig) ?? [];
            list.push(row);
            bySignature.set(sig, list);
        }
    }

    const result: StoreResult = {
        created: 0,
        updated: 0,
        unchanged: 0,
        removed: 0,
        duplicatesRemoved: resolved.inFileDuplicates,
        matchedEvents: resolved.matchedEvents,
        sharedEvents: resolved.sharedEvents,
        unmatchedEvents: resolved.unmatchedEvents,
    };
    const keptSubscriptionIds = new Set<string>();
    const deletedIds = new Set<string>();

    const deleteRow = async (row: ExistingAppointmentRow) => {
        if (deletedIds.has(row.id)) return;
        await client.query('DELETE FROM appointments WHERE id = $1', [row.id]);
        deletedIds.add(row.id);
        if (row.subscription_id === subscriptionId && row.external_uid && byUid.get(row.external_uid)?.id === row.id) {
            byUid.delete(row.external_uid);
        }
        result.duplicatesRemoved++;
    };

    const writeExceptions = async (appointmentId: string, event: IcsEvent) => {
        if (!event.recurrence) return;
        for (const exception of event.exceptions) {
            await client.query(
                `INSERT INTO appointment_recurrence_exceptions
                    (appointment_id, occurrence_date, exception_type, override_data)
                 VALUES ($1, $2::date, $3, $4::jsonb)
                 ON CONFLICT (appointment_id, occurrence_date)
                 DO UPDATE SET exception_type = EXCLUDED.exception_type, override_data = EXCLUDED.override_data`,
                [appointmentId, exception.date, exception.type, exception.data ? JSON.stringify(exception.data) : null]
            );
        }
    };

    const pickSurvivor = (candidates: ExistingAppointmentRow[], preferredId?: string): ExistingAppointmentRow => {
        const budgetLinked = candidates.find(hasBudgetLink);
        if (budgetLinked) return budgetLinked;
        if (preferredId) {
            const preferred = candidates.find((c) => c.id === preferredId);
            if (preferred) return preferred;
        }
        const sameScope = candidates.find((c) => c.subscription_id === subscriptionId);
        return sameScope ?? candidates[0];
    };

    for (const item of resolved.items) {
        const { event, signature } = item;
        const hash = fingerprint(event);

        const uidRow = byUid.get(event.uid);
        const activeUidRow = uidRow && !deletedIds.has(uidRow.id) ? uidRow : undefined;
        const sigCandidates = deduplicate
            ? (bySignature.get(signature) ?? []).filter((r) => !deletedIds.has(r.id))
            : [];

        const allCandidates: ExistingAppointmentRow[] = [];
        if (activeUidRow) allCandidates.push(activeUidRow);
        for (const cand of sigCandidates) {
            if (!allCandidates.some((c) => c.id === cand.id)) allCandidates.push(cand);
        }

        if (allCandidates.length > 0) {
            const survivor = pickSurvivor(allCandidates, activeUidRow?.id);
            const extras = allCandidates.filter((c) => c.id !== survivor.id);

            // Merge people from any duplicate rows we are collapsing, plus newly matched people.
            let targetMemberIds = matchMembers
                ? [...item.memberIds]
                : (survivor.family_member_ids.length > 0 ? [...survivor.family_member_ids] : [...item.memberIds]);

            if (deduplicate) {
                for (const extra of extras) {
                    targetMemberIds = mergeMemberIds(targetMemberIds, extra.family_member_ids);
                }
                // Also preserve existing people on a non-UID duplicate match (e.g.
                // merging two separate person calendars that share an event).
                if (!activeUidRow || survivor.id !== activeUidRow.id) {
                    targetMemberIds = mergeMemberIds(survivor.family_member_ids, targetMemberIds);
                }
            }

            // Delete any redundant duplicates we own before updating the survivor.
            for (const extra of extras) {
                if (canDeleteDuplicate(extra, subscriptionId)) {
                    await deleteRow(extra);
                }
            }

            const targetColor = matchMembers
                ? (targetMemberIds.length > 0 ? (colorById.get(targetMemberIds[0]) ?? item.color) : item.color)
                : (survivor.color || item.color);

            // If the survivor belongs to a DIFFERENT subscription (e.g. a one-off
            // import colliding with a followed calendar), do not create a duplicate;
            // only merge any newly discovered family members onto it.
            if (survivor.subscription_id !== subscriptionId) {
                result.duplicatesRemoved++;
                if (!sameIdList(survivor.family_member_ids, targetMemberIds)) {
                    await client.query(
                        `UPDATE appointments
                         SET family_member_ids = $1::jsonb, updated_at = CURRENT_TIMESTAMP
                         WHERE id = $2`,
                        [JSON.stringify(targetMemberIds), survivor.id],
                    );
                    survivor.family_member_ids = targetMemberIds;
                    result.updated++;
                } else {
                    result.unchanged++;
                }
                continue;
            }

            if (subscriptionId) keptSubscriptionIds.add(survivor.id);

            const metadataChanged = matchMembers
                ? (survivor.color !== targetColor || !sameIdList(survivor.family_member_ids, targetMemberIds))
                : (deduplicate && !sameIdList(survivor.family_member_ids, targetMemberIds));
            const contentChanged = survivor.external_hash !== hash;

            if (!contentChanged && !metadataChanged) {
                result.unchanged++;
                continue;
            }

            const recurrence = event.recurrence;
            const nextUid = survivor.external_uid ?? event.uid;
            const fields = [
                event.title,
                event.description ?? survivor.description,
                event.start,
                event.end,
                event.location ?? survivor.location,
                event.allDay,
                recurrence?.frequency ?? 'none',
                recurrence?.interval ?? 1,
                recurrence?.until ?? null,
                hash,
            ];

            if (matchMembers || metadataChanged) {
                await client.query(
                    `UPDATE appointments
                     SET title = $1, description = $2, start_time = $3, end_time = $4, location = $5,
                         is_all_day = $6, recurrence_frequency = $7, recurrence_interval = $8,
                         recurrence_until = $9, external_hash = $10, color = $11,
                         family_member_ids = $12::jsonb, external_uid = $13, updated_at = CURRENT_TIMESTAMP
                     WHERE id = $14`,
                    [...fields, targetColor, JSON.stringify(targetMemberIds), nextUid, survivor.id],
                );
                survivor.color = targetColor;
                survivor.family_member_ids = targetMemberIds;
            } else {
                await client.query(
                    `UPDATE appointments
                     SET title = $1, description = $2, start_time = $3, end_time = $4, location = $5,
                         is_all_day = $6, recurrence_frequency = $7, recurrence_interval = $8,
                         recurrence_until = $9, external_hash = $10, external_uid = $11, updated_at = CURRENT_TIMESTAMP
                     WHERE id = $12`,
                    [...fields, nextUid, survivor.id],
                );
            }
            survivor.external_hash = hash;
            survivor.external_uid = nextUid;
            byUid.set(nextUid, survivor);

            if (contentChanged) {
                await client.query('DELETE FROM appointment_recurrence_exceptions WHERE appointment_id = $1', [survivor.id]);
                await writeExceptions(survivor.id, event);
            }
            result.updated++;
            continue;
        }

        // New event — insert.
        const recurrence = event.recurrence;
        const fields = [
            event.title,
            event.description,
            event.start,
            event.end,
            event.location,
            event.allDay,
            recurrence?.frequency ?? 'none',
            recurrence?.interval ?? 1,
            recurrence?.until ?? null,
            hash,
        ];
        const inserted = await client.query(
            `INSERT INTO appointments (
                title, description, start_time, end_time, location, is_all_day,
                recurrence_frequency, recurrence_interval, recurrence_until, external_hash,
                user_id, subscription_id, external_uid, color, family_member_ids
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)
             RETURNING id`,
            [...fields, userId, subscriptionId, event.uid, item.color, JSON.stringify(item.memberIds)]
        );
        const appointmentId = String(inserted.rows[0].id);
        await writeExceptions(appointmentId, event);
        if (subscriptionId) keptSubscriptionIds.add(appointmentId);
        result.created++;

        const createdRow: ExistingAppointmentRow = {
            id: appointmentId,
            title: event.title,
            description: event.description,
            location: event.location,
            start_time: event.start,
            end_time: event.end,
            is_all_day: event.allDay,
            recurrence_frequency: recurrence?.frequency ?? 'none',
            recurrence_interval: recurrence?.interval ?? 1,
            recurrence_until: recurrence?.until ?? null,
            external_uid: event.uid,
            external_hash: hash,
            subscription_id: subscriptionId,
            color: item.color,
            family_member_ids: item.memberIds,
            linked_budget_entry_id: null,
            linked_recurring_expense_id: null,
        };
        byUid.set(event.uid, createdRow);
        if (deduplicate) {
            const list = bySignature.get(signature) ?? [];
            list.push(createdRow);
            bySignature.set(signature, list);
        }
    }

    // Sweep any pre-existing duplicate entries already sitting on the calendar
    // (same normalized title, time and recurrence), merging their people and
    // deleting the redundant rows.
    if (deduplicate) {
        for (const rows of bySignature.values()) {
            const active = rows.filter((r) => !deletedIds.has(r.id));
            if (active.length <= 1) continue;
            const survivor = pickSurvivor(active);
            let mergedMembers = [...survivor.family_member_ids];
            let deletedAny = false;
            for (const extra of active) {
                if (extra.id === survivor.id) continue;
                if (!canDeleteDuplicate(extra, subscriptionId)) continue;
                mergedMembers = mergeMemberIds(mergedMembers, extra.family_member_ids);
                await deleteRow(extra);
                deletedAny = true;
            }
            if (deletedAny && !sameIdList(survivor.family_member_ids, mergedMembers)) {
                const updatedColor = matchMembers && mergedMembers.length > 0
                    ? (colorById.get(mergedMembers[0]) ?? survivor.color ?? color)
                    : (survivor.color ?? color);
                await client.query(
                    `UPDATE appointments
                     SET family_member_ids = $1::jsonb, color = $2, updated_at = CURRENT_TIMESTAMP
                     WHERE id = $3`,
                    [JSON.stringify(mergedMembers), updatedColor, survivor.id],
                );
                survivor.family_member_ids = mergedMembers;
                survivor.color = updatedColor;
            }
        }
    }

    if (options.removeMissing && subscriptionId) {
        const removed = await client.query(
            `DELETE FROM appointments
             WHERE subscription_id = $1 AND NOT (id = ANY($2::uuid[]))
             RETURNING id`,
            [subscriptionId, [...keptSubscriptionIds]]
        );
        result.removed = removed.rowCount ?? 0;
    }
    return result;
}

const syncing = new Set<string>();

/** Refreshes one followed calendar; records the outcome on the subscription. */
export async function syncSubscription(subscriptionId: string): Promise<StoreResult & { total: number }> {
    if (syncing.has(subscriptionId)) throw new CalendarSourceError('FETCH_FAILED', 'Already refreshing');
    syncing.add(subscriptionId);
    try {
        const found = await query(
            `SELECT s.*, COALESCE(u.language, 'fr') AS language
             FROM calendar_subscriptions s JOIN users u ON u.id = s.user_id
             WHERE s.id = $1`,
            [subscriptionId]
        );
        const sub = found.rows[0];
        if (!sub) throw new CalendarSourceError('INVALID_URL', 'Subscription not found');
        try {
            const { url } = decryptCredentials(sub.encrypted_url);
            const parsed = parseForStorage(
                await fetchIcs(normalizeCalendarUrl(url).toString()),
                sub.language,
                true,
                await familyTimeZone(sub.user_id),
            );
            const matchMembers = Boolean(sub.match_members);
            const people = matchMembers ? await loadFamilyMatchers(sub.user_id) : [];
            const client = await getClient();
            let stored: StoreResult;
            try {
                await client.query('BEGIN');
                stored = await storeEvents(client, {
                    userId: sub.user_id,
                    subscriptionId,
                    color: sub.color,
                    memberIds: Array.isArray(sub.family_member_ids) ? sub.family_member_ids : [],
                    events: parsed.events,
                    removeMissing: true,
                    matchMembers,
                    people,
                    deduplicate: matchMembers,
                });
                await client.query(
                    `UPDATE calendar_subscriptions
                     SET last_synced_at = now(), last_error = NULL, event_count = $2, updated_at = now()
                     WHERE id = $1`,
                    [subscriptionId, parsed.events.length]
                );
                await client.query('COMMIT');
            } catch (error) {
                await client.query('ROLLBACK').catch(() => undefined);
                throw error;
            } finally {
                client.release();
            }
            if (stored.created || stored.updated || stored.removed || stored.duplicatesRemoved) {
                broadcast(sub.user_id, { type: 'update', entity: 'appointments', action: 'synced' });
            }
            return { ...stored, total: parsed.events.length };
        } catch (error) {
            const code = error instanceof CalendarSourceError ? error.code : 'FETCH_FAILED';
            await query(
                'UPDATE calendar_subscriptions SET last_error = $2, last_synced_at = now(), updated_at = now() WHERE id = $1',
                [subscriptionId, code]
            ).catch(() => undefined);
            throw error;
        }
    } finally {
        syncing.delete(subscriptionId);
    }
}

async function refreshAll(): Promise<void> {
    try {
        const due = await query(
            `SELECT id FROM calendar_subscriptions
             WHERE last_synced_at IS NULL OR last_synced_at < now() - ($1 || ' minutes')::interval
             ORDER BY last_synced_at NULLS FIRST`,
            [String(REFRESH_EVERY_MINUTES - 5)]
        );
        for (const row of due.rows) {
            try {
                await syncSubscription(row.id);
            } catch (error) {
                logger.warn('calendar_subscription.refresh_failed', {
                    subscriptionId: row.id,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
    } catch (error) {
        logger.error('calendar_subscription.scheduler_error', {
            error: error instanceof Error ? error.message : String(error),
        });
    }
}

export function startCalendarSubscriptionScheduler(): void {
    cron.schedule(`*/${REFRESH_EVERY_MINUTES} * * * *`, () => {
        void refreshAll();
    }, { timezone: serverTimeZone() });
    logger.info('calendar_subscription.scheduler_started', { everyMinutes: REFRESH_EVERY_MINUTES });
}

/** Loads all appointments for a family in the shape needed by planRetroactiveSmartParse. */
export async function loadStoredAppointmentsForParse(
    userId: string,
    runner: { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> } = { query },
): Promise<StoredAppointmentForParse[]> {
    const res = await runner.query(
        `SELECT id, title, description, start_time, end_time, is_all_day,
                recurrence_frequency, recurrence_interval, recurrence_until,
                subscription_id, color, family_member_ids,
                linked_budget_entry_id, linked_recurring_expense_id
         FROM appointments
         WHERE user_id = $1
         ORDER BY created_at ASC, id ASC`,
        [userId],
    );
    return res.rows.map((r: any) => ({
        id: String(r.id),
        title: String(r.title ?? ''),
        description: r.description ?? null,
        start_time: String(r.start_time ?? ''),
        end_time: r.end_time ? String(r.end_time) : null,
        is_all_day: Boolean(r.is_all_day),
        recurrence_frequency: r.recurrence_frequency ?? 'none',
        recurrence_interval: r.recurrence_interval ?? 1,
        recurrence_until: r.recurrence_until ? String(r.recurrence_until) : null,
        subscription_id: r.subscription_id ? String(r.subscription_id) : null,
        color: r.color ?? null,
        family_member_ids: Array.isArray(r.family_member_ids) ? r.family_member_ids.map(String) : [],
        linked_budget_entry_id: r.linked_budget_entry_id ? String(r.linked_budget_entry_id) : null,
        linked_recurring_expense_id: r.linked_recurring_expense_id ? String(r.linked_recurring_expense_id) : null,
    }));
}

export interface RetroactiveSmartParseResult {
    scanned: number;
    updated: number;
    unchanged: number;
    duplicatesRemoved: number;
    matchedEvents: number;
    sharedEvents: number;
    unmatchedEvents: number;
    subscriptionsEnabled: number;
}

/**
 * Applies a retroactive smart-parse pass inside the caller's transaction:
 * deletes redundant duplicate rows, updates matched appointments with their
 * people & colours, and optionally enables auto-matching on followed calendars.
 */
export async function applyRetroactiveSmartParse(
    client: PoolClient,
    options: {
        userId: string;
        people: PersonMatcher[];
        deduplicate: boolean;
        enableSubscriptions: boolean;
    },
): Promise<{ plan: RetroactiveSmartParsePlan; result: RetroactiveSmartParseResult }> {
    const rows = await loadStoredAppointmentsForParse(options.userId, client);
    const plan = planRetroactiveSmartParse(rows, options.people, { deduplicate: options.deduplicate });

    if (plan.deleteIds.length > 0) {
        await client.query(
            'DELETE FROM appointments WHERE user_id = $1 AND id = ANY($2::uuid[])',
            [options.userId, plan.deleteIds],
        );
    }

    for (const change of plan.updates) {
        await client.query(
            `UPDATE appointments
             SET color = $1, family_member_ids = $2::jsonb, updated_at = CURRENT_TIMESTAMP
             WHERE id = $3 AND user_id = $4`,
            [change.nextColor, JSON.stringify(change.memberIds), change.id, options.userId],
        );
    }

    let subscriptionsEnabled = 0;
    if (options.enableSubscriptions) {
        const subRes = await client.query(
            `UPDATE calendar_subscriptions
             SET match_members = true, updated_at = now()
             WHERE user_id = $1 AND match_members = false
             RETURNING id`,
            [options.userId],
        );
        subscriptionsEnabled = subRes.rowCount ?? 0;
    }

    const surviving = plan.totalScanned - plan.deleteIds.length;
    return {
        plan,
        result: {
            scanned: plan.totalScanned,
            updated: plan.updates.length,
            unchanged: Math.max(0, surviving - plan.updates.length),
            duplicatesRemoved: plan.deleteIds.length,
            matchedEvents: plan.matchedEvents,
            sharedEvents: plan.sharedEvents,
            unmatchedEvents: plan.unmatchedEvents,
            subscriptionsEnabled,
        },
    };
}
