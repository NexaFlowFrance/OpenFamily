import crypto from 'node:crypto';
import { query } from '../../db';
import { decryptCredentials } from '../../utils/crypto';
import { safeFetch } from '../../lib/safeFetch';
import { addDays, dayInZone, familyTimeZone, instantInZone } from '../../lib/timeZone';
import {
    expandRecurringAppointments, formatNaiveDateTime, normalizeRecurrenceFrequency, normalizeRecurrenceInterval,
    normalizeRecurrenceWeekdays, parseNaiveDateTime, weeklySeriesStarts,
} from '../../lib/appointmentRecurrence';

// The family's own appointments, sent to a Google calendar it chose (#184).
// OpenFamily calls Google, never the other way round, so this works on a
// server that cannot be reached from the Internet. It signs in as a Google
// service account: the family creates one, shares its calendar with the
// account's address ("Make changes to events") and pastes the account's JSON
// key here. No redirect, no address of OpenFamily to give Google.
//
// Only what was written in OpenFamily is sent: not the events of a followed
// calendar, of Nextcloud, of Homebox or of an imported file, which have a
// home of their own. A series goes as one recurring event; a date removed
// from it is left out (EXDATE), a date changed on its own is left out and
// sent as an event of its own. Each event's id is made from the
// appointment's, so a lost record never makes a second copy.

/** The address the integration is shown with; the calls go to `endpoints`. */
export const GOOGLE_API_BASE = 'https://www.googleapis.com';
const SCOPE = 'https://www.googleapis.com/auth/calendar';
const TIMEOUT_MS = 15_000;
/** Past appointments are sent back to this many days ago. */
const PAST_DAYS = 30;
/** At most this many appointments are read for one push. */
const MAX_APPOINTMENTS = 5000;

const endpoints = {
    token: 'https://oauth2.googleapis.com/token',
    api: GOOGLE_API_BASE,
    retryMs: 1000,
};

/** Tests: a stand-in for Google, and how long to wait before trying again. */
export const setGoogleEndpointsForTests = (token: string, api: string, retryMs = 10): void => {
    endpoints.token = token;
    endpoints.api = api;
    endpoints.retryMs = retryMs;
    tokens.clear();
};

export class GoogleCalendarError extends Error {
    constructor(message: string, readonly status = 0) {
        super(message);
    }
}

// ─── The key and the calendar ────────────────────────────────────────────────

export interface ServiceAccountKey {
    client_email: string;
    private_key: string;
}

const MAX_KEY_LENGTH = 20_000;

/** The JSON key file of a service account, as pasted. Null when it is not one. */
export const parseServiceAccountKey = (raw: unknown): ServiceAccountKey | null => {
    if (typeof raw !== 'string' || raw.length > MAX_KEY_LENGTH) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw.trim());
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const { client_email: email, private_key: key } = parsed as Record<string, unknown>;
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email)) return null;
    if (typeof key !== 'string' || !key.includes('PRIVATE KEY')) return null;
    try {
        crypto.createPrivateKey(key);
    } catch {
        return null;
    }
    return { client_email: email, private_key: key };
};

/** A calendar id as Google shows it ("...@group.calendar.google.com", or an address). */
export const parseCalendarId = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const id = raw.trim();
    return id.length > 0 && id.length <= 255 && !/[\s/]/.test(id) ? id : null;
};

const keyOf = (encryptedCredentials: string): ServiceAccountKey => {
    const { client_email: email, private_key: key } = decryptCredentials(encryptedCredentials);
    if (!email || !key) throw new GoogleCalendarError('Clé du compte de service manquante');
    return { client_email: email, private_key: key };
};

export const calendarIdOf = (config: unknown): string | null =>
    parseCalendarId(config && typeof config === 'object' ? (config as Record<string, unknown>).calendar_id : null);

// ─── Calls to Google ─────────────────────────────────────────────────────────

// An access token lasts an hour: kept until a minute before it ends.
const tokens = new Map<string, { token: string; until: number }>();

