/**
 * Who an event from another calendar is about, read from its title.
 *
 * Made for a calendar several people share ("Anne dentist", "Concert, Lea and
 * Tom"): each family member is looked for by name, by first name when no one
 * else has the same one, and by the nicknames set on the Family page. The
 * event then goes to the people found, in the colour of the first one, and an
 * event for several people is drawn with all their colours.
 *
 * Also the key that recognises the same event coming twice: same title, same
 * times, same repetition.
 */
import type { IcsEvent } from './icsCalendar';

export interface PersonMatcher {
    id: string;
    name: string;
    color: string;
    aliases?: string[];
}

export interface CompiledPerson {
    person: PersonMatcher;
    patterns: RegExp[];
}

/** Lower case, without accents, with single spaces. */
export function normalizeForMatch(value: string): string {
    return value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Chinese and Japanese put no space between words: a name is found anywhere.
const NO_SPACE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * The patterns of each person: the full name, the nicknames, and the first
 * name of a name in several words when no one else has the same first name.
 */
export function compilePersonMatchers(people: PersonMatcher[]): CompiledPerson[] {
    const firstWordCounts = new Map<string, number>();
    for (const person of people) {
        const words = normalizeForMatch(person.name).split(' ').filter(Boolean);
        if (words.length >= 2 && words[0].length >= 2) {
            firstWordCounts.set(words[0], (firstWordCounts.get(words[0]) ?? 0) + 1);
        }
    }

    return people.map((person) => {
        const terms = new Set<string>();
        const full = normalizeForMatch(person.name);
        if (full) terms.add(full);

        const words = full.split(' ').filter(Boolean);
        if (words.length >= 2 && words[0].length >= 2 && firstWordCounts.get(words[0]) === 1) {
            terms.add(words[0]);
        }
        for (const alias of person.aliases ?? []) {
            const normalized = normalizeForMatch(alias);
            if (normalized.length >= 2 || NO_SPACE_SCRIPT.test(normalized)) terms.add(normalized);
        }

        const patterns = [...terms]
            .sort((a, b) => b.length - a.length)
            .map((term) => NO_SPACE_SCRIPT.test(term)
                ? new RegExp(escapeRegExp(term), 'u')
                : new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(term)}(?:['’]s)?(?![\\p{L}\\p{N}])`, 'iu'));
        return { person, patterns };
    });
}

function findInText(text: string, compiled: CompiledPerson[]): string[] {
    const normalized = normalizeForMatch(text);
    if (!normalized) return [];
    const hits: Array<{ id: string; index: number }> = [];
    for (const entry of compiled) {
        let earliest = Infinity;
        for (const pattern of entry.patterns) {
            const match = pattern.exec(normalized);
            if (match && match.index < earliest) earliest = match.index;
        }
        if (earliest < Infinity) hits.push({ id: entry.person.id, index: earliest });
    }
    return hits.sort((a, b) => a.index - b.index).map((hit) => hit.id);
}

/**
 * The people an event is about, in the order the title names them. The
 * attendees and categories come next. The description is read only when
 * nothing else named anyone, so "call Anne if late" does not give Tom's
 * event to Anne.
 */
export function matchPeopleInEvent(
    event: Pick<IcsEvent, 'title' | 'description'> & { attendees?: string[]; categories?: string[] },
    compiled: CompiledPerson[],
): string[] {
    if (compiled.length === 0) return [];
    const ids: string[] = [];
    const add = (id: string) => { if (!ids.includes(id)) ids.push(id); };

    findInText(event.title ?? '', compiled).forEach(add);
    const structured = [...(event.attendees ?? []), ...(event.categories ?? [])].join(' ');
    if (structured.trim()) findInText(structured, compiled).forEach(add);
    if (ids.length === 0 && event.description) findInText(event.description, compiled).forEach(add);
    return ids;
}

export function mergeMemberIds(base: string[], extra: string[]): string[] {
    const merged = [...base];
    for (const id of extra) if (!merged.includes(id)) merged.push(id);
    return merged;
}

export interface DedupComparable {
    title: string;
    start: string;
    end: string | null;
    allDay: boolean;
    recurrenceFrequency?: string | null;
    recurrenceInterval?: number | null;
    recurrenceUntil?: string | null;
}

/** The same event twice has the same key, whatever its iCal UID. */
export function eventDedupSignature(item: DedupComparable): string {
    const title = normalizeForMatch(item.title ?? '');
    const start = String(item.start ?? '').replace(' ', 'T');
    const end = item.end ? String(item.end).replace(' ', 'T') : '';
    const cut = item.allDay ? 10 : 16;
    const frequency = (item.recurrenceFrequency ?? 'none').toLowerCase();
    const interval = frequency === 'none' ? 1 : (item.recurrenceInterval ?? 1);
    const until = frequency === 'none' || !item.recurrenceUntil ? '' : String(item.recurrenceUntil).slice(0, 10);
    return `${title}|${item.allDay ? 'D' : 'T'}|${start.slice(0, cut)}|${end.slice(0, cut)}|${frequency}:${interval}:${until}`;
}

export function icsEventSignature(event: IcsEvent): string {
    return eventDedupSignature({
        title: event.title,
        start: event.start,
        end: event.end,
        allDay: event.allDay,
        recurrenceFrequency: event.recurrence?.frequency ?? 'none',
        recurrenceInterval: event.recurrence?.interval ?? 1,
        recurrenceUntil: event.recurrence?.until ?? null,
    });
}

/** A stored appointment's key, the same as icsEventSignature for an imported one. */
export function rowSignature(row: {
    title: string; start_time: unknown; end_time: unknown; is_all_day: unknown;
    recurrence_frequency?: unknown; recurrence_interval?: unknown; recurrence_until?: unknown;
}): string {
    return eventDedupSignature({
        title: String(row.title ?? ''),
        start: String(row.start_time ?? ''),
        end: row.end_time ? String(row.end_time) : null,
        allDay: Boolean(row.is_all_day),
        recurrenceFrequency: row.recurrence_frequency ? String(row.recurrence_frequency) : 'none',
        recurrenceInterval: row.recurrence_interval == null ? 1 : Number(row.recurrence_interval),
        recurrenceUntil: row.recurrence_until ? String(row.recurrence_until) : null,
    });
}

/**
 * The events of one file or feed, the same event listed twice under two UIDs
 * kept once, with the people of both. `people` empty means no matching: each
 * event keeps the source's own colour and people.
 */
export interface ResolvedEvent {
    event: IcsEvent;
    signature: string;
    matched: string[];
    memberIds: string[];
    color: string;
}

export function resolveEvents(
    events: IcsEvent[],
    options: { people: PersonMatcher[]; color: string; memberIds: string[] },
): { items: ResolvedEvent[]; inFileDuplicates: number; twinUids: string[] } {
    const matching = options.people.length > 0;
    const compiled = compilePersonMatchers(options.people);
    const colorOf = new Map(options.people.map((p) => [p.id, p.color]));
    const resolve = (matched: string[]) => ({
        memberIds: matched.length > 0 ? matched : [...options.memberIds],
        color: matched.length > 0 ? colorOf.get(matched[0]) ?? options.color : options.color,
    });

    const uids = new Set<string>();
    const bySignature = new Map<string, ResolvedEvent>();
    const items: ResolvedEvent[] = [];
    let inFileDuplicates = 0;
    const twinUids: string[] = [];

    for (const event of events) {
        if (uids.has(event.uid)) continue;
        uids.add(event.uid);
        const signature = icsEventSignature(event);
        const matched = matching ? matchPeopleInEvent(event, compiled) : [];

        // Only when people are matched: two copies of an event become one
        // event for the people of both. Without matching, a feed keeps every
        // event it lists, as before.
        const twin = matching ? bySignature.get(signature) : undefined;
        if (twin) {
            inFileDuplicates++;
            twinUids.push(event.uid);
            twin.matched = mergeMemberIds(twin.matched, matched);
            Object.assign(twin, resolve(twin.matched));
            continue;
        }
        const item: ResolvedEvent = { event, signature, matched, ...resolve(matched) };
        items.push(item);
        if (matching) bySignature.set(signature, item);
    }
    return { items, inFileDuplicates, twinUids };
}
