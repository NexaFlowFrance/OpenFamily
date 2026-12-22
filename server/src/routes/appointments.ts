import { birthdayAppointments, isBirthdayId } from '../lib/birthdays';
import { Router } from 'express';
import { query } from '../db';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { toNullIfEmpty } from '../lib/normalize';
import { broadcast } from '../lib/broadcaster';
import { familyTimeZone, instantInZone } from '../lib/timeZone';
import {
    RecurrenceFrequency,
    normalizeRecurrenceFrequency,
    normalizeRecurrenceInterval,
    parseNaiveDateTime,
    formatNaiveDateTime,
    formatDateOnly,
    expandRecurringAppointments,
    normalizeRecurrenceWeekdays,
} from '../lib/appointmentRecurrence';
import { mergeMemberIds, rowSignature } from '../lib/calendarMatching';
import { normalizeReminderMinutes, applyLegacyReminderFlags, legacyReminderFlags } from '../lib/reminders';

// Events copied from a followed calendar (Google, Outlook...) are refreshed
// from their source: only who takes part, the reminders and the notes are
// kept locally. Any other change would be overwritten at the next refresh.
const SUBSCRIBED_EDITABLE_FIELDS = ['family_member_ids', 'reminder_minutes', 'reminder_30min', 'reminder_1hour', 'notes'];
const subscribedEventRefusal = { success: false, error: 'SUBSCRIBED_EVENT' };


const router = Router();
router.use(authMiddleware);

const normalizeAppointmentColor = (value: unknown): string => {
    if (typeof value !== 'string') return '#DC4A60';

    const normalized = value.trim().toUpperCase();
    return /^#[0-9A-F]{6}$/.test(normalized) ? normalized : '#DC4A60';
};

const ensureMembersBelongToUser = async (memberIds: string[], userId: string) => {
    for (const memberId of memberIds) {
        const member = await query(
            'SELECT id FROM family_members WHERE id = $1 AND user_id = $2',
            [memberId, userId]
        );
        if (member.rows.length === 0) {
            throw new Error('INVALID_MEMBER');
        }
    }
};

/** A stored wall-clock time as the instant it is in the family's zone, in ISO 8601 (UTC). */
const instantIso = (naive: unknown, zone: string): string | null => {
    if (typeof naive !== 'string') return null;
    const instant = instantInZone(naive, zone);
    return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
};

const enrichAppointmentsWithMembers = async (appointments: any[], userId: string) => {
    if (appointments.length === 0) return appointments;
    const zone = await familyTimeZone(userId);
    const membersResult = await query(
        'SELECT id, name, color FROM family_members WHERE user_id = $1',
        [userId]
    );
    const membersById = new Map(membersResult.rows.map((m: any) => [m.id, m]));
    const subscriptionNames = new Map<string, string>();
    if (appointments.some((apt) => apt.subscription_id)) {
        const subs = await query('SELECT id, name FROM calendar_subscriptions WHERE user_id = $1', [userId]);
        for (const sub of subs.rows) subscriptionNames.set(String(sub.id), sub.name);
    }
    return appointments.map((apt) => {
        const familyMemberIds: string[] = Array.isArray(apt.family_member_ids) ? apt.family_member_ids : [];
        const { external_hash: _hash, ...rest } = apt;
        return {
            ...rest,
            reminder_minutes: normalizeReminderMinutes(apt.reminder_minutes),
            subscription_name: apt.subscription_id ? subscriptionNames.get(String(apt.subscription_id)) ?? null : null,
            family_member_ids: familyMemberIds,
            family_members_data: familyMemberIds.map((id) => membersById.get(id)).filter(Boolean),
            // start_time and end_time stay what the family typed, with no zone.
            // The same moments as instants, for a program that does not live in
            // the family's zone (lib/timeZone).
            start_at: instantIso(apt.start_time, zone),
            end_at: instantIso(apt.end_time, zone),
        };
    });
};

// The same event in two followed calendars (two homes sharing one event, or a
// feed listing it twice) is shown once, for the people of all its copies.
// Nothing is deleted: unfollowing one calendar leaves the other copy. Only
// followed events are folded, never one written in OpenFamily.
const mergeFollowedTwins = (rows: any[]): any[] => {
    const first = new Map<string, any>();
    const kept: any[] = [];
    for (const row of rows) {
        if (!row.subscription_id) { kept.push(row); continue; }
        const key = rowSignature(row);
        const twin = first.get(key);
        if (!twin) { first.set(key, row); kept.push(row); continue; }
        const ids = Array.isArray(row.family_member_ids) ? row.family_member_ids : [];
        twin.family_member_ids = mergeMemberIds(Array.isArray(twin.family_member_ids) ? twin.family_member_ids : [], ids);
    }
    return kept;
};

