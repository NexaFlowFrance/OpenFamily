import { createHash } from 'node:crypto';
import { query } from '../../db';
import { decryptCredentials } from '../../utils/crypto';
import { safeFetch } from '../../lib/safeFetch';
import { Language, writingLanguage } from '../../lib/languages';
import { dayInZone, familyTimeZone } from '../../lib/timeZone';

// Homebox (sysadminsmedia/homebox, 0.26 and later: items are "entities") keeps
// the house inventory. A sync copies what is due there into the calendar: the
// maintenance still to do and the warranties still running, each as a whole-day
// appointment. The next sync updates them, and removes the ones that were done,
// deleted or moved past. Calls go through safeFetch (SSRF guard, timeout).

const HOMEBOX_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;
/** Warranties are read item by item: a sync looks at this many items at most. */
export const MAX_HOMEBOX_ITEMS = 2000;
const LOOKUPS_AT_ONCE = 4;

/** Marks the appointments a sync owns, in caldav_uid: Nextcloud and .ics imports share the column, never this prefix. A family export keeps the column, so a restore does not duplicate them. */
export const HOMEBOX_UID_PREFIX = 'homebox:';

const MAINTENANCE_TITLE: Record<Language, (item: string, task: string) => string> = {
    fr: (item, task) => `${item} : ${task}`,
    en: (item, task) => `${item}: ${task}`,
    pt: (item, task) => `${item}: ${task}`,
    ru: (item, task) => `${item}: ${task}`,
    es: (item, task) => `${item}: ${task}`,
    ca: (item, task) => `${item}: ${task}`,
    zh: (item, task) => `${item}：${task}`,
    de: (item, task) => `${item}: ${task}`,
    ja: (item, task) => `${item}：${task}`,
    it: (item, task) => `${item}: ${task}`,
};

const WARRANTY_TITLE: Record<Language, (item: string) => string> = {
    fr: (item) => `Fin de garantie : ${item}`,
    en: (item) => `Warranty ends: ${item}`,
    pt: (item) => `Fim da garantia: ${item}`,
    ru: (item) => `Конец гарантии: ${item}`,
    es: (item) => `Fin de la garantía: ${item}`,
    ca: (item) => `Fi de la garantia: ${item}`,
    zh: (item) => `保修到期：${item}`,
    de: (item) => `Garantie endet: ${item}`,
    ja: (item) => `保証終了：${item}`,
    it: (item) => `Fine della garanzia: ${item}`,
};

interface HomeboxMaintenance {
    id: string;
    name: string;
    description?: string;
    scheduledDate?: string;
    completedDate?: string;
    itemID: string;
    itemName: string;
}

interface HomeboxEntitySummary {
    id: string;
    name: string;
    archived?: boolean;
    entityType?: { isLocation?: boolean } | null;
}

interface HomeboxEntity {
    id: string;
    name: string;
    archived?: boolean;
    warrantyExpires?: string;
    lifetimeWarranty?: boolean;
    warrantyDetails?: string;
}

/** One appointment a sync wants in the calendar. */
export interface HomeboxEvent {
    uid: string;
    title: string;
    description: string;
    day: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Homebox writes a date as YYYY-MM-DD and an unset one as "" (older versions: 0001-01-01). */
const dayOf = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const day = value.slice(0, 10);
    return DAY.test(day) && day > '0001-01-01' ? day : null;
};

/** A GET, or with `send` a write of that JSON body. */
const homeboxFetch = async (
    baseUrl: string,
    apiKey: string,
    path: string,
    send?: { method: 'POST'; body: unknown }
): Promise<unknown> => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (send) headers['Content-Type'] = 'application/json';
    const resp = await safeFetch(`${baseUrl}/api/v1${path}`, {
        method: send?.method ?? 'GET',
        body: send ? JSON.stringify(send.body) : undefined,
        headers,
        timeoutMs: HOMEBOX_TIMEOUT_MS,
    });
    if (!resp.ok) throw new Error(`Homebox API error: ${resp.status}`);
    return resp.json();
};

export const itemLink = (baseUrl: string, id: string): string => `${baseUrl}/item/${id}`;

/** Homebox refuses a name over 255 characters and a description over 1000. */
const MAX_NAME = 255;
const MAX_DESCRIPTION = 1000;

/**
 * Adds an item to the inventory, with no location: Homebox does not need one,
 * and the family puts it away there. Answers its id and its page.
 */
