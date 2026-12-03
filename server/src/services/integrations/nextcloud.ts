import { query } from '../../db';
import { decryptCredentials } from '../../utils/crypto';
import { safeFetch } from '../../lib/safeFetch';

// Outbound Nextcloud/CalDAV calls go through safeFetch: redirects are re-validated
// on every hop (no SSRF bypass via a 302 to an internal/metadata address) and each
// request is bounded by a hard timeout.
const NEXTCLOUD_TIMEOUT_MS = 15_000;

interface CalDAVEvent {
    uid: string;
    title: string;
    startTime: string;
    endTime: string | null;
    description: string | null;
    location: string | null;
    color: string | null;
}

// ICS line folding: long property values are split across lines with CRLF + SPACE.
// Must unfold before parsing any property.
function unfoldICS(data: string): string {
    return data.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
}

// CalDAV embeds ICS inside XML, so standard XML entities get escaped.
function unescapeXML(s: string): string {
    return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

function parseICSDate(raw: string): string {
    // Handle TZID=...:YYYYMMDDTHHMMSS or plain YYYYMMDDTHHMMSSZ
    const clean = raw.includes(':') ? raw.split(':').slice(1).join(':') : raw;
    if (clean.includes('T')) {
        const y = clean.slice(0, 4), mo = clean.slice(4, 6), d = clean.slice(6, 8);
        const h = clean.slice(9, 11), mi = clean.slice(11, 13), s = clean.slice(13, 15);
        return `${y}-${mo}-${d}T${h}:${mi}:${s}${clean.endsWith('Z') ? 'Z' : ''}`;
    }
    return `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}T00:00:00`;
}

function parseICS(rawData: string): CalDAVEvent[] {
    const data = unfoldICS(unescapeXML(rawData));
    const events: CalDAVEvent[] = [];
    const blocks = data.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) || [];

    for (const block of blocks) {
        const get = (key: string): string | null => {
            const m = block.match(new RegExp(`^${key}[^:\\r\\n]*:([^\\r\\n]+)`, 'm'));
            return m ? m[1].trim().replace(/\\n/g, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';') : null;
        };

        const uid = get('UID');
        const summary = get('SUMMARY');
        const dtstart = get('DTSTART');
        if (!uid || !summary || !dtstart) continue;

        events.push({
            uid,
            title: summary,
            startTime: parseICSDate(dtstart),
            endTime: (() => { const v = get('DTEND'); return v ? parseICSDate(v) : null; })(),
            description: get('DESCRIPTION'),
            location: get('LOCATION'),
            color: get('COLOR') || get('X-APPLE-CALENDAR-COLOR'),
        });
    }
    return events;
}

/** A calendar of the Nextcloud account, as its server describes it. */
export interface NextcloudCalendar {
    /** Its path on the server, "/remote.php/dav/calendars/<user>/<name>/". */
    href: string;
    name: string;
    color: string | null;
}

/** What the family chose for one calendar (#118): whether to import it, and for whom. */
export interface NextcloudCalendarSetting {
    href: string;
    enabled: boolean;
    member_ids: string[];
}

export const NEXTCLOUD_MAX_CALENDARS = 100;
// The folder Nextcloud is installed in, if any, comes first: "/nextcloud/remote.php/...".
const CALENDAR_HREF = /^(?:\/[^/?#]+)*\/remote\.php\/dav\/calendars\/[^?#]+\/$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "#0082c9ff" or "#0082C9" as "#0082c9"; anything else as null. */
const calendarColor = (raw: string | undefined): string | null => {
    const match = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec((raw ?? '').trim());
    return match ? `#${match[1].toLowerCase()}` : null;
};

/** The settings kept in the integration's config, by calendar. */
export const nextcloudCalendarSettings = (config: unknown): Map<string, NextcloudCalendarSetting> => {
    const raw = (config && typeof config === 'object' ? (config as Record<string, unknown>).calendars : null);
    const settings = new Map<string, NextcloudCalendarSetting>();
    for (const entry of Array.isArray(raw) ? raw : []) {
        if (!entry || typeof entry !== 'object') continue;
        const { href, enabled, member_ids: memberIds } = entry as Record<string, unknown>;
        if (typeof href !== 'string' || !CALENDAR_HREF.test(href) || href.includes('..')) continue;
        settings.set(href, {
            href,
            enabled: enabled !== false,
            member_ids: Array.isArray(memberIds) ? memberIds.filter((id): id is string => typeof id === 'string' && UUID.test(id)) : [],
        });
    }
    return settings;
};

/**
 * What a request sets, checked. Null when it cannot be kept: not a list, too
 * long, a path that is not a calendar's, a member id that is not one.
 * Whether the members belong to the family is checked by the route.
 */
export const parseNextcloudCalendarSettings = (value: unknown): NextcloudCalendarSetting[] | null => {
    if (!Array.isArray(value) || value.length > NEXTCLOUD_MAX_CALENDARS) return null;
    const settings: NextcloudCalendarSetting[] = [];
    for (const entry of value) {
        if (!entry || typeof entry !== 'object') return null;
        const { href, enabled, member_ids: memberIds } = entry as Record<string, unknown>;
        if (typeof href !== 'string' || !CALENDAR_HREF.test(href) || href.includes('..')) return null;
        if (typeof enabled !== 'boolean') return null;
        const ids = memberIds === undefined ? [] : memberIds;
        if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && UUID.test(id))) return null;
        settings.push({ href, enabled, member_ids: [...new Set(ids as string[])] });
    }
    return settings;
};

