/**
 * Recurring appointments: occurrences are computed from the series (start,
 * frequency, interval, until) and its per-date exceptions, never stored.
 * Shared by the appointments API and the reminder scheduler.
 *
 * Times are naive local wall-clock strings ('YYYY-MM-DDTHH:mm:ss'); they are
 * handled as UTC Date objects internally only so that no timezone or DST rule
 * can shift them.
 */

export type RecurrenceFrequency = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';

export const VALID_RECURRENCE_FREQUENCIES = new Set<RecurrenceFrequency>([
    'none',
    'daily',
    'weekly',
    'monthly',
    'yearly',
]);

export const normalizeRecurrenceFrequency = (value: unknown): RecurrenceFrequency => {
    if (typeof value !== 'string') return 'none';

    const normalized = value.trim().toLowerCase() as RecurrenceFrequency;
    return VALID_RECURRENCE_FREQUENCIES.has(normalized) ? normalized : 'none';
};

export const normalizeRecurrenceInterval = (value: unknown): number => {
    const interval = Number(value);
    if (!Number.isInteger(interval) || interval < 1 || interval > 365) {
        return 1;
    }
    return interval;
};

/**
 * The weekdays of a weekly series (ISO: Monday = 1 ... Sunday = 7), sorted and
 * each once. Null when the series simply repeats on the weekday it starts on.
 */
export const normalizeRecurrenceWeekdays = (value: unknown): number[] | null => {
    if (!Array.isArray(value)) return null;
    const days = [...new Set(value.map(Number).filter((day) => Number.isInteger(day) && day >= 1 && day <= 7))]
        .sort((a, b) => a - b);
    return days.length > 0 ? days : null;
};

/**
 * Where each weekday of a weekly series starts. Weeks run from Monday and are
 * counted from the week of the first occurrence, as calendars do (RFC 5545):
 * "every two weeks on Monday and Wednesday", starting on a Wednesday, is that
 * Wednesday, then the Monday and Wednesday two weeks later. A weekday that
 * comes before the start in its first week begins one interval later.
 */
export const weeklySeriesStarts = (base: Date, interval: number, weekdays: number[] | null): Date[] => {
    if (!weekdays) return [base];
    const baseWeekday = ((base.getUTCDay() + 6) % 7) + 1;
    return weekdays.map((weekday) => {
        const start = new Date(base.getTime());
        start.setUTCDate(start.getUTCDate() + (weekday - baseWeekday));
        if (start.getTime() < base.getTime()) start.setUTCDate(start.getUTCDate() + interval * 7);
        return start;
    });
};

export const parseNaiveDateTime = (value: string): Date | null => {
    const match = value.match(
        /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/
    );
    if (!match) return null;

    const [, year, month, day, hour, minute, second = '0'] = match;
    const date = new Date(Date.UTC(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second)
    ));

    return Number.isNaN(date.getTime()) ? null : date;
};

export const formatNaiveDateTime = (date: Date): string => {
    const pad = (value: number) => String(value).padStart(2, '0');

    return [
        date.getUTCFullYear(),
        '-',
        pad(date.getUTCMonth() + 1),
        '-',
        pad(date.getUTCDate()),
        'T',
        pad(date.getUTCHours()),
        ':',
        pad(date.getUTCMinutes()),
        ':',
        pad(date.getUTCSeconds()),
    ].join('');
};

export const formatDateOnly = (date: Date): string => {
    return formatNaiveDateTime(date).slice(0, 10);
};

export const getOccurrenceDate = (
    base: Date,
    frequency: RecurrenceFrequency,
    interval: number,
    occurrenceIndex: number
): Date | null => {
    if (occurrenceIndex === 0) {
        return new Date(base.getTime());
    }

    if (frequency === 'daily') {
        const date = new Date(base.getTime());
        date.setUTCDate(date.getUTCDate() + occurrenceIndex * interval);
        return date;
    }

    if (frequency === 'weekly') {
        const date = new Date(base.getTime());
        date.setUTCDate(date.getUTCDate() + occurrenceIndex * interval * 7);
        return date;
    }

    if (frequency === 'monthly') {
        const baseMonth = base.getUTCFullYear() * 12 + base.getUTCMonth();
        const targetMonth = baseMonth + occurrenceIndex * interval;
        const year = Math.floor(targetMonth / 12);
        const month = targetMonth % 12;
        const day = base.getUTCDate();

        const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

        // A monthly event on the 29th, 30th or 31st skips months that
        // do not contain that calendar date rather than silently moving it.
        if (day > daysInMonth) {
            return null;
        }

        return new Date(Date.UTC(
            year,
            month,
            day,
            base.getUTCHours(),
            base.getUTCMinutes(),
            base.getUTCSeconds()
        ));
    }

    if (frequency === 'yearly') {
        const year = base.getUTCFullYear() + occurrenceIndex * interval;
        const month = base.getUTCMonth();
        const day = base.getUTCDate();

        const date = new Date(Date.UTC(
            year,
            month,
            day,
            base.getUTCHours(),
            base.getUTCMinutes(),
            base.getUTCSeconds()
        ));

        // Feb 29 yearly events occur only in leap years.
        if (date.getUTCMonth() !== month || date.getUTCDate() !== day) {
            return null;
        }

        return date;
    }

    return null;
};

