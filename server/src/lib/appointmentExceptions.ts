import { query } from '../db';

// Read exceptions before selecting series. A replacement can land before the
// first occurrence or after the last, even if the series itself is out of range.
export const appointmentExceptionsInRange = async (
    from: string,
    to: string,
    scope: { userId: string } | 'reminders'
) => {
    const params = [from.slice(0, 10), to.slice(0, 10)];
    if (scope !== 'reminders') params.push(scope.userId);
    const condition = scope === 'reminders'
        ? "(cardinality(a.reminder_minutes) > 0 OR e.override_data ? 'reminder_minutes')"
        : 'a.user_id = $3';

    // Include both the original day (to suppress it) and the replacement
    // (to display it). Compare ISO date prefixes rather than casting arbitrary
    // JSON to timestamps. Expansion checks the precise times, including an
    // inherited duration that may carry a moved start into the next day.
    const { rows } = await query(
        `SELECT e.appointment_id, e.occurrence_date, e.exception_type, e.override_data
         FROM appointment_recurrence_exceptions e
         JOIN appointments a ON a.id = e.appointment_id
         WHERE a.recurrence_frequency <> 'none' AND ${condition}
           AND (
               e.occurrence_date BETWEEN $1::date - GREATEST(0, a.end_time::date - a.start_time::date) AND $2::date
               OR (
                   e.exception_type = 'override'
                   AND COALESCE(left(e.override_data->>'start_time', 10), to_char(e.occurrence_date, 'YYYY-MM-DD'))
                       <= to_char($2::date, 'YYYY-MM-DD')
                   AND GREATEST(left(e.override_data->>'start_time', 10), left(e.override_data->>'end_time', 10))
                       >= to_char($1::date - GREATEST(0, a.end_time::date - a.start_time::date) - 1, 'YYYY-MM-DD')
               )
           )`,
        params
    );

    const exceptions = new Map<string, Map<string, any>>();
    for (const row of rows) {
        const id = String(row.appointment_id);
        if (!exceptions.has(id)) exceptions.set(id, new Map());
        exceptions.get(id)!.set(String(row.occurrence_date).slice(0, 10), row);
    }
    return exceptions;
};