export async function createHomeboxItem(
    baseUrl: string,
    apiKey: string,
    item: { name: string; description?: string | null; quantity?: number | null }
): Promise<{ id: string; url: string }> {
    const body: Record<string, unknown> = {
        name: item.name.slice(0, MAX_NAME),
        description: (item.description ?? '').slice(0, MAX_DESCRIPTION),
    };
    // Left out, Homebox counts one.
    if (item.quantity && item.quantity > 0) body.quantity = item.quantity;
    const created = await homeboxFetch(baseUrl, apiKey, '/entities', { method: 'POST', body }) as { id?: unknown };
    if (typeof created?.id !== 'string' || !created.id) throw new Error('Homebox API error: no id');
    return { id: created.id, url: itemLink(baseUrl, created.id) };
}

export async function testHomeboxConnection(baseUrl: string, apiKey: string): Promise<{ success: boolean; message: string }> {
    if (!apiKey) return { success: false, message: 'Cle API manquante' };
    try {
        // /status answers without a key; /users/self tells whether the key works.
        const status = await homeboxFetch(baseUrl, '', '/status') as { build?: { version?: string } };
        const self = await homeboxFetch(baseUrl, apiKey, '/users/self') as { item?: { name?: string } };
        const version = status.build?.version ?? '';
        const who = self.item?.name ? ` (${self.item.name})` : '';
        return { success: true, message: `Connecte a Homebox ${version}${who}`.replace(/\s+/g, ' ').trim() };
    } catch (e) {
        const message = e instanceof Error ? e.message : 'Impossible de joindre le serveur';
        return { success: false, message: /\b401\b/.test(message) ? 'Cle API refusee' : message };
    }
}

/** One item found by a search, as the browser gets it: no key, a link into Homebox. */
export interface HomeboxSearchResult {
    id: string;
    name: string;
    description: string;
    quantity: number | null;
    location: string | null;
    tags: string[];
    url: string;
}

/** How many items a search answers at most. */
export const HOMEBOX_SEARCH_SIZE = 20;

interface HomeboxSearchEntity extends HomeboxEntitySummary {
    description?: string;
    quantity?: number;
    /** What holds it: a location, or the item it is kept in. A list answers this, not `location`. */
    parent?: { name?: string } | null;
    tags?: Array<{ name?: string }> | null;
}

/** Items of the inventory that match `q` (Homebox does the matching), without archived ones and locations. */
export async function searchHomeboxItems(baseUrl: string, apiKey: string, q: string): Promise<HomeboxSearchResult[]> {
    const result = await homeboxFetch(baseUrl, apiKey, `/entities?q=${encodeURIComponent(q)}&pageSize=${HOMEBOX_SEARCH_SIZE}`) as {
        items?: HomeboxSearchEntity[];
    };
    const items = Array.isArray(result.items) ? result.items : [];
    return items
        .filter((entity) => !entity.archived && !entity.entityType?.isLocation)
        .map((entity) => ({
            id: entity.id,
            name: entity.name,
            description: entity.description?.trim() ?? '',
            quantity: typeof entity.quantity === 'number' ? entity.quantity : null,
            location: entity.parent?.name || null,
            tags: Array.isArray(entity.tags) ? entity.tags.map((tag) => tag.name).filter((name): name is string => Boolean(name)) : [],
            url: itemLink(baseUrl, entity.id),
        }));
}

/** Every item of the inventory (not the locations), page after page, up to MAX_HOMEBOX_ITEMS. */
const listItems = async (baseUrl: string, apiKey: string): Promise<HomeboxEntitySummary[]> => {
    const items: HomeboxEntitySummary[] = [];
    for (let page = 1; items.length < MAX_HOMEBOX_ITEMS; page += 1) {
        const result = await homeboxFetch(baseUrl, apiKey, `/entities?page=${page}&pageSize=${PAGE_SIZE}`) as {
            items?: HomeboxEntitySummary[]; total?: number;
        };
        const batch = Array.isArray(result.items) ? result.items : [];
        items.push(...batch.filter((entity) => !entity.archived && !entity.entityType?.isLocation));
        if (batch.length < PAGE_SIZE || page * PAGE_SIZE >= (result.total ?? 0)) break;
    }
    return items.slice(0, MAX_HOMEBOX_ITEMS);
};

/** Runs `work` on every value, a few at a time. */
const inBatches = async <T, R>(values: T[], work: (value: T) => Promise<R>): Promise<R[]> => {
    const results: R[] = [];
    for (let i = 0; i < values.length; i += LOOKUPS_AT_ONCE) {
        results.push(...await Promise.all(values.slice(i, i + LOOKUPS_AT_ONCE).map(work)));
    }
    return results;
};