export async function discoverCalendars(baseUrl: string, username: string, authHeader: string): Promise<NextcloudCalendar[]> {
    const root = `${baseUrl}/remote.php/dav/calendars/${encodeURIComponent(username)}/`;
    try {
        const resp = await safeFetch(root, {
            method: 'PROPFIND',
            headers: { 'Authorization': authHeader, 'Depth': '1', 'Content-Type': 'application/xml' },
            body: '<?xml version="1.0"?><D:propfind xmlns:D="DAV:" xmlns:A="http://apple.com/ns/ical/">'
                + '<D:prop><D:resourcetype/><D:displayname/><A:calendar-color/></D:prop></D:propfind>',
            timeoutMs: NEXTCLOUD_TIMEOUT_MS,
        });
        if (!resp.ok) return [];
        const xml = await resp.text();
        const calendars: NextcloudCalendar[] = [];
        const blocks = xml.match(/<(?:[\w-]+:)?response\b[\s\S]*?<\/(?:[\w-]+:)?response>/g) || [];
        for (const block of blocks) {
            // A calendar collection says so in its resourcetype; the account's
            // own collection, its inbox and outbox do not.
            const type = /<(?:[\w-]+:)?resourcetype\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?resourcetype>/.exec(block)?.[1] ?? '';
            if (!/<(?:[\w-]+:)?calendar\s*\/>/.test(type)) continue;
            const href = /<(?:[\w-]+:)?href>([^<]+)<\/(?:[\w-]+:)?href>/.exec(block)?.[1]?.trim();
            if (!href) continue;
            const path = href.startsWith('http') ? new URL(href).pathname : href;
            const name = /<(?:[\w-]+:)?displayname\b[^>]*>([^<]*)<\//.exec(block)?.[1]?.trim();
            calendars.push({
                href: path,
                name: unescapeXML(name || decodeURIComponent(path.split('/').filter(Boolean).pop() ?? '')).slice(0, 200),
                color: calendarColor(/<(?:[\w-]+:)?calendar-color\b[^>]*>([^<]*)<\//.exec(block)?.[1]),
            });
        }
        return calendars;
    } catch {
        return [];
    }
}

/** The calendars of a connected account. */
export async function listNextcloudCalendars(baseUrl: string, encryptedCredentials: string): Promise<NextcloudCalendar[]> {
    const { username, password } = decryptCredentials(encryptedCredentials);
    if (!username || !password) throw new Error('Identifiants manquants');
    const authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    return discoverCalendars(baseUrl, username, authHeader);
}

export async function testNextcloudConnection(baseUrl: string, username: string, password: string): Promise<{ success: boolean; message: string }> {
    try {
        const statusResp = await safeFetch(`${baseUrl}/status.php`, { timeoutMs: NEXTCLOUD_TIMEOUT_MS });
        if (!statusResp.ok) return { success: false, message: `Serveur inaccessible (HTTP ${statusResp.status})` };
        const status = await statusResp.json() as { versionstring?: string; version?: string };

        const authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
        const davResp = await safeFetch(`${baseUrl}/remote.php/dav/calendars/${encodeURIComponent(username)}/`, {
            method: 'PROPFIND',
            headers: { 'Authorization': authHeader, 'Depth': '0', 'Content-Type': 'application/xml' },
            timeoutMs: NEXTCLOUD_TIMEOUT_MS,
        });

        if (davResp.status === 401) return { success: false, message: 'Identifiants incorrects. Si la double authentification est activée, utilisez un App Password.' };
        if (davResp.status === 404) return { success: false, message: `Utilisateur "${username}" introuvable sur ce serveur.` };
        if (!davResp.ok) return { success: false, message: `Erreur DAV ${davResp.status}` };

        const hrefs = await discoverCalendars(baseUrl, username, authHeader);
        const vstr = status.versionstring || status.version || '';
        return {
            success: true,
            message: `Connecté a Nextcloud ${vstr} : ${hrefs.length} calendrier${hrefs.length > 1 ? 's' : ''} trouvé${hrefs.length > 1 ? 's' : ''}`.trim(),
        };
    } catch (e) {
        return { success: false, message: e instanceof Error ? e.message : 'Impossible de joindre le serveur' };
    }
}

export async function syncNextcloud(
    _integrationId: string,
    userId: string,
    baseUrl: string,
    encryptedCredentials: string,
    config: Record<string, unknown>
): Promise<{ imported: number; errors: number }> {
    const creds = decryptCredentials(encryptedCredentials);
    const { username, password } = creds;
    if (!username || !password) throw new Error('Identifiants manquants');

    const authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    const discovered = await discoverCalendars(baseUrl, username, authHeader);
    const calendars: NextcloudCalendar[] = discovered.length > 0
        ? discovered
        : [{
            href: `${new URL(baseUrl).pathname.replace(/\/+$/, '')}/remote.php/dav/calendars/${encodeURIComponent(username)}/${(config.calendar_name as string) || 'personal'}/`,
            name: '',
            color: null,
        }];

    // What the family chose (#118): a calendar it turned off is not read, and
    // the events of a calendar go to the people it was given to. A calendar
    // nobody chose anything for is read, as before.
    const settings = nextcloudCalendarSettings(config);
    const familyMembers = new Set((await query('SELECT id FROM family_members WHERE user_id = $1', [userId])).rows.map((row: { id: string }) => row.id));

    const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const now = new Date();
    const startStr = fmt(now);
    const endStr = fmt(new Date(now.getFullYear() + 1, now.getMonth(), now.getDate()));

    const reportBody = `<?xml version="1.0" encoding="utf-8"?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
        <C:time-range start="${startStr}" end="${endStr}"/>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`;

    let imported = 0;
    let errors = 0;

    for (const calendar of calendars) {
        const setting = settings.get(calendar.href);
        if (setting && !setting.enabled) continue;
        const memberIds = (setting?.member_ids ?? []).filter((id) => familyMembers.has(id));
        const href = calendar.href;
        // A path from the root of the site, the folder Nextcloud is installed
        // in included: read on the same site.
        const calUrl = new URL(href, baseUrl).toString();
        try {
            const resp = await safeFetch(calUrl, {
                method: 'REPORT',
                headers: { 'Authorization': authHeader, 'Depth': '1', 'Content-Type': 'application/xml' },
                body: reportBody,
                timeoutMs: NEXTCLOUD_TIMEOUT_MS,
            });
            if (!resp.ok && resp.status !== 207) continue;

            const xml = await resp.text();
            const icsBlocks = xml.match(/BEGIN:VCALENDAR[\s\S]*?END:VCALENDAR/g) || [];

            for (const ics of icsBlocks) {
                for (const ev of parseICS(ics)) {
                    try {
                        // Primary deduplication by caldav_uid (reliable across renames)
                        const existing = await query(
                            'SELECT id FROM appointments WHERE user_id = $1 AND caldav_uid = $2',
                            [userId, ev.uid]
                        );
                        if (existing.rows.length > 0) {
                            // Imported before the calendar was given to someone: it
                            // gets them now. One whose people were set by hand keeps them.
                            if (memberIds.length > 0) {
                                await query(
                                    `UPDATE appointments SET family_member_ids = $1::jsonb
                                     WHERE id = $2 AND (family_member_ids IS NULL OR family_member_ids = '[]'::jsonb)`,
                                    [JSON.stringify(memberIds), existing.rows[0].id]
                                );
                            }
                            continue;
                        }

                        await query(
                            `INSERT INTO appointments (user_id, title, description, start_time, end_time, location, color, caldav_uid, family_member_ids)
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
                            [userId, ev.title, ev.description, ev.startTime, ev.endTime, ev.location,
                                ev.color || calendar.color || '#3B82F6', ev.uid, JSON.stringify(memberIds)]
                        );
                        imported++;
                    } catch {
                        errors++;
                    }
                }
            }
        } catch {
            errors++;
        }
    }

    return { imported, errors };
}
