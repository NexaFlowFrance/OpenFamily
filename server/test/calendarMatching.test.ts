import { describe, expect, it } from 'vitest';
import { parseIcs } from '../src/lib/icsCalendar';
import {
    PersonMatcher,
    buildImportPreview,
    compilePersonMatchers,
    eventDedupSignature,
    matchPeopleInEvent,
    planRetroactiveSmartParse,
    resolveAndDeduplicateEvents,
} from '../src/lib/calendarMatching';

const MERKLE_FAMILY: PersonMatcher[] = [
    { id: 'allen', name: 'Allen Merkle', color: '#16A34A', aliases: ['Al', 'Dad'] },
    { id: 'chad', name: 'Chad Merkle', color: '#2563EB', aliases: [] },
    { id: 'rachel', name: 'Rachel Merkle', color: '#DC2626', aliases: [] },
    { id: 'kayleigh', name: 'Kayleigh Merkle', color: '#7C3AED', aliases: ['Kay'] },
];

const MERKLE_ICS = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//Merkle//EN',
    'X-WR-CALNAME:Merkle',
    'BEGIN:VEVENT',
    'UID:evt-1@merkle',
    'DTSTART:20260710T140000Z',
    'DTEND:20260710T150000Z',
    'SUMMARY:Allen Dr. Appointment',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:evt-2@merkle',
    'DTSTART:20260712T190000Z',
    'DTEND:20260712T220000Z',
    'SUMMARY:We the Kings Concert - Rachel and Kayleigh',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:evt-3@merkle',
    'DTSTART:20260713T090000Z',
    'DTEND:20260713T170000Z',
    'SUMMARY:Chad Work',
    'DESCRIPTION:Ask Rachel to pick up groceries',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:evt-4@merkle',
    'DTSTART:20260714T180000Z',
    'DTEND:20260714T200000Z',
    'SUMMARY:Family Movie Night',
    'END:VEVENT',
    // Duplicate of evt-1 with a different UID (should be collapsed when deduplicating).
    'BEGIN:VEVENT',
    'UID:evt-1-copy@merkle',
    'DTSTART:20260710T140000Z',
    'DTEND:20260710T150000Z',
    'SUMMARY:Allen Dr. Appointment',
    'LOCATION:Downtown Clinic',
    'END:VEVENT',
    'END:VCALENDAR',
].join('\r\n');