/** A call that could not reach Google (no network, no answer in time) says so plainly. */
const reach = async (url: string, init: Parameters<typeof safeFetch>[1]): Promise<Response> => {
    try {
        return await safeFetch(url, { ...init, timeoutMs: TIMEOUT_MS });
    } catch {
        throw new GoogleCalendarError('Impossible de joindre Google : vérifiez que le serveur a accès à Internet, puis réessayez');
    }
};

const accessToken = async (key: ServiceAccountKey): Promise<string> => {
    const cacheKey = `${key.client_email}:${crypto.createHash('sha256').update(key.private_key).digest('hex')}`;
    const hit = tokens.get(cacheKey);
    if (hit && hit.until > Date.now()) return hit.token;

    const now = Math.floor(Date.now() / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({
        iss: key.client_email, scope: SCOPE, aud: endpoints.token, iat: now, exp: now + 3600,
    })}`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), key.private_key).toString('base64url');

    const response = await reach(endpoints.token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: `${unsigned}.${signature}`,
        }).toString(),
    });
    const data = await response.json().catch(() => ({})) as { access_token?: string; expires_in?: number };
    if (!response.ok || !data.access_token) {
        throw new GoogleCalendarError('Google refuse la clé du compte de service : vérifiez-la, ou créez-en une nouvelle', response.status);
    }
    tokens.set(cacheKey, { token: data.access_token, until: Date.now() + Math.max(60, (data.expires_in ?? 3600) - 60) * 1000 });
    return data.access_token;
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Google says to slow down with a 429, or a 403 whose reason is a rate limit. */
const isRateLimited = async (response: Response): Promise<boolean> => {
    if (response.status === 429) return true;
    if (response.status !== 403) return false;
    const body = await response.clone().json().catch(() => null) as { error?: { errors?: Array<{ reason?: string }> } } | null;
    return (body?.error?.errors ?? []).some((error) => /rateLimit/i.test(error.reason ?? ''));
};

/** One call to the Calendar API, tried again a little later when Google is busy. */
const call = async (token: string, method: string, path: string, body?: unknown): Promise<Response> => {
    for (let attempt = 0; ; attempt++) {
        const response = await reach(`${endpoints.api}/calendar/v3${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${token}`,
                ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const busy = response.status >= 500 || await isRateLimited(response);
        if (!busy || attempt >= 3) return response;
        await wait(endpoints.retryMs * 2 ** attempt);
    }
};

const calendarPath = (calendarId: string) => `/calendars/${encodeURIComponent(calendarId)}`;

/** The error to show when the calendar itself cannot be used. */
const calendarRefusal = (status: number, email: string): GoogleCalendarError => {
    if (status === 404) {
        return new GoogleCalendarError(`Agenda introuvable : vérifiez son identifiant, et qu'il est partagé avec ${email}`, 404);
    }
    if (status === 403) {
        return new GoogleCalendarError(`L'agenda est partagé avec ${email} sans le droit « Apporter des modifications aux événements »`, 403);
    }
    return new GoogleCalendarError(`Google Agenda a répondu ${status}`, status);
};

/** The calendar, as the service account sees it: its name, and whether it may write to it. */
const readCalendar = async (token: string, calendarId: string, email: string): Promise<{ name: string; canWrite: boolean | null }> => {
    const response = await call(token, 'GET', calendarPath(calendarId));
    if (response.status === 401) throw new GoogleCalendarError('Google refuse la clé du compte de service', 401);
    if (!response.ok) throw calendarRefusal(response.status, email);
    const calendar = await response.json() as { summary?: string };
    // The account's own list says what it may do. A calendar shared with it
    // is not in that list until it is added, which changes nothing else.
    let role: string | undefined;
    let entry = await call(token, 'GET', `/users/me/calendarList/${encodeURIComponent(calendarId)}`);
    if (entry.status === 404) entry = await call(token, 'POST', '/users/me/calendarList', { id: calendarId });
    if (entry.ok) role = (await entry.json() as { accessRole?: string }).accessRole;
    return {
        name: calendar.summary || calendarId,
        canWrite: role === undefined ? null : role === 'owner' || role === 'writer',
    };
};

