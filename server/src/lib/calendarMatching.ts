/**
 * Matches family members mentioned in iCal events and deduplicates events by
 * normalized title, timing and recurrence.
 *
 * Designed for shared family calendars (e.g. a single "Merkle" iCal whose
 * events say "Allen Dr. Appointment", "We the Kings Concert - Rachel and
 * Kayleigh", "Chad Work"): each event is assigned to the matching family
 * member(s) and coloured accordingly. Multi-person events carry all matched
 * member IDs so the calendar renders them with a split-colour bar.
 */
import type { IcsEvent } from './icsCalendar';

export interface PersonMatcher {
    id: string;
    name: string;
    color: string;
    aliases?: string[];
}

export interface ResolvedImportEvent {
    event: IcsEvent;
    signature: string;
    matchedMemberIds: string[];
    memberIds: string[];
    color: string;
}

export interface PreviewMemberSummary {
    memberId: string;
    name: string;
    color: string;
    count: number;
}

export interface PreviewSampleEvent {
    uid: string;
    title: string;
    start: string;
    end: string | null;
    allDay: boolean;
    matchedMemberIds: string[];
    color: string;
    isDuplicate: boolean;
}

export interface ImportPreview {
    name: string | null;
    totalRaw: number;
    totalUnique: number;
    inFileDuplicates: number;
    existingDuplicates: number;
    truncated: boolean;
    byMember: PreviewMemberSummary[];
    sharedCount: number;
    unmatchedCount: number;
    sampleEvents: PreviewSampleEvent[];
}