// The family's appointments with their members. Given a range, recurring
// appointments are expanded into the occurrences that fall inside it. Shared
// by the route below and by the display page (lib/displaySnapshot.ts).
export const listAppointments = async (userId: string, start_date?: unknown, end_date?: unknown): Promise<any[]> => {
    let queryText = 'SELECT * FROM appointments WHERE user_id = $1';
    const params: any[] = [userId];

    const nonRecurringConditions: string[] = [];
    const recurringConditions: string[] = [];

    if (start_date) {
        params.push(start_date);
        const parameter = `$${params.length}`;

        nonRecurringConditions.push(
            `COALESCE(end_time, start_time) >= ${parameter}`
        );
        recurringConditions.push(
            `(recurrence_until IS NULL OR recurrence_until >= (${parameter})::date)`
        );
    }

    if (end_date) {
        params.push(end_date);
        const parameter = `$${params.length}`;

        nonRecurringConditions.push(`start_time <= ${parameter}`);
        recurringConditions.push(`start_time <= ${parameter}`);
    }

    if (nonRecurringConditions.length > 0) {
        queryText += ` AND (
            (
                recurrence_frequency = 'none'
                AND ${nonRecurringConditions.join(' AND ')}
            )
            OR
            (
                recurrence_frequency <> 'none'
                AND ${recurringConditions.join(' AND ')}
            )
        )`;
    }

    queryText += ' ORDER BY start_time ASC';

    const result = await query(queryText, params);
    result.rows = mergeFollowedTwins(result.rows);

    const exceptionsByAppointment = new Map<string, Map<string, any>>();

    if (start_date && end_date && result.rows.length > 0) {
        const recurringIds = result.rows
            .filter((row: any) => row.recurrence_frequency !== 'none')
            .map((row: any) => row.id);

        if (recurringIds.length > 0) {
            const exceptionResult = await query(
                `SELECT appointment_id, occurrence_date, exception_type, override_data
                 FROM appointment_recurrence_exceptions
                 WHERE appointment_id = ANY($1::uuid[])
                   AND occurrence_date BETWEEN ($2)::date AND ($3)::date`,
                [
                    recurringIds,
                    String(start_date).slice(0, 10),
                    String(end_date).slice(0, 10),
                ]
            );

            for (const exception of exceptionResult.rows) {
                const appointmentId = String(exception.appointment_id);
                const occurrenceDate = String(exception.occurrence_date).slice(0, 10);

                if (!exceptionsByAppointment.has(appointmentId)) {
                    exceptionsByAppointment.set(appointmentId, new Map());
                }

                exceptionsByAppointment
                    .get(appointmentId)!
                    .set(occurrenceDate, exception);
            }
        }
    }

    const rows =
        start_date && end_date
            ? expandRecurringAppointments(
                result.rows,
                String(start_date),
                String(end_date),
                exceptionsByAppointment
            )
            : result.rows;

    const listed = await enrichAppointmentsWithMembers(rows, userId);
    if (!start_date || !end_date) return listed;

    // Asked with a range, the list also carries the birthdays that fall in it,
    // worked out from the dates of birth on the Family page (lib/birthdays).
    const birthdays = await enrichAppointmentsWithMembers(
        await birthdayAppointments(userId, String(start_date), String(end_date)),
        userId,
    );
    if (birthdays.length === 0) return listed;
    return [...listed, ...birthdays].sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)));
};

// A birthday is not stored: there is nothing to change or delete under its id.
// The date of birth is changed on the Family page.
export const birthdayRefusal = {
    success: false,
    error: 'birthday_read_only',
    message: "A birthday comes from the family member's date of birth. Change it on the Family page.",
};
router.param('id', (req, res, next, id) => {
    if (isBirthdayId(id)) return res.status(409).json(birthdayRefusal);
    return next();
});