export async function testGoogleCalendarConnection(rawKey: unknown, rawCalendarId: unknown): Promise<{ success: boolean; message: string }> {
    const key = parseServiceAccountKey(rawKey);
    if (!key) return { success: false, message: "Ce n'est pas la clé JSON d'un compte de service Google" };
    const calendarId = parseCalendarId(rawCalendarId);
    if (!calendarId) return { success: false, message: "Identifiant d'agenda invalide" };
    try {
        const token = await accessToken(key);
        const calendar = await readCalendar(token, calendarId, key.client_email);
        if (calendar.canWrite === false) return { success: false, message: calendarRefusal(403, key.client_email).message };
        return { success: true, message: `Connecté à l'agenda « ${calendar.name} »` };
    } catch (error) {
        return { success: false, message: error instanceof Error ? error.message : 'Impossible de joindre Google' };
    }
}

// ─── From an appointment to a Google event ──────────────────────────────────

interface AppointmentRow {
    id: string;
    title: string;
    description: string | null;
    location: string | null;
    start_time: string;
    end_time: string | null;
    is_all_day: boolean;
    recurrence_frequency: string;
    recurrence_interval: number;
    recurrence_until: string | null;
    recurrence_weekdays: number[] | null;
    reminder_minutes: number[] | null;
}

interface ExceptionRow {
    appointment_id: string;
    occurrence_date: string;
    exception_type: string;
    override_data: Record<string, unknown> | null;
}

type GoogleEvent = Record<string, unknown>;

/** Google event ids are base32hex (0-9, a-v): an appointment's uuid, and the date of a changed occurrence. */
export const googleEventId = (appointmentId: string, occurrenceDate?: string): string =>
    `of${appointmentId.replace(/-/g, '').toLowerCase()}${occurrenceDate ? occurrenceDate.replace(/-/g, '') : ''}`;

const HOUR_MS = 60 * 60 * 1000;
const BYDAY = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
/** Google keeps five reminders per event, up to four weeks before. */
const MAX_REMINDERS = 5;
const MAX_REMINDER_MINUTES = 40320;

