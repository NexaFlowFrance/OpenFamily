// A task's due date is a bare day ("2026-12-16") or a day and a time
// ("2026-12-16T19:00:00"), as the server stores it in one timestamp column.
// Midnight means "no time": a task is due that day, by the end of it.

/** The time part of a due date ("19:00"), or '' when it has none. */
export function dueTime(due: string | null | undefined): string {
    const match = /[T ](\d{2}:\d{2})/.exec(due ?? '');
    return match && match[1] !== '00:00' ? match[1] : '';
}

/** The day part of a due date ("2026-12-16"), read without a time zone. */
export function dueDay(due: string | null | undefined): string {
    return (due ?? '').slice(0, 10);
}

/** What the form sends: the day alone, or the day and its time. */
export function joinDue(day: string, time: string): string {
    if (!day) return '';
    return time ? `${day}T${time}` : day;
}

/** The moment a task becomes late: its time, or the end of its day. */
export function dueMoment(due: string): Date {
    const [year, month, day] = dueDay(due).split('-').map(Number);
    const time = dueTime(due);
    if (!time) return new Date(year, month - 1, day, 23, 59, 59);
    const [hours, minutes] = time.split(':').map(Number);
    return new Date(year, month - 1, day, hours, minutes);
}