// Get all appointments
router.get('/', async (req: AuthRequest, res) => {
    try {
        const { start_date, end_date } = req.query;
        res.json({ success: true, data: await listAppointments(req.userId!, start_date, end_date) });
    } catch (error) {
        console.error('Get appointments error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Create appointment
router.post('/', async (req: AuthRequest, res) => {
    try {
        const {
            title,
            description,
            start_time,
            end_time,
            location,
            family_member_ids,
            reminder_minutes,
            reminder_30min,
            reminder_1hour,
            notes,
            recurrence_frequency,
            recurrence_interval,
            recurrence_until,
            recurrence_weekdays,
            color,
            is_all_day,
        } = req.body;

        const reminderMinutes = reminder_minutes !== undefined
            ? normalizeReminderMinutes(reminder_minutes)
            : applyLegacyReminderFlags([], reminder_30min, reminder_1hour);
        const reminderFlags = legacyReminderFlags(reminderMinutes);

        const cleanedTitle = typeof title === 'string' ? title.trim() : '';
        const startTime = toNullIfEmpty(start_time);
        const recurrenceFrequency = normalizeRecurrenceFrequency(recurrence_frequency);
        const recurrenceInterval = recurrenceFrequency === 'none'
            ? 1
            : normalizeRecurrenceInterval(recurrence_interval);
        const recurrenceUntil = recurrenceFrequency === 'none'
            ? null
            : toNullIfEmpty(recurrence_until);

        if (!cleanedTitle || !startTime) {
            return res.status(400).json({ success: false, error: 'Title and start_time are required' });
        }

        if (recurrenceUntil) {
            const startDate = String(startTime).slice(0, 10);
            if (String(recurrenceUntil).slice(0, 10) < startDate) {
                return res.status(400).json({
                    success: false,
                    error: 'recurrence_until cannot be before start_time',
                });
            }
        }

        const memberIds: string[] = Array.isArray(family_member_ids)
            ? family_member_ids.filter((id: any) => typeof id === 'string' && id.trim())
            : [];
        await ensureMembersBelongToUser(memberIds, req.userId!);

        const result = await query(
            `INSERT INTO appointments (
                user_id, title, description, start_time, end_time, location,
                family_member_ids, reminder_30min, reminder_1hour, notes,
                recurrence_frequency, recurrence_interval, recurrence_until, color,
                is_all_day, reminder_minutes, recurrence_weekdays
            )
            VALUES (
                $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10,
                $11, $12, $13, $14, $15, $16::integer[], $17::integer[]
            ) RETURNING *`,
            [
                req.userId,
                cleanedTitle,
                toNullIfEmpty(description),
                startTime,
                toNullIfEmpty(end_time),
                toNullIfEmpty(location),
                JSON.stringify(memberIds),
                reminderFlags.reminder_30min,
                reminderFlags.reminder_1hour,
                toNullIfEmpty(notes),
                recurrenceFrequency,
                recurrenceInterval,
                recurrenceUntil,
                normalizeAppointmentColor(color),
                Boolean(is_all_day),
                reminderMinutes,
                // Chosen weekdays only mean something for a weekly series.
                recurrenceFrequency === 'weekly' ? normalizeRecurrenceWeekdays(recurrence_weekdays) : null,
            ]
        );

        const [enriched] = await enrichAppointmentsWithMembers([result.rows[0]], req.userId!);
        broadcast(req.userId!, { type: 'update', entity: 'appointments', action: 'created' });
        res.json({ success: true, data: enriched });
    } catch (error) {
        if (error instanceof Error && error.message === 'INVALID_MEMBER') {
            return res.status(400).json({ success: false, error: 'Family member not found' });
        }

        console.error('Create appointment error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Update appointment
router.put('/:id', async (req: AuthRequest, res) => {
    try {
        const { id } = req.params;
        const currentResult = await query(
            'SELECT subscription_id, reminder_minutes FROM appointments WHERE id = $1 AND user_id = $2',
            [id, req.userId]
        );
        if (currentResult.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Appointment not found' });
        }
        const current = currentResult.rows[0];
        const body: Record<string, any> = current.subscription_id
            ? Object.fromEntries(Object.entries(req.body ?? {}).filter(([key]) => SUBSCRIBED_EDITABLE_FIELDS.includes(key)))
            : req.body ?? {};
        const {
            title,
            description,
            start_time,
            end_time,
            location,
            family_member_ids,
            reminder_minutes,
            reminder_30min,
            reminder_1hour,
            notes,
            recurrence_frequency,
            recurrence_interval,
            recurrence_until,
            recurrence_weekdays,
            color,
            is_all_day,
        } = body;

        const updates: string[] = [];
        const values: any[] = [];

        const pushUpdate = (field: string, value: any) => {
            values.push(value);
            updates.push(`${field} = $${values.length}`);
        };

        if (title !== undefined) {
            const cleanedTitle = typeof title === 'string' ? title.trim() : '';
            if (!cleanedTitle) {
                return res.status(400).json({ success: false, error: 'Title cannot be empty' });
            }
            pushUpdate('title', cleanedTitle);
        }

        if (description !== undefined) {
            pushUpdate('description', toNullIfEmpty(description));
        }

        if (start_time !== undefined) {
            const startTime = toNullIfEmpty(start_time);
            if (!startTime) {
                return res.status(400).json({ success: false, error: 'start_time cannot be empty' });
            }
            pushUpdate('start_time', startTime);
        }

        if (end_time !== undefined) {
            pushUpdate('end_time', toNullIfEmpty(end_time));
        }

        if (location !== undefined) {
            pushUpdate('location', toNullIfEmpty(location));
        }

        if (family_member_ids !== undefined) {
            const memberIds: string[] = Array.isArray(family_member_ids)
                ? family_member_ids.filter((mid: any) => typeof mid === 'string' && mid.trim())
                : [];
            await ensureMembersBelongToUser(memberIds, req.userId!);
            values.push(JSON.stringify(memberIds));
            updates.push(`family_member_ids = $${values.length}::jsonb`);
            // A refresh of a followed calendar no longer gives this event to the
            // people it names (lib/calendarSources).
            if (current.subscription_id) updates.push('members_set_by_hand = true');
        }

        if (reminder_minutes !== undefined || reminder_30min !== undefined || reminder_1hour !== undefined) {
            const minutes = reminder_minutes !== undefined
                ? normalizeReminderMinutes(reminder_minutes)
                : applyLegacyReminderFlags(normalizeReminderMinutes(current.reminder_minutes), reminder_30min, reminder_1hour);
            const flags = legacyReminderFlags(minutes);
            values.push(minutes);
            updates.push(`reminder_minutes = $${values.length}::integer[]`);
            pushUpdate('reminder_30min', flags.reminder_30min);
            pushUpdate('reminder_1hour', flags.reminder_1hour);
        }

        if (notes !== undefined) {
            pushUpdate('notes', toNullIfEmpty(notes));
        }

        if (is_all_day !== undefined) {
            pushUpdate('is_all_day', Boolean(is_all_day));
        }

        if (color !== undefined) {
            pushUpdate('color', normalizeAppointmentColor(color));
        }

        if (recurrence_frequency !== undefined) {
            const frequency = normalizeRecurrenceFrequency(recurrence_frequency);
            pushUpdate('recurrence_frequency', frequency);

            if (frequency === 'none') {
                pushUpdate('recurrence_interval', 1);
                pushUpdate('recurrence_until', null);
            }
            // Weekdays belong to a weekly series: any other frequency drops them.
            if (frequency !== 'weekly') {
                pushUpdate('recurrence_weekdays', null);
            }
        }

        if (recurrence_weekdays !== undefined && (recurrence_frequency === undefined || recurrence_frequency === 'weekly')) {
            pushUpdate('recurrence_weekdays', normalizeRecurrenceWeekdays(recurrence_weekdays));
        }

        if (recurrence_interval !== undefined && recurrence_frequency !== 'none') {
            pushUpdate('recurrence_interval', normalizeRecurrenceInterval(recurrence_interval));
        }

        if (recurrence_until !== undefined && recurrence_frequency !== 'none') {
            pushUpdate('recurrence_until', toNullIfEmpty(recurrence_until));
        }

        if (updates.length === 0) {
            return res.status(400).json({ success: false, error: 'No fields to update' });
        }

        const result = await query(
            `UPDATE appointments
       SET ${updates.join(', ')}
       WHERE id = $${values.length + 1} AND user_id = $${values.length + 2}
       RETURNING *`,
            [...values, id, req.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Appointment not found' });
        }

        const [enriched] = await enrichAppointmentsWithMembers([result.rows[0]], req.userId!);
        broadcast(req.userId!, { type: 'update', entity: 'appointments', action: 'updated' });
        res.json({ success: true, data: enriched });
    } catch (error) {
        if (error instanceof Error && error.message === 'INVALID_MEMBER') {
            return res.status(400).json({ success: false, error: 'Family member not found' });
        }

        console.error('Update appointment error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Update one occurrence from a recurring appointment
router.put('/:id/occurrences/:date', async (req: AuthRequest, res) => {
    try {
        const { id, date } = req.params;

        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ success: false, error: 'Invalid occurrence date' });
        }

        const appointmentResult = await query(
            `SELECT *
             FROM appointments
             WHERE id = $1 AND user_id = $2`,
            [id, req.userId]
        );

        if (appointmentResult.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Appointment not found' });
        }

        const appointment = appointmentResult.rows[0];

        if (appointment.subscription_id) {
            return res.status(409).json(subscribedEventRefusal);
        }

        if (appointment.recurrence_frequency === 'none') {
            return res.status(400).json({
                success: false,
                error: 'Appointment is not recurring',
            });
        }

        const allowedFields = [
            'title',
            'description',
            'start_time',
            'end_time',
            'location',
            'family_member_ids',
            'reminder_30min',
            'reminder_1hour',
            'reminder_minutes',
            'notes',
            'color',
            'is_all_day',
        ];

        const overrideData: Record<string, any> = {};

        for (const field of allowedFields) {
            if (req.body[field] !== undefined) {
                overrideData[field] = req.body[field];
            }
        }
        if (overrideData.reminder_minutes !== undefined) {
            overrideData.reminder_minutes = normalizeReminderMinutes(overrideData.reminder_minutes);
        }

        if (overrideData.title !== undefined) {
            const cleanedTitle =
                typeof overrideData.title === 'string'
                    ? overrideData.title.trim()
                    : '';

            if (!cleanedTitle) {
                return res.status(400).json({
                    success: false,
                    error: 'Title cannot be empty',
                });
            }

            overrideData.title = cleanedTitle;
        }

        if (overrideData.color !== undefined) {
            overrideData.color = normalizeAppointmentColor(overrideData.color);
        }

        if (overrideData.family_member_ids !== undefined) {
            const memberIds: string[] = Array.isArray(overrideData.family_member_ids)
                ? overrideData.family_member_ids.filter(
                    (memberId: any) =>
                        typeof memberId === 'string' && memberId.trim()
                )
                : [];

            await ensureMembersBelongToUser(memberIds, req.userId!);
            overrideData.family_member_ids = memberIds;
        }

        await query(
            `INSERT INTO appointment_recurrence_exceptions
                (appointment_id, occurrence_date, exception_type, override_data)
             VALUES ($1, $2::date, 'override', $3::jsonb)
             ON CONFLICT (appointment_id, occurrence_date)
             DO UPDATE SET
                exception_type = 'override',
                override_data = EXCLUDED.override_data`,
            [id, date, JSON.stringify(overrideData)]
        );

        broadcast(req.userId!, {
            type: 'update',
            entity: 'appointments',
            action: 'updated',
        });

        res.json({
            success: true,
            message: 'Appointment occurrence updated',
        });
    } catch (error) {
        if (error instanceof Error && error.message === 'INVALID_MEMBER') {
            return res.status(400).json({
                success: false,
                error: 'Family member not found',
            });
        }

        console.error('Update appointment occurrence error:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error',
        });
    }
});

// Delete one occurrence from a recurring appointment
router.delete('/:id/occurrences/:date', async (req: AuthRequest, res) => {
    try {
        const { id, date } = req.params;

        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ success: false, error: 'Invalid occurrence date' });
        }

        const appointmentResult = await query(
            `SELECT id, recurrence_frequency, subscription_id
             FROM appointments
             WHERE id = $1 AND user_id = $2`,
            [id, req.userId]
        );

        if (appointmentResult.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Appointment not found' });
        }

        if (appointmentResult.rows[0].subscription_id) {
            return res.status(409).json(subscribedEventRefusal);
        }

        if (appointmentResult.rows[0].recurrence_frequency === 'none') {
            return res.status(400).json({
                success: false,
                error: 'Appointment is not recurring',
            });
        }

        await query(
            `INSERT INTO appointment_recurrence_exceptions
                (appointment_id, occurrence_date, exception_type, override_data)
             VALUES ($1, $2::date, 'skip', NULL)
             ON CONFLICT (appointment_id, occurrence_date)
             DO UPDATE SET
                exception_type = 'skip',
                override_data = NULL`,
            [id, date]
        );

        broadcast(req.userId!, {
            type: 'update',
            entity: 'appointments',
            action: 'updated',
        });

        res.json({
            success: true,
            message: 'Appointment occurrence deleted',
        });
    } catch (error) {
        console.error('Delete appointment occurrence error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Delete appointment
router.delete('/:id', async (req: AuthRequest, res) => {
    try {
        const { id } = req.params;

        const subscribed = await query(
            'SELECT 1 FROM appointments WHERE id = $1 AND user_id = $2 AND subscription_id IS NOT NULL',
            [id, req.userId]
        );
        if (subscribed.rows.length > 0) {
            return res.status(409).json(subscribedEventRefusal);
        }

        const result = await query(
            'DELETE FROM appointments WHERE id = $1 AND user_id = $2 RETURNING id',
            [id, req.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Appointment not found' });
        }

        broadcast(req.userId!, { type: 'update', entity: 'appointments', action: 'deleted' });
        res.json({ success: true, message: 'Appointment deleted' });
    } catch (error) {
        console.error('Delete appointment error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

export default router;