export const estimateOccurrenceIndex = (
    base: Date,
    target: Date,
    frequency: RecurrenceFrequency,
    interval: number
): number => {
    if (target.getTime() <= base.getTime()) return 0;

    if (frequency === 'daily' || frequency === 'weekly') {
        const days = Math.floor((target.getTime() - base.getTime()) / 86400000);
        const stepDays = frequency === 'weekly' ? interval * 7 : interval;
        return Math.max(0, Math.floor(days / stepDays) - 1);
    }

    if (frequency === 'monthly') {
        const months =
            (target.getUTCFullYear() - base.getUTCFullYear()) * 12 +
            (target.getUTCMonth() - base.getUTCMonth());

        return Math.max(0, Math.floor(months / interval) - 1);
    }

    if (frequency === 'yearly') {
        const years = target.getUTCFullYear() - base.getUTCFullYear();
        return Math.max(0, Math.floor(years / interval) - 1);
    }

    return 0;
};

// Iterate the original schedule. An exception is keyed by this date even when
// its replacement falls outside the series or the requested range.
function* scheduledStarts(appointment: any, base: Date, from: Date, to: Date): Generator<Date> {
    const frequency = normalizeRecurrenceFrequency(appointment.recurrence_frequency);
    const interval = normalizeRecurrenceInterval(appointment.recurrence_interval);
    const until = appointment.recurrence_until ? String(appointment.recurrence_until).slice(0, 10) : null;
    const seriesStarts = frequency === 'weekly'
        ? weeklySeriesStarts(base, interval, normalizeRecurrenceWeekdays(appointment.recurrence_weekdays))
        : [base];

    for (const seriesStart of seriesStarts) {
        let index = estimateOccurrenceIndex(seriesStart, from, frequency, interval);
        for (let safety = 0; safety < 10000; safety++, index++) {
            const start = getOccurrenceDate(seriesStart, frequency, interval, index);
            if (!start) continue; // A missing day in a short month or a non-leap year.
            if (start > to || (until && formatDateOnly(start) > until)) break;
            if (start >= from) yield start;
        }
    }
}

const durationOf = (appointment: any, base: Date): number => {
    const end = appointment.end_time ? parseNaiveDateTime(String(appointment.end_time)) : null;
    return end ? Math.max(0, end.getTime() - base.getTime()) : 0;
};

const occurrenceOf = (appointment: any, original: Date, duration: number, data: Record<string, unknown> = {}) => {
    const date = formatDateOnly(original);
    const start = typeof data.start_time === 'string' ? data.start_time : formatNaiveDateTime(original);
    const effectiveStart = parseNaiveDateTime(start) ?? original;
    return {
        ...appointment,
        ...data,
        id: appointment.id,
        series_id: appointment.id,
        occurrence_id: `${appointment.id}:${date}`,
        occurrence_date: date,
        is_recurring_occurrence: true,
        series_start_time: appointment.start_time,
        series_end_time: appointment.end_time,
        start_time: start,
        end_time: data.end_time !== undefined
            ? data.end_time
            : appointment.end_time ? formatNaiveDateTime(new Date(effectiveStart.getTime() + duration)) : null,
    };
};

// A series edit may leave exceptions for dates that no longer occur. Check
// the original day only, without walking the distance to the new date.
export const resolveAppointmentOverride = (appointment: any, date: string, data: Record<string, unknown> | null) => {
    const base = parseNaiveDateTime(String(appointment.start_time));
    const from = parseNaiveDateTime(`${date}T00:00:00`);
    const to = parseNaiveDateTime(`${date}T23:59:59`);
    if (!base || !from || !to) return null;
    const [original] = scheduledStarts(appointment, base, from, to);
    return original ? occurrenceOf(appointment, original, durationOf(appointment, base), data ?? {}) : null;
};

export const expandRecurringAppointments = (
    appointments: any[],
    rangeStartValue: string,
    rangeEndValue: string,
    exceptionsByAppointment: Map<string, Map<string, any>>
): any[] => {
    const rangeStart = parseNaiveDateTime(rangeStartValue);
    const rangeEnd = parseNaiveDateTime(rangeEndValue);
    if (!rangeStart || !rangeEnd) return appointments;

    const expanded: any[] = [];
    for (const appointment of appointments) {
        const base = parseNaiveDateTime(String(appointment.start_time));
        if (!base || normalizeRecurrenceFrequency(appointment.recurrence_frequency) === 'none') {
            expanded.push(appointment);
            continue;
        }

        const exceptions = exceptionsByAppointment.get(String(appointment.id));
        const duration = durationOf(appointment, base);
        const searchStart = new Date(rangeStart.getTime() - duration);
        for (const start of scheduledStarts(appointment, base, searchStart, rangeEnd)) {
            if (exceptions?.has(formatDateOnly(start))) continue;
            expanded.push(occurrenceOf(appointment, start, duration));
        }

        // Skips and replacements both suppress the original. Only a replacement
        // that overlaps the window at its effective time belongs in the result.
        if (!exceptions) continue;
        for (const [date, exception] of exceptions) {
            if (exception.exception_type !== 'override') continue;
            const item = resolveAppointmentOverride(appointment, date, exception.override_data);
            if (!item) continue;
            const start = parseNaiveDateTime(item.start_time);
            const end = item.end_time ? parseNaiveDateTime(String(item.end_time)) : start;
            if (start && end && start <= rangeEnd && end >= rangeStart) expanded.push(item);
        }
    }

    return expanded.sort((a, b) =>
        String(a.start_time).localeCompare(String(b.start_time))
    );
};