/** 20260610T090000, a wall-clock time as iCalendar writes it. */
const icsLocal = (naive: string): string => naive.replace(/[-:]/g, '').slice(0, 15);
/** 20260610T070000Z, an instant in UTC. */
const icsUtc = (instant: Date): string => `${instant.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;

const timesOf = (start: string, end: string | null, allDay: boolean, zone: string): GoogleEvent | null => {
    if (allDay) {
        // Whole days carry no time; Google's end day is the day after.
        const first = start.slice(0, 10);
        const last = end && end.slice(0, 10) > first ? end.slice(0, 10) : first;
        return { start: { date: first }, end: { date: addDays(last, 1) } };
    }
    const startAt = parseNaiveDateTime(start);
    if (!startAt) return null;
    const endAt = end ? parseNaiveDateTime(end) : null;
    // Without an end, or with one before the start: an hour, as in the iCal feed.
    const until = endAt && endAt > startAt ? endAt : new Date(startAt.getTime() + HOUR_MS);
    return {
        start: { dateTime: formatNaiveDateTime(startAt), timeZone: zone },
        end: { dateTime: formatNaiveDateTime(until), timeZone: zone },
    };
};

const remindersOf = (minutes: unknown, allDay: boolean): GoogleEvent => {
    const chosen = Array.isArray(minutes)
        ? [...new Set(minutes.map(Number).filter((value) => Number.isInteger(value) && value >= 0 && value <= MAX_REMINDER_MINUTES))]
            .sort((a, b) => a - b)
            .slice(0, MAX_REMINDERS)
        : [];
    // OpenFamily has no reminders on a whole day; nothing chosen means the calendar's own.
    if (allDay || chosen.length === 0) return { useDefault: true };
    return { useDefault: false, overrides: chosen.map((value) => ({ method: 'popup', minutes: value })) };
};

const eventOf = (row: AppointmentRow, zone: string): GoogleEvent | null => {
    const times = timesOf(String(row.start_time), row.end_time ? String(row.end_time) : null, Boolean(row.is_all_day), zone);
    if (!times) return null;
    return {
        summary: row.title || '',
        description: row.description || '',
        location: row.location || '',
        ...times,
        reminders: remindersOf(row.reminder_minutes, Boolean(row.is_all_day)),
        status: 'confirmed',
        extendedProperties: { private: { openfamily: row.id } },
    };
};

/** A series as one recurring event, without its removed and changed dates. */
const seriesOf = (row: AppointmentRow, exceptionDates: string[], zone: string): GoogleEvent | null => {
    const frequency = normalizeRecurrenceFrequency(row.recurrence_frequency);
    const interval = normalizeRecurrenceInterval(row.recurrence_interval);
    const weekdays = frequency === 'weekly' ? normalizeRecurrenceWeekdays(row.recurrence_weekdays) : null;
    const base = parseNaiveDateTime(String(row.start_time));
    if (frequency === 'none' || !base) return null;
    const baseEnd = row.end_time ? parseNaiveDateTime(String(row.end_time)) : null;

    // On chosen weekdays the first occurrence may come after the day the
    // series was set to start on: Google's first event must be a real one.
    const first = weekdays
        ? weeklySeriesStarts(base, interval, weekdays).reduce((a, b) => (a < b ? a : b))
        : base;
    const startNaive = formatNaiveDateTime(first);
    const endNaive = baseEnd ? formatNaiveDateTime(new Date(first.getTime() + Math.max(0, baseEnd.getTime() - base.getTime()))) : null;
    const until = row.recurrence_until ? String(row.recurrence_until).slice(0, 10) : null;
    if (until && until < startNaive.slice(0, 10)) return null;

    const rule = [`FREQ=${frequency.toUpperCase()}`];
    if (interval > 1) rule.push(`INTERVAL=${interval}`);
    // Weeks start on Monday, counted from the first one, as OpenFamily counts them.
    if (weekdays) rule.push(`BYDAY=${weekdays.map((day) => BYDAY[day - 1]).join(',')}`, 'WKST=MO');
    if (until) rule.push(`UNTIL=${row.is_all_day ? until.replace(/-/g, '') : icsUtc(instantInZone(`${until}T23:59:59`, zone))}`);
    const recurrence = [`RRULE:${rule.join(';')}`];

    const dates = [...new Set(exceptionDates)].sort();
    if (dates.length > 0) {
        recurrence.push(row.is_all_day
            ? `EXDATE;VALUE=DATE:${dates.map((date) => date.replace(/-/g, '')).join(',')}`
            : `EXDATE;TZID=${zone}:${dates.map((date) => icsLocal(`${date}T${startNaive.slice(11)}`)).join(',')}`);
    }

    const event = eventOf({ ...row, start_time: startNaive, end_time: endNaive }, zone);
    return event ? { ...event, recurrence } : null;
};

/** Every event the calendar should hold, by Google id, with the appointment each comes from. */
const wantedEvents = async (familyId: string, zone: string, since: string): Promise<{
    events: Map<string, { appointmentId: string; body: GoogleEvent }>;
    appointmentIds: Set<string>;
}> => {
    const found = await query(
        `SELECT id, title, description, location, start_time, end_time, is_all_day,
                recurrence_frequency, recurrence_interval, recurrence_until, recurrence_weekdays, reminder_minutes
         FROM appointments
         WHERE user_id = $1
           AND subscription_id IS NULL AND external_uid IS NULL AND caldav_uid IS NULL
           AND CASE WHEN recurrence_frequency = 'none'
                    THEN COALESCE(end_time, start_time) >= $2::timestamp
                    ELSE recurrence_until IS NULL OR recurrence_until >= $2::date END
         ORDER BY start_time
         LIMIT ${MAX_APPOINTMENTS}`,
        [familyId, since],
    );
    const rows = found.rows as AppointmentRow[];
    const recurring = rows.filter((row) => row.recurrence_frequency !== 'none').map((row) => row.id);
    const exceptions = new Map<string, Map<string, ExceptionRow>>();
    if (recurring.length > 0) {
        const result = await query(
            `SELECT appointment_id, to_char(occurrence_date, 'YYYY-MM-DD') AS occurrence_date, exception_type, override_data
             FROM appointment_recurrence_exceptions WHERE appointment_id = ANY($1::uuid[])`,
            [recurring],
        );
        for (const exception of result.rows as ExceptionRow[]) {
            const byDate = exceptions.get(exception.appointment_id) ?? new Map<string, ExceptionRow>();
            byDate.set(exception.occurrence_date, exception);
            exceptions.set(exception.appointment_id, byDate);
        }
    }

    const events = new Map<string, { appointmentId: string; body: GoogleEvent }>();
    for (const row of rows) {
        if (row.recurrence_frequency === 'none') {
            const body = eventOf(row, zone);
            if (body) events.set(googleEventId(row.id), { appointmentId: row.id, body });
            continue;
        }
        const byDate = exceptions.get(row.id) ?? new Map<string, ExceptionRow>();
        const series = seriesOf(row, [...byDate.keys()], zone);
        if (!series) continue;
        events.set(googleEventId(row.id), { appointmentId: row.id, body: series });
        // A date changed on its own: the occurrence as the calendar shows it.
        // An old one too, since the series leaves its date out.
        for (const [date, exception] of byDate) {
            if (exception.exception_type !== 'override') continue;
            const occurrence = expandRecurringAppointments([row], `${date}T00:00:00`, `${date}T23:59:59`, new Map([[row.id, byDate]]))
                .find((item) => item.occurrence_date === date);
            const body = occurrence ? eventOf(occurrence as AppointmentRow, zone) : null;
            if (body) events.set(googleEventId(row.id, date), { appointmentId: row.id, body });
        }
    }
    return { events, appointmentIds: new Set(rows.map((row) => row.id)) };
};

// ─── The push ────────────────────────────────────────────────────────────────

/** Writes one event, whether Google has it already or not. */
const writeEvent = async (token: string, calendarId: string, eventId: string, body: GoogleEvent, email: string): Promise<'created' | 'updated'> => {
    const payload = { ...body, id: eventId };
    const path = `${calendarPath(calendarId)}/events/${eventId}`;
    let response = await call(token, 'PUT', path, payload);
    if (response.ok) return 'updated';
    if (response.status === 404) {
        response = await call(token, 'POST', `${calendarPath(calendarId)}/events`, payload);
        if (response.ok) return 'created';
        // Written in the meantime: replaced.
        if (response.status === 409) {
            response = await call(token, 'PUT', path, payload);
            if (response.ok) return 'updated';
        }
    }
    if (response.status === 401 || response.status === 403 || response.status === 404) throw calendarRefusal(response.status, email);
    const detail = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new GoogleCalendarError(detail?.error?.message || `Google Agenda a répondu ${response.status}`, response.status);
};

const deleteEvent = async (token: string, calendarId: string, eventId: string): Promise<boolean> => {
    const response = await call(token, 'DELETE', `${calendarPath(calendarId)}/events/${eventId}`);
    // Already gone (removed by hand in Google): nothing left to do.
    return response.ok || response.status === 404 || response.status === 410;
};

const hashOf = (body: GoogleEvent): string => crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');

/**
 * Brings the Google calendar in line with the family's appointments: what is
 * new or changed is written, what was removed in OpenFamily is removed there.
 * A past appointment that has left the window stays in Google as it was.
 */
export async function pushGoogleCalendar(
    integrationId: string,
    familyId: string,
    encryptedCredentials: string,
    config: Record<string, unknown>,
): Promise<{ imported: number; errors: number; created: number; updated: number; removed: number }> {
    const key = keyOf(encryptedCredentials);
    const calendarId = calendarIdOf(config);
    if (!calendarId) throw new GoogleCalendarError("Aucun agenda Google choisi");
    const zone = await familyTimeZone(familyId);
    const since = addDays(dayInZone(new Date(), zone), -PAST_DAYS);

    const token = await accessToken(key);
    // The calendar first: a calendar that cannot be used says so once, clearly.
    await readCalendar(token, calendarId, key.client_email).then((calendar) => {
        if (calendar.canWrite === false) throw calendarRefusal(403, key.client_email);
    });

    // What was sent to another calendar before is no longer followed.
    await query('DELETE FROM google_calendar_events WHERE integration_id = $1 AND calendar_id <> $2', [integrationId, calendarId]);
    const sentRows = await query(
        'SELECT event_id, appointment_id, hash FROM google_calendar_events WHERE integration_id = $1',
        [integrationId],
    );
    const sent = new Map((sentRows.rows as Array<{ event_id: string; appointment_id: string; hash: string }>)
        .map((row) => [row.event_id, row]));

    const { events, appointmentIds } = await wantedEvents(familyId, zone, since);
    let created = 0;
    let updated = 0;
    let removed = 0;
    let errors = 0;

    for (const [eventId, { appointmentId, body }] of events) {
        const hash = hashOf(body);
        if (sent.get(eventId)?.hash === hash) continue;
        try {
            const outcome = await writeEvent(token, calendarId, eventId, body, key.client_email);
            if (outcome === 'created') created++; else updated++;
            await query(
                `INSERT INTO google_calendar_events (integration_id, event_id, appointment_id, calendar_id, hash)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (integration_id, event_id) DO UPDATE SET hash = EXCLUDED.hash, calendar_id = EXCLUDED.calendar_id`,
                [integrationId, eventId, appointmentId, calendarId, hash],
            );
        } catch (error) {
            // The calendar itself refused: the next ones would be refused too.
            if (error instanceof GoogleCalendarError && [401, 403, 404].includes(error.status)) throw error;
            errors++;
        }
    }

    // Sent before and no longer wanted: removed in OpenFamily, or a changed
    // date put back in its series. An appointment still there but out of
    // the window has only aged: it stays in Google.
    const leftovers = [...sent.values()].filter((row) => !events.has(row.event_id));
    const aged = new Set<string>();
    const outside = [...new Set(leftovers.map((row) => row.appointment_id).filter((id) => !appointmentIds.has(id)))];
    if (outside.length > 0) {
        const still = await query(
            `SELECT id FROM appointments
             WHERE user_id = $1 AND id = ANY($2::uuid[])
               AND subscription_id IS NULL AND external_uid IS NULL AND caldav_uid IS NULL`,
            [familyId, outside],
        );
        for (const row of still.rows as Array<{ id: string }>) aged.add(row.id);
    }
    for (const row of leftovers) {
        if (aged.has(row.appointment_id)) continue;
        try {
            if (await deleteEvent(token, calendarId, row.event_id)) {
                await query('DELETE FROM google_calendar_events WHERE integration_id = $1 AND event_id = $2', [integrationId, row.event_id]);
                removed++;
            } else {
                errors++;
            }
        } catch {
            errors++;
        }
    }

    return { imported: created, errors, created, updated, removed };
}

/** What a push left in Google, read before the integration is removed. */
export async function sentGoogleEvents(integrationId: string): Promise<Array<{ event_id: string; calendar_id: string }>> {
    const result = await query('SELECT event_id, calendar_id FROM google_calendar_events WHERE integration_id = $1', [integrationId]);
    return result.rows as Array<{ event_id: string; calendar_id: string }>;
}

/** Disconnecting takes the events OpenFamily put in the calendar away with it. */
export async function removeGoogleEvents(encryptedCredentials: string, sentEvents: Array<{ event_id: string; calendar_id: string }>): Promise<number> {
    if (sentEvents.length === 0) return 0;
    const token = await accessToken(keyOf(encryptedCredentials));
    let removed = 0;
    for (const event of sentEvents) {
        if (await deleteEvent(token, event.calendar_id, event.event_id).catch(() => false)) removed++;
    }
    return removed;
}