describe('smart iCal person matching & deduplication', () => {
    it('matches Merkle family events to individual colours and multi-person shared events', () => {
        const parsed = parseIcs(MERKLE_ICS, {
            timeZone: 'UTC',
            windowStart: null,
            windowEnd: new Date('2028-01-01T00:00:00Z'),
            untitled: 'Untitled',
            maxEvents: 500,
        });
        expect(parsed.name).toBe('Merkle');
        expect(parsed.events).toHaveLength(5);

        const resolved = resolveAndDeduplicateEvents(parsed.events, {
            mode: 'smart',
            people: MERKLE_FAMILY,
            fallbackColor: '#64748B',
            fallbackMemberIds: [],
            deduplicate: true,
        });

        expect(resolved.inFileDuplicates).toBe(1);
        expect(resolved.items).toHaveLength(4);
        expect(resolved.matchedEvents).toBe(3);
        expect(resolved.sharedEvents).toBe(1);
        expect(resolved.unmatchedEvents).toBe(1);

        const byTitle = new Map(resolved.items.map((item) => [item.event.title, item]));

        // Allen -> green, location preserved from merged duplicate
        const allen = byTitle.get('Allen Dr. Appointment')!;
        expect(allen.memberIds).toEqual(['allen']);
        expect(allen.color).toBe('#16A34A');
        expect(allen.event.location).toBe('Downtown Clinic');

        // Rachel and Kayleigh -> both assigned in order (for split-colour bar)
        const concert = byTitle.get('We the Kings Concert - Rachel and Kayleigh')!;
        expect(concert.memberIds).toEqual(['rachel', 'kayleigh']);
        expect(concert.color).toBe('#DC2626');

        // Chad -> blue, and description mentioning Rachel does not override title match
        const chad = byTitle.get('Chad Work')!;
        expect(chad.memberIds).toEqual(['chad']);
        expect(chad.color).toBe('#2563EB');

        // Unmatched -> fallback colour
        const movie = byTitle.get('Family Movie Night')!;
        expect(movie.memberIds).toEqual([]);
        expect(movie.color).toBe('#64748B');
    });

    it('respects word boundaries, possessives, aliases, accents, attendees, and description fallback', () => {
        const compiled = compilePersonMatchers([
            ...MERKLE_FAMILY,
            { id: 'chloe', name: 'Chloé', color: '#DB2777', aliases: [] },
        ]);

        // Possessive form
        expect(matchPeopleInEvent({ title: "Allen's Dentist", description: null }, compiled)).toEqual(['allen']);

        // Alias match vs non-matching substring ("Al" must not match "Challenge" or "Calendar")
        expect(matchPeopleInEvent({ title: 'Pick up Dad from airport', description: null }, compiled)).toEqual(['allen']);
        expect(matchPeopleInEvent({ title: 'Kay soccer practice', description: null }, compiled)).toEqual(['kayleigh']);
        expect(matchPeopleInEvent({ title: 'Challenge Calendar Sync', description: null }, compiled)).toEqual([]);

        // Shared surname alone ("Merkle") does not spuriously match everyone
        expect(matchPeopleInEvent({ title: 'Merkle Family Reunion', description: null }, compiled)).toEqual([]);

        // Accent-insensitive matching
        expect(matchPeopleInEvent({ title: 'Chloe Piano Lesson', description: null }, compiled)).toEqual(['chloe']);

        // Description fallback when title has no person
        expect(matchPeopleInEvent({ title: 'Annual Checkup', description: 'Appointment for Kayleigh' }, compiled)).toEqual(['kayleigh']);

        // ATTENDEE CN matching
        expect(matchPeopleInEvent({
            title: 'Parent-Teacher Conference',
            description: null,
            attendees: ['Chad Merkle', 'Rachel Merkle'],
        }, compiled)).toEqual(['chad', 'rachel']);
    });

    it('merges matched people when duplicate entries come from separate copies', () => {
        const ics = [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:rachel-copy@cal',
            'DTSTART:20260801T190000Z',
            'DTEND:20260801T210000Z',
            'SUMMARY:We the Kings Concert',
            'ATTENDEE;CN=Rachel Merkle:mailto:rachel@example.org',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:kayleigh-copy@cal',
            'DTSTART:20260801T190000Z',
            'DTEND:20260801T210000Z',
            'SUMMARY:We the Kings Concert',
            'ATTENDEE;CN=Kayleigh Merkle:mailto:kayleigh@example.org',
            'END:VEVENT',
            'END:VCALENDAR',
        ].join('\r\n');

        const parsed = parseIcs(ics, {
            timeZone: 'UTC',
            windowStart: null,
            windowEnd: new Date('2028-01-01T00:00:00Z'),
            untitled: 'Untitled',
            maxEvents: 100,
        });

        const resolved = resolveAndDeduplicateEvents(parsed.events, {
            mode: 'smart',
            people: MERKLE_FAMILY,
            fallbackColor: '#3B82F6',
            fallbackMemberIds: [],
            deduplicate: true,
        });

        expect(resolved.inFileDuplicates).toBe(1);
        expect(resolved.items).toHaveLength(1);
        expect(resolved.items[0].memberIds).toEqual(['rachel', 'kayleigh']);
    });

    it('builds an accurate preview including existing calendar duplicates', () => {
        const parsed = parseIcs(MERKLE_ICS, {
            timeZone: 'UTC',
            windowStart: null,
            windowEnd: new Date('2028-01-01T00:00:00Z'),
            untitled: 'Untitled',
            maxEvents: 500,
        });

        const existingSignatures = new Set([
            eventDedupSignature({
                title: 'Chad Work',
                start: '2026-07-13T09:00:00',
                end: '2026-07-13T17:00:00',
                allDay: false,
            }),
        ]);

        const preview = buildImportPreview(
            parsed.name,
            parsed.events,
            parsed.truncated,
            MERKLE_FAMILY,
            '#3B82F6',
            existingSignatures,
            true,
        );

        expect(preview.name).toBe('Merkle');
        expect(preview.totalRaw).toBe(5);
        expect(preview.totalUnique).toBe(4);
        expect(preview.inFileDuplicates).toBe(1);
        expect(preview.existingDuplicates).toBe(1);
        expect(preview.sharedCount).toBe(1);
        expect(preview.unmatchedCount).toBe(1);
        expect(preview.byMember).toEqual([
            { memberId: 'allen', name: 'Allen Merkle', color: '#16A34A', count: 1 },
            { memberId: 'chad', name: 'Chad Merkle', color: '#2563EB', count: 1 },
            { memberId: 'rachel', name: 'Rachel Merkle', color: '#DC2626', count: 1 },
            { memberId: 'kayleigh', name: 'Kayleigh Merkle', color: '#7C3AED', count: 1 },
        ]);
        const chadSample = preview.sampleEvents.find((s) => s.title === 'Chad Work');
        expect(chadSample?.isDuplicate).toBe(true);
    });

    it('storeEvents merges people and deletes redundant DB duplicates while keeping budget-linked rows', async () => {
        const { storeEvents } = await import('../src/lib/calendarSources');

        // Lightweight in-memory appointments table backing a fake PoolClient.
        let idCounter = 1;
        const rows: any[] = [
            // Pre-existing manual entry for Rachel (no UID)
            {
                id: 'existing-1',
                user_id: 'user-1',
                title: 'We the Kings Concert - Rachel and Kayleigh',
                description: null,
                location: null,
                start_time: '2026-07-12T19:00:00',
                end_time: '2026-07-12T22:00:00',
                is_all_day: false,
                recurrence_frequency: 'none',
                recurrence_interval: 1,
                recurrence_until: null,
                external_uid: null,
                external_hash: null,
                subscription_id: null,
                color: '#3B82F6',
                family_member_ids: ['rachel'],
                linked_budget_entry_id: 'budget-1',
                linked_recurring_expense_id: null,
            },
            // Redundant duplicate of the exact same event (should be deleted!)
            {
                id: 'existing-dup',
                user_id: 'user-1',
                title: 'We the Kings Concert - Rachel and Kayleigh',
                description: null,
                location: null,
                start_time: '2026-07-12T19:00:00',
                end_time: '2026-07-12T22:00:00',
                is_all_day: false,
                recurrence_frequency: 'none',
                recurrence_interval: 1,
                recurrence_until: null,
                external_uid: 'old-uid-dup',
                external_hash: 'old-hash',
                subscription_id: null,
                color: '#3B82F6',
                family_member_ids: ['kayleigh'],
                linked_budget_entry_id: null,
                linked_recurring_expense_id: null,
            },
        ];

        const fakeClient: any = {
            query: async (sql: string, params: any[] = []) => {
                const normalized = sql.replace(/\s+/g, ' ').trim();
                if (normalized.startsWith('SELECT id, title, description')) {
                    return { rows: rows.map((r) => ({ ...r })) };
                }
                if (normalized.startsWith('DELETE FROM appointments WHERE id = $1')) {
                    const idx = rows.findIndex((r) => r.id === params[0]);
                    if (idx >= 0) rows.splice(idx, 1);
                    return { rowCount: idx >= 0 ? 1 : 0, rows: [] };
                }
                if (normalized.startsWith('DELETE FROM appointment_recurrence_exceptions')) {
                    return { rowCount: 0, rows: [] };
                }
                if (normalized.startsWith('UPDATE appointments SET title = $1') && normalized.includes('color = $11')) {
                    const target = rows.find((r) => r.id === params[13]);
                    if (target) {
                        target.title = params[0];
                        target.description = params[1];
                        target.start_time = params[2];
                        target.end_time = params[3];
                        target.location = params[4];
                        target.is_all_day = params[5];
                        target.external_hash = params[9];
                        target.color = params[10];
                        target.family_member_ids = JSON.parse(params[11]);
                        target.external_uid = params[12];
                    }
                    return { rowCount: 1, rows: [] };
                }
                if (normalized.startsWith('INSERT INTO appointments')) {
                    const id = `new-${idCounter++}`;
                    rows.push({
                        id,
                        title: params[0],
                        description: params[1],
                        start_time: params[2],
                        end_time: params[3],
                        location: params[4],
                        is_all_day: params[5],
                        recurrence_frequency: params[6],
                        recurrence_interval: params[7],
                        recurrence_until: params[8],
                        external_hash: params[9],
                        user_id: params[10],
                        subscription_id: params[11],
                        external_uid: params[12],
                        color: params[13],
                        family_member_ids: JSON.parse(params[14]),
                        linked_budget_entry_id: null,
                        linked_recurring_expense_id: null,
                    });
                    return { rows: [{ id }], rowCount: 1 };
                }
                throw new Error(`Unexpected SQL in test: ${normalized}`);
            },
        };

        const parsed = parseIcs(MERKLE_ICS, {
            timeZone: 'UTC',
            windowStart: null,
            windowEnd: new Date('2028-01-01T00:00:00Z'),
            untitled: 'Untitled',
            maxEvents: 500,
        });

        const stored = await storeEvents(fakeClient, {
            userId: 'user-1',
            subscriptionId: null,
            color: '#64748B',
            memberIds: [],
            events: parsed.events,
            removeMissing: false,
            matchMembers: true,
            people: MERKLE_FAMILY,
            deduplicate: true,
        });

        // 1 in-file duplicate (Allen) + 1 DB duplicate (Concert) = 2 duplicates removed!
        expect(stored.duplicatesRemoved).toBe(2);
        expect(stored.created).toBe(3); // Allen, Chad, Movie Night
        expect(stored.updated).toBe(1); // Concert merged into existing-1
        expect(rows).toHaveLength(4);

        // Budget-linked row survived and got Rachel + Kayleigh in Red (split-colour via members)
        const concert = rows.find((r) => r.id === 'existing-1');
        expect(concert).toBeDefined();
        expect(rows.find((r) => r.id === 'existing-dup')).toBeUndefined();
        expect(concert.family_member_ids).toEqual(['rachel', 'kayleigh']);
        expect(concert.color).toBe('#DC2626');

        const allen = rows.find((r) => r.title === 'Allen Dr. Appointment');
        expect(allen.family_member_ids).toEqual(['allen']);
        expect(allen.color).toBe('#16A34A');

        const chad = rows.find((r) => r.title === 'Chad Work');
        expect(chad.family_member_ids).toEqual(['chad']);
        expect(chad.color).toBe('#2563EB');
    });

    it('retroactively smart-parses existing calendar entries, assigns per-person colours, and removes duplicates', async () => {
        const { applyRetroactiveSmartParse } = await import('../src/lib/calendarSources');

        const existingRows = [
            {
                id: 'apt-1',
                title: 'Allen Dr. Appointment',
                description: null,
                start_time: '2026-07-10T14:00:00',
                end_time: '2026-07-10T15:00:00',
                is_all_day: false,
                recurrence_frequency: 'none',
                recurrence_interval: 1,
                recurrence_until: null,
                subscription_id: null,
                color: '#3B82F6',
                family_member_ids: [],
                linked_budget_entry_id: null,
                linked_recurring_expense_id: null,
            },
            {
                id: 'apt-2',
                title: 'We the Kings Concert - Rachel and Kayleigh',
                description: null,
                start_time: '2026-07-12T19:00:00',
                end_time: '2026-07-12T22:00:00',
                is_all_day: false,
                recurrence_frequency: 'none',
                recurrence_interval: 1,
                recurrence_until: null,
                subscription_id: null,
                color: '#3B82F6',
                family_member_ids: [],
                linked_budget_entry_id: null,
                linked_recurring_expense_id: null,
            },
            // Duplicate of apt-2 that should be removed during retroactive parse
            {
                id: 'apt-2-dup',
                title: 'We the Kings Concert - Rachel and Kayleigh',
                description: null,
                start_time: '2026-07-12T19:00:00',
                end_time: '2026-07-12T22:00:00',
                is_all_day: false,
                recurrence_frequency: 'none',
                recurrence_interval: 1,
                recurrence_until: null,
                subscription_id: null,
                color: '#3B82F6',
                family_member_ids: [],
                linked_budget_entry_id: null,
                linked_recurring_expense_id: null,
            },
            // Already assigned manually to Chad, but still has default coral colour -> syncs to Chad's blue
            {
                id: 'apt-3',
                title: 'Dentist Visit',
                description: null,
                start_time: '2026-07-15T10:00:00',
                end_time: '2026-07-15T11:00:00',
                is_all_day: false,
                recurrence_frequency: 'none',
                recurrence_interval: 1,
                recurrence_until: null,
                subscription_id: null,
                color: '#DC4A60',
                family_member_ids: ['chad'],
                linked_budget_entry_id: null,
                linked_recurring_expense_id: null,
            },
            // Unmatched & unassigned -> left untouched
            {
                id: 'apt-4',
                title: 'Family Movie Night',
                description: null,
                start_time: '2026-07-18T20:00:00',
                end_time: '2026-07-18T22:00:00',
                is_all_day: false,
                recurrence_frequency: 'none',
                recurrence_interval: 1,
                recurrence_until: null,
                subscription_id: null,
                color: '#F97316',
                family_member_ids: [],
                linked_budget_entry_id: null,
                linked_recurring_expense_id: null,
            },
        ];

        const plan = planRetroactiveSmartParse(existingRows, MERKLE_FAMILY, { deduplicate: true });
        expect(plan.totalScanned).toBe(5);
        expect(plan.deleteIds).toEqual(['apt-2-dup']);
        expect(plan.updates).toHaveLength(3);
        expect(plan.sharedEvents).toBe(1);
        expect(plan.unmatchedEvents).toBe(1);

        // Verify transactional execution against a fake PoolClient
        const rows = existingRows.map((r) => ({ ...r, family_member_ids: [...r.family_member_ids] }));
        let subsEnabled = 0;
        const fakeClient: any = {
            query: async (sql: string, params: any[] = []) => {
                const normalized = sql.replace(/\s+/g, ' ').trim();
                if (normalized.startsWith('SELECT id, title, description')) {
                    return { rows: rows.map((r) => ({ ...r })) };
                }
                if (normalized.startsWith('DELETE FROM appointments WHERE user_id = $1 AND id = ANY($2::uuid[])')) {
                    const toDelete = new Set<string>(params[1]);
                    for (let i = rows.length - 1; i >= 0; i--) {
                        if (toDelete.has(rows[i].id)) rows.splice(i, 1);
                    }
                    return { rowCount: toDelete.size, rows: [] };
                }
                if (normalized.startsWith('UPDATE appointments SET color = $1, family_member_ids = $2::jsonb')) {
                    const row = rows.find((r) => r.id === params[2]);
                    if (row) {
                        row.color = params[0];
                        row.family_member_ids = JSON.parse(params[1]);
                    }
                    return { rowCount: row ? 1 : 0, rows: [] };
                }
                if (normalized.startsWith('UPDATE calendar_subscriptions SET match_members = true')) {
                    subsEnabled = 1;
                    return { rowCount: 1, rows: [{ id: 'sub-1' }] };
                }
                throw new Error(`Unexpected SQL in retroactive test: ${normalized}`);
            },
        };

        const { result } = await applyRetroactiveSmartParse(fakeClient, {
            userId: 'user-1',
            people: MERKLE_FAMILY,
            deduplicate: true,
            enableSubscriptions: true,
        });

        expect(result.scanned).toBe(5);
        expect(result.updated).toBe(3);
        expect(result.unchanged).toBe(1);
        expect(result.duplicatesRemoved).toBe(1);
        expect(result.subscriptionsEnabled).toBe(1);
        expect(subsEnabled).toBe(1);
        expect(rows).toHaveLength(4);

        expect(rows.find((r) => r.id === 'apt-1')).toMatchObject({ color: '#16A34A', family_member_ids: ['allen'] });
        expect(rows.find((r) => r.id === 'apt-2')).toMatchObject({ color: '#DC2626', family_member_ids: ['rachel', 'kayleigh'] });
        expect(rows.find((r) => r.id === 'apt-3')).toMatchObject({ color: '#2563EB', family_member_ids: ['chad'] });
        expect(rows.find((r) => r.id === 'apt-4')).toMatchObject({ color: '#F97316', family_member_ids: [] });
    });
});