/** Lowercases, strips accents/diacritics, and collapses internal whitespace. */
export function normalizeForMatch(value: string): string {
    return value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

const escapeRegExp = (value: string): string =>
    value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

interface CompiledPerson {
    person: PersonMatcher;
    patterns: RegExp[];
}

/**
 * Compiles word-boundary patterns for each person (their full name, any custom
 * aliases, and—when a full name has multiple words—their first name as long as
 * it is unique among the configured people so shared surnames never collide).
 */
export function compilePersonMatchers(people: PersonMatcher[]): CompiledPerson[] {
    // Count first-name tokens across multi-word names so we only auto-add a
    // first name when it unambiguously belongs to one person.
    const firstWordCounts = new Map<string, number>();
    for (const person of people) {
        const words = normalizeForMatch(person.name).split(' ').filter(Boolean);
        if (words.length >= 2 && words[0].length >= 2) {
            firstWordCounts.set(words[0], (firstWordCounts.get(words[0]) ?? 0) + 1);
        }
    }

    return people.map((person) => {
        const terms = new Set<string>();
        const normalizedFull = normalizeForMatch(person.name);
        if (normalizedFull) terms.add(normalizedFull);

        const words = normalizedFull.split(' ').filter(Boolean);
        if (words.length >= 2 && words[0].length >= 2 && firstWordCounts.get(words[0]) === 1) {
            terms.add(words[0]);
        }

        for (const alias of person.aliases ?? []) {
            const normalizedAlias = normalizeForMatch(alias);
            if (normalizedAlias.length >= 2) terms.add(normalizedAlias);
        }

        // Longest terms first so multi-word names match cleanly.
        const sortedTerms = [...terms].sort((a, b) => b.length - a.length);
        const patterns = sortedTerms.map(
            (term) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(term)}(?:['’]s)?(?![\\p{L}\\p{N}])`, 'iu'),
        );
        return { person, patterns };
    });
}

function findMatchesInText(text: string, compiled: CompiledPerson[]): Array<{ id: string; index: number }> {
    const normalized = normalizeForMatch(text);
    if (!normalized) return [];
    const hits: Array<{ id: string; index: number }> = [];
    for (const entry of compiled) {
        let earliest = Infinity;
        for (const pattern of entry.patterns) {
            const match = pattern.exec(normalized);
            if (match && match.index < earliest) {
                earliest = match.index;
            }
        }
        if (earliest < Infinity) {
            hits.push({ id: entry.person.id, index: earliest });
        }
    }
    hits.sort((a, b) => a.index - b.index);
    return hits;
}

/**
 * Finds the IDs of all matching people for a single iCal event, ordered by
 * where they appear in the event title (then attendees/categories, then
 * description if the title itself named nobody).
 */
export function matchPeopleInEvent(
    event: Pick<IcsEvent, 'title' | 'description' | 'attendees' | 'categories'>,
    compiled: CompiledPerson[],
): string[] {
    if (compiled.length === 0) return [];

    const orderedIds: string[] = [];
    const addId = (id: string) => {
        if (!orderedIds.includes(id)) orderedIds.push(id);
    };

    // 1. Event title (SUMMARY) — primary signal, preserves mention order
    //    (e.g. "Rachel and Kayleigh" -> [Rachel, Kayleigh]).
    for (const hit of findMatchesInText(event.title, compiled)) {
        addId(hit.id);
    }

    // 2. Explicit iCal ATTENDEE display names and CATEGORIES.
    const structuredText = [...(event.attendees ?? []), ...(event.categories ?? [])].join(' ');
    if (structuredText.trim()) {
        for (const hit of findMatchesInText(structuredText, compiled)) {
            addId(hit.id);
        }
    }

    // 3. Description fallback — only when neither title nor structured fields
    //    matched anyone, so incidental notes ("call Rachel if late") do not
    //    reclassify someone else's event.
    if (orderedIds.length === 0 && event.description) {
        for (const hit of findMatchesInText(event.description, compiled)) {
            addId(hit.id);
        }
    }

    return orderedIds;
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

/**
 * Canonical signature used to recognize duplicate events across files or
 * already stored in the calendar, even when their iCal UIDs differ (or one was
 * entered manually without a UID).
 */
export function eventDedupSignature(item: DedupComparable): string {
    const title = normalizeForMatch(item.title);
    const startNorm = String(item.start ?? '').replace(' ', 'T');
    const endNorm = item.end ? String(item.end).replace(' ', 'T') : '';
    const startKey = item.allDay ? startNorm.slice(0, 10) : startNorm.slice(0, 16);
    const endKey = endNorm ? (item.allDay ? endNorm.slice(0, 10) : endNorm.slice(0, 16)) : '';
    const freq = (item.recurrenceFrequency ?? 'none').toLowerCase();
    const interval = freq === 'none' ? 1 : (item.recurrenceInterval ?? 1);
    const until = freq === 'none' ? '' : (item.recurrenceUntil ? String(item.recurrenceUntil).slice(0, 10) : '');
    return `${title}|${item.allDay ? 'D' : 'T'}|${startKey}|${endKey}|${freq}:${interval}:${until}`;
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

export function mergeMemberIds(base: string[], extra: string[]): string[] {
    const merged = [...base];
    for (const id of extra) {
        if (!merged.includes(id)) merged.push(id);
    }
    return merged;
}

export interface ResolveImportOptions {
    mode: 'straight' | 'smart';
    people: PersonMatcher[];
    fallbackColor: string;
    fallbackMemberIds: string[];
    deduplicate: boolean;
}

export interface ResolveImportResult {
    items: ResolvedImportEvent[];
    inFileDuplicates: number;
    matchedEvents: number;
    sharedEvents: number;
    unmatchedEvents: number;
}

/**
 * Resolves colors and member assignments for every parsed iCal event and
 * optionally collapses duplicate entries inside the file (merging their
 * matched people when two duplicates correspond to different people).
 */
export function resolveAndDeduplicateEvents(
    events: IcsEvent[],
    options: ResolveImportOptions,
): ResolveImportResult {
    const compiled = options.mode === 'smart' ? compilePersonMatchers(options.people) : [];
    const colorById = new Map(options.people.map((p) => [p.id, p.color]));

    const colorForMembers = (matchedIds: string[]): string => {
        if (matchedIds.length > 0) {
            return colorById.get(matchedIds[0]) ?? options.fallbackColor;
        }
        return options.fallbackColor;
    };

    const byUid = new Set<string>();
    const bySignature = new Map<string, ResolvedImportEvent>();
    const items: ResolvedImportEvent[] = [];
    let inFileDuplicates = 0;

    for (const event of events) {
        if (byUid.has(event.uid)) {
            inFileDuplicates++;
            continue;
        }
        byUid.add(event.uid);

        const signature = icsEventSignature(event);
        const matchedMemberIds = options.mode === 'smart' ? matchPeopleInEvent(event, compiled) : [];
        const memberIds = matchedMemberIds.length > 0 ? matchedMemberIds : [...options.fallbackMemberIds];
        const color = options.mode === 'smart' ? colorForMembers(matchedMemberIds) : options.fallbackColor;

        if (options.deduplicate) {
            const existing = bySignature.get(signature);
            if (existing) {
                inFileDuplicates++;
                // Merge people from both copies so duplicate entries for two
                // people collapse into one shared split-colour event.
                existing.matchedMemberIds = mergeMemberIds(existing.matchedMemberIds, matchedMemberIds);
                existing.memberIds = existing.matchedMemberIds.length > 0
                    ? existing.matchedMemberIds
                    : mergeMemberIds(existing.memberIds, memberIds);
                if (options.mode === 'smart') {
                    existing.color = colorForMembers(existing.matchedMemberIds);
                }
                if (!existing.event.description && event.description) {
                    existing.event = { ...existing.event, description: event.description };
                }
                if (!existing.event.location && event.location) {
                    existing.event = { ...existing.event, location: event.location };
                }
                continue;
            }
        }

        const resolved: ResolvedImportEvent = {
            event,
            signature,
            matchedMemberIds,
            memberIds,
            color,
        };
        items.push(resolved);
        if (options.deduplicate) {
            bySignature.set(signature, resolved);
        }
    }

    let matchedEvents = 0;
    let sharedEvents = 0;
    let unmatchedEvents = 0;
    for (const item of items) {
        if (item.matchedMemberIds.length === 0) unmatchedEvents++;
        else {
            matchedEvents++;
            if (item.matchedMemberIds.length >= 2) sharedEvents++;
        }
    }

    return { items, inFileDuplicates, matchedEvents, sharedEvents, unmatchedEvents };
}

/**
 * Builds a concise preview payload for the UI before the user confirms an
 * import, including per-person counts, shared count, duplicate counts, and a
 * representative sample of events (favoring shared & matched events first).
 */
export function buildImportPreview(
    calendarName: string | null,
    rawEvents: IcsEvent[],
    truncated: boolean,
    people: PersonMatcher[],
    fallbackColor: string,
    existingSignatures: Set<string>,
    deduplicate: boolean,
): ImportPreview {
    const resolved = resolveAndDeduplicateEvents(rawEvents, {
        mode: 'smart',
        people,
        fallbackColor,
        fallbackMemberIds: [],
        deduplicate,
    });

    const countByMember = new Map<string, number>();
    for (const p of people) countByMember.set(p.id, 0);

    let existingDuplicates = 0;
    const sharedSamples: PreviewSampleEvent[] = [];
    const matchedSamples: PreviewSampleEvent[] = [];
    const unmatchedSamples: PreviewSampleEvent[] = [];

    for (const item of resolved.items) {
        for (const id of item.matchedMemberIds) {
            countByMember.set(id, (countByMember.get(id) ?? 0) + 1);
        }
        const isDuplicate = existingSignatures.has(item.signature);
        if (isDuplicate) existingDuplicates++;

        const sample: PreviewSampleEvent = {
            uid: item.event.uid,
            title: item.event.title,
            start: item.event.start,
            end: item.event.end,
            allDay: item.event.allDay,
            matchedMemberIds: item.matchedMemberIds,
            color: item.color,
            isDuplicate,
        };

        if (item.matchedMemberIds.length >= 2) {
            if (sharedSamples.length < 12) sharedSamples.push(sample);
        } else if (item.matchedMemberIds.length === 1) {
            if (matchedSamples.length < 15) matchedSamples.push(sample);
        } else {
            if (unmatchedSamples.length < 8) unmatchedSamples.push(sample);
        }
    }

    const sampleEvents = [...sharedSamples, ...matchedSamples, ...unmatchedSamples]
        .slice(0, 25)
        .sort((a, b) => a.start.localeCompare(b.start));

    return {
        name: calendarName,
        totalRaw: rawEvents.length,
        totalUnique: resolved.items.length,
        inFileDuplicates: resolved.inFileDuplicates,
        existingDuplicates,
        truncated,
        byMember: people.map((p) => ({
            memberId: p.id,
            name: p.name,
            color: p.color,
            count: countByMember.get(p.id) ?? 0,
        })),
        sharedCount: resolved.sharedEvents,
        unmatchedCount: resolved.unmatchedEvents,
        sampleEvents,
    };
}

export interface StoredAppointmentForParse {
    id: string;
    title: string;
    description: string | null;
    start_time: string;
    end_time: string | null;
    is_all_day: boolean;
    recurrence_frequency: string | null;
    recurrence_interval: number | null;
    recurrence_until: string | null;
    subscription_id: string | null;
    color: string | null;
    family_member_ids: string[];
    linked_budget_entry_id: string | null;
    linked_recurring_expense_id: string | null;
}

export interface SmartParsePlannedUpdate {
    id: string;
    title: string;
    start: string;
    previousColor: string;
    nextColor: string;
    memberIds: string[];
    isShared: boolean;
}

export interface RetroactiveSmartParsePlan {
    totalScanned: number;
    updates: SmartParsePlannedUpdate[];
    deleteIds: string[];
    matchedEvents: number;
    sharedEvents: number;
    unmatchedEvents: number;
    byMember: PreviewMemberSummary[];
    sampleChanges: SmartParsePlannedUpdate[];
}

const sameIds = (a: string[], b: string[]) =>
    a.length === b.length && a.every((v, i) => v === b[i]);

const isBudgetLinked = (row: StoredAppointmentForParse) =>
    Boolean(row.linked_budget_entry_id || row.linked_recurring_expense_id);

/**
 * Plans a retroactive smart-parse pass across existing calendar appointments:
 * matches each event against the configured people/aliases, aligns each
 * matched (or already assigned) event's colour with its person(s), and
 * optionally identifies redundant duplicate rows to merge and remove.
 */
export function planRetroactiveSmartParse(
    rows: StoredAppointmentForParse[],
    people: PersonMatcher[],
    options: { deduplicate: boolean },
): RetroactiveSmartParsePlan {
    const compiled = compilePersonMatchers(people);
    const colorById = new Map(people.map((p) => [p.id, p.color.toUpperCase()]));
    const countByMember = new Map<string, number>();
    for (const p of people) countByMember.set(p.id, 0);

    const groups = new Map<string, StoredAppointmentForParse[]>();
    if (options.deduplicate) {
        for (const row of rows) {
            const sig = eventDedupSignature({
                title: row.title,
                start: row.start_time,
                end: row.end_time,
                allDay: Boolean(row.is_all_day),
                recurrenceFrequency: row.recurrence_frequency,
                recurrenceInterval: row.recurrence_interval,
                recurrenceUntil: row.recurrence_until,
            });
            const list = groups.get(sig) ?? [];
            list.push(row);
            groups.set(sig, list);
        }
    } else {
        for (const row of rows) {
            groups.set(row.id, [row]);
        }
    }

    const updates: SmartParsePlannedUpdate[] = [];
    const deleteIds: string[] = [];
    let matchedEvents = 0;
    let sharedEvents = 0;
    let unmatchedEvents = 0;

    for (const group of groups.values()) {
        // Pick the best row to keep when collapsing duplicates: budget-linked
        // first, then a followed calendar event, otherwise the earliest row.
        const survivor = group.find(isBudgetLinked)
            ?? group.find((r) => r.subscription_id !== null)
            ?? group[0];

        let extraMergedMembers: string[] = [];
        for (const extra of group) {
            if (extra.id === survivor.id) continue;
            const deletable = !isBudgetLinked(extra)
                && (extra.subscription_id === null || extra.subscription_id === survivor.subscription_id);
            if (deletable) {
                deleteIds.push(extra.id);
                extraMergedMembers = mergeMemberIds(extraMergedMembers, extra.family_member_ids);
            }
        }

        // Process the survivor (and any non-deletable siblings if two different
        // active subscriptions both had an event with the same signature).
        const survivingRows = group.filter((r) => !deleteIds.includes(r.id));
        for (const row of survivingRows) {
            const matched = matchPeopleInEvent(
                { title: row.title, description: row.description },
                compiled,
            );
            let nextMemberIds: string[];
            if (matched.length > 0) {
                nextMemberIds = matched;
            } else if (row.id === survivor.id && extraMergedMembers.length > 0) {
                nextMemberIds = mergeMemberIds(row.family_member_ids, extraMergedMembers);
            } else {
                nextMemberIds = [...row.family_member_ids];
            }

            const prevColor = (row.color || '#DC4A60').toUpperCase();
            let nextColor = prevColor;
            if (nextMemberIds.length > 0) {
                const firstColor = colorById.get(nextMemberIds[0]);
                if (firstColor) nextColor = firstColor;
            }

            if (nextMemberIds.length > 0) {
                matchedEvents++;
                if (nextMemberIds.length >= 2) sharedEvents++;
                for (const id of nextMemberIds) {
                    if (countByMember.has(id)) {
                        countByMember.set(id, (countByMember.get(id) ?? 0) + 1);
                    }
                }
            } else {
                unmatchedEvents++;
            }

            if (nextColor !== prevColor || !sameIds(row.family_member_ids, nextMemberIds)) {
                updates.push({
                    id: row.id,
                    title: row.title,
                    start: row.start_time,
                    previousColor: prevColor,
                    nextColor,
                    memberIds: nextMemberIds,
                    isShared: nextMemberIds.length >= 2,
                });
            }
        }
    }

    const sharedSamples = updates.filter((u) => u.isShared).slice(0, 12);
    const soloSamples = updates.filter((u) => !u.isShared).slice(0, 15);
    const sampleChanges = [...sharedSamples, ...soloSamples]
        .slice(0, 25)
        .sort((a, b) => a.start.localeCompare(b.start));

    return {
        totalScanned: rows.length,
        updates,
        deleteIds,
        matchedEvents,
        sharedEvents,
        unmatchedEvents,
        byMember: people.map((p) => ({
            memberId: p.id,
            name: p.name,
            color: p.color,
            count: countByMember.get(p.id) ?? 0,
        })),
        sampleChanges,
    };
}