/** What is due in Homebox from `today` on, as appointments. */
export async function fetchHomeboxEvents(baseUrl: string, apiKey: string, language: Language, today: string): Promise<HomeboxEvent[]> {
    const events: HomeboxEvent[] = [];

    // Homebox answers 500 when the status is left out.
    const maintenance = await homeboxFetch(baseUrl, apiKey, '/maintenance?status=scheduled') as HomeboxMaintenance[];
    for (const entry of Array.isArray(maintenance) ? maintenance : []) {
        const day = dayOf(entry.scheduledDate);
        if (!day || dayOf(entry.completedDate)) continue;
        events.push({
            uid: `${HOMEBOX_UID_PREFIX}maintenance:${entry.id}`,
            title: MAINTENANCE_TITLE[language](entry.itemName, entry.name),
            description: [entry.description?.trim(), itemLink(baseUrl, entry.itemID)].filter(Boolean).join('\n\n'),
            day,
        });
    }

    // The list of items does not carry the warranty: each item is read.
    const items = await listItems(baseUrl, apiKey);
    const details = await inBatches(items, (item) => homeboxFetch(baseUrl, apiKey, `/entities/${item.id}`) as Promise<HomeboxEntity>);
    for (const item of details) {
        const day = dayOf(item.warrantyExpires);
        if (!day || item.lifetimeWarranty || day < today) continue;
        events.push({
            uid: `${HOMEBOX_UID_PREFIX}warranty:${item.id}`,
            title: WARRANTY_TITLE[language](item.name),
            description: [item.warrantyDetails?.trim(), itemLink(baseUrl, item.id)].filter(Boolean).join('\n\n'),
            day,
        });
    }
    return events;
}

const fingerprint = (event: HomeboxEvent): string =>
    createHash('sha256').update(JSON.stringify([event.title, event.description, event.day])).digest('hex');

/** Brings the family's Homebox appointments in line with `events`: adds, updates, removes. */
export async function storeHomeboxEvents(userId: string, events: HomeboxEvent[]): Promise<{ created: number; updated: number; removed: number }> {
    const existing = await query(
        `SELECT id, caldav_uid, external_hash FROM appointments
         WHERE user_id = $1 AND subscription_id IS NULL AND caldav_uid LIKE $2`,
        [userId, `${HOMEBOX_UID_PREFIX}%`]
    );
    const byUid = new Map<string, { id: string; hash: string | null }>(
        existing.rows.map((row: { id: string; caldav_uid: string; external_hash: string | null }) => [row.caldav_uid, { id: row.id, hash: row.external_hash }])
    );

    const result = { created: 0, updated: 0, removed: 0 };
    const seen = new Set<string>();
    for (const event of events) {
        if (seen.has(event.uid)) continue;
        seen.add(event.uid);
        const hash = fingerprint(event);
        const found = byUid.get(event.uid);
        if (found?.hash === hash) continue;
        const fields = [event.title, event.description, `${event.day}T00:00:00`, `${event.day}T23:59:00`, hash];
        if (found) {
            await query(
                `UPDATE appointments SET title = $1, description = $2, start_time = $3, end_time = $4,
                        external_hash = $5, updated_at = CURRENT_TIMESTAMP
                 WHERE id = $6`,
                [...fields, found.id]
            );
            result.updated += 1;
        } else {
            await query(
                `INSERT INTO appointments (title, description, start_time, end_time, external_hash, is_all_day, user_id, caldav_uid)
                 VALUES ($1, $2, $3, $4, $5, true, $6, $7)`,
                [...fields, userId, event.uid]
            );
            result.created += 1;
        }
    }

    const removed = await query(
        `DELETE FROM appointments
         WHERE user_id = $1 AND subscription_id IS NULL AND caldav_uid LIKE $2 AND NOT (caldav_uid = ANY($3::text[]))`,
        [userId, `${HOMEBOX_UID_PREFIX}%`, [...seen]]
    );
    result.removed = removed.rowCount ?? 0;
    return result;
}

/** Disconnecting Homebox takes its appointments out of the calendar. */
export async function removeHomeboxEvents(userId: string): Promise<number> {
    const removed = await query(
        'DELETE FROM appointments WHERE user_id = $1 AND subscription_id IS NULL AND caldav_uid LIKE $2',
        [userId, `${HOMEBOX_UID_PREFIX}%`]
    );
    return removed.rowCount ?? 0;
}

export async function syncHomebox(
    _integrationId: string,
    userId: string,
    baseUrl: string,
    encryptedCredentials: string
): Promise<{ imported: number; errors: number }> {
    const creds = decryptCredentials(encryptedCredentials);
    const apiKey = creds.apiKey;
    if (!apiKey) throw new Error('Cle API manquante');

    const family = await query("SELECT COALESCE(language, 'fr') AS language FROM users WHERE id = $1", [userId]);
    const language = writingLanguage(family.rows[0]?.language);
    // Everything is read before anything is written: a failed read changes nothing.
    const today = dayInZone(new Date(), await familyTimeZone(userId));
    const events = await fetchHomeboxEvents(baseUrl, apiKey, language, today);
    const stored = await storeHomeboxEvents(userId, events);
    return { imported: stored.created + stored.updated, errors: 0 };
}
