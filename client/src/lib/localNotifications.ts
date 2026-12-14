// Appointment reminders on the device (native only).
//
// Why not Web Push here: the native build ships without a service worker
// (vite --mode native disables the PWA plugin) and an Android WebView exposes
// neither Notification nor PushManager, so navigator-based push can never fire
// inside the app. Reminders are known ahead of time, so the OS can hold them:
// no server round-trip, no Firebase, and they still fire with no connectivity.
//
// The browser/PWA keeps using Web Push (VAPID) exactly as before; everything
// below is a no-op off-native.
import { LocalNotifications } from '@capacitor/local-notifications';
import { api } from './api';
import { isNative } from './serverConfig';
import { intlLocale } from '../i18n/format';
import i18n from '../i18n';

/**
 * The app's one notification channel, shared with the background check of
 * DeviceNotificationsPlugin.java: one line in Android's settings.
 */
export const NOTIFICATION_CHANNEL = 'openfamily';

/**
 * Only schedule what is due within this many days: the OS caps how many
 * notifications can be pending. Appointments are read further ahead, since a
 * reminder can come up to four weeks before its appointment.
 */
const HORIZON_DAYS = 30;
const MAX_REMINDER_DAYS = 28;
/** Android refuses very large batches; well above a normal family's month. */
const MAX_SCHEDULED = 60;
/** All-day events have no start time: their reminders count back from 09:00. */
const ALL_DAY_REMINDER_HOUR = 9;

interface AppointmentRow {
    id: string;
    /** Set on each occurrence of a recurring appointment (they share id). */
    occurrence_id?: string;
    title: string;
    /** Naive local timestamp 'YYYY-MM-DDTHH:mm:ss' (see the pg parser server-side). */
    start_time: string;
    location?: string | null;
    is_all_day?: boolean;
    /** Minutes before the start, as the server stores them (1.8+). */
    reminder_minutes?: number[] | null;
    /** Older servers only send these two flags. */
    reminder_30min?: boolean;
    reminder_1hour?: boolean;
}

const reminderMinutesOf = (appt: AppointmentRow): number[] =>
    Array.isArray(appt.reminder_minutes)
        ? appt.reminder_minutes.filter((m) => Number.isInteger(m) && m >= 0)
        : [...(appt.reminder_30min ? [30] : []), ...(appt.reminder_1hour ? [60] : [])];

/**
 * Stable positive 32-bit id per occurrence and offset, so re-syncing replaces
 * the previous notification instead of duplicating it, and two occurrences of
 * a series no longer overwrite each other.
 */
const notificationId = (key: string, minutes: number): number => {
    const text = `${key}:${minutes}`;
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
        hash = (hash * 31 + text.charCodeAt(i)) | 0;
    }
    return (Math.abs(hash) % 2_000_000_000) + 1;
};

const pad = (n: number) => String(n).padStart(2, '0');
const toLocalDate = (naive: string): Date => {
    // 'YYYY-MM-DDTHH:mm:ss' has no timezone: parsing it with new Date() is
    // engine-dependent, so build it explicitly in the device's local time.
    const [datePart, timePart = '00:00:00'] = naive.split('T');
    const [y, m, d] = datePart.split('-').map(Number);
    const [hh, mm, ss] = timePart.split(':').map(Number);
    return new Date(y, (m || 1) - 1, d || 1, hh || 0, mm || 0, ss || 0);
};

const capitalize = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

/** "In 15 minutes", "Tomorrow", "Next week" in the interface language (same wording as the server). */
const describeLeadTime = (minutes: number): string => {
    const rtf = new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto' });
    if (minutes === 0) return capitalize(rtf.format(0, 'second'));
    if (minutes % (7 * 24 * 60) === 0) return capitalize(rtf.format(minutes / (7 * 24 * 60), 'week'));
    if (minutes % (24 * 60) === 0) return capitalize(rtf.format(minutes / (24 * 60), 'day'));
    if (minutes % 60 === 0) return capitalize(rtf.format(minutes / 60, 'hour'));
    return capitalize(rtf.format(minutes, 'minute'));
};

/** "Today", "Tomorrow": how far an all-day event's day is when the reminder fires. */
const describeDay = (day: Date, at: Date): string => {
    const days = Math.round(
        (Date.UTC(day.getFullYear(), day.getMonth(), day.getDate()) - Date.UTC(at.getFullYear(), at.getMonth(), at.getDate())) / 86400000
    );
    return capitalize(new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto' }).format(days, 'day'));
};

// The one request of this session. Shared, because the reminders and the
// background check both ask at start-up: the second caller waits for the
// answer to the dialog the first one opened.
let permissionRequest: Promise<boolean> | null = null;

/** Ask once per session; Android 13+ requires an explicit grant. */
export async function ensureNotificationPermission(): Promise<boolean> {
    if (!isNative()) return false;
    try {
        const current = await LocalNotifications.checkPermissions();
        if (current.display === 'granted') return true;
        if (permissionRequest) return await permissionRequest;
        if (current.display === 'denied') return false;
        permissionRequest = LocalNotifications.requestPermissions().then(
            (asked) => asked.display === 'granted',
            () => false
        );
        return await permissionRequest;
    } catch {
        return false;
    }
}

/**
 * Rebuild the device's pending reminders from the server's appointments.
 *
 * Cancels what we scheduled before rather than diffing: an appointment can be
 * moved, deleted or have its reminders changed, and a stale notification
 * firing for a cancelled appointment is worse than rescheduling a few entries.
 * Recurring appointments come back from the server one row per occurrence.
 */
export async function syncAppointmentReminders(): Promise<void> {
    if (!isNative()) return;
    if (!(await ensureNotificationPermission())) return;

    try {
        const now = new Date();
        const horizon = new Date(now.getTime() + HORIZON_DAYS * 24 * 60 * 60 * 1000);
        const end = new Date(horizon.getTime() + MAX_REMINDER_DAYS * 24 * 60 * 60 * 1000);
        const range = `start_date=${now.toISOString().slice(0, 10)}&end_date=${end.toISOString().slice(0, 10)}`;
        const res = await api.get<{ success: boolean; data: AppointmentRow[] }>(`/api/appointments?${range}`);
        if (!res.success) return;

        const pending = await LocalNotifications.getPending();
        if (pending.notifications.length > 0) {
            await LocalNotifications.cancel({ notifications: pending.notifications.map((n) => ({ id: n.id })) });
        }

        // Exact only once Android allows it. Asking for an exact alarm without
        // the right would open Android's "Alarms & reminders" screen at every
        // sync; Settings offers that screen instead (notif.exactHint).
        const exact = (await getExactRemindersStatus()) === 'granted';
        const candidates = [];
        for (const appt of res.data) {
            const start = toLocalDate(appt.start_time);
            const reference = appt.is_all_day
                ? new Date(start.getFullYear(), start.getMonth(), start.getDate(), ALL_DAY_REMINDER_HOUR, 0, 0)
                : start;
            for (const minutes of reminderMinutesOf(appt)) {
                const at = new Date(reference.getTime() - minutes * 60 * 1000);
                // Anything already past would fire immediately on Android.
                if (at.getTime() <= Date.now() || at.getTime() > horizon.getTime()) continue;

                const where = appt.location ? ` · ${appt.location}` : '';
                const body = appt.is_all_day
                    ? `${describeDay(start, at)}${where}`
                    : `${describeLeadTime(minutes)} · ${pad(start.getHours())}:${pad(start.getMinutes())}${where}`;
                candidates.push({
                    id: notificationId(appt.occurrence_id || appt.id, minutes),
                    title: `⏰ ${appt.title}`,
                    body,
                    schedule: { at, allowWhileIdle: true },
                    isExactNotification: exact,
                    channelId: NOTIFICATION_CHANNEL,
                    smallIcon: 'ic_stat_openfamily',
                    iconColor: '#DC4A60',
                    extra: { appointmentId: appt.id, url: '/calendar' },
                });
            }
        }

        // The nearest first when there are more than the OS accepts.
        candidates.sort((x, y) => x.schedule.at.getTime() - y.schedule.at.getTime());
        const toSchedule = candidates.slice(0, MAX_SCHEDULED);
        if (toSchedule.length > 0) {
            // A notification sent to a channel that does not exist yet is dropped.
            await LocalNotifications.createChannel({
                id: NOTIFICATION_CHANNEL,
                name: i18n.t('settings:notif.channelName'),
                description: i18n.t('settings:notif.channelDescription'),
                importance: 3,
            });
            await LocalNotifications.schedule({ notifications: toSchedule });
        }
    } catch {
        // Reminders are a convenience: never let a scheduling failure surface.
    }
}

/**
 * Whether the OS lets us fire reminders at the exact minute.
 *
 * Android 12+ batches alarms unless SCHEDULE_EXACT_ALARM is granted, and from
 * Android 13 the user has to grant it themselves in system settings. Returns
 * null off-native or when the check is unavailable, so callers can hide the UI
 * rather than show a setting that leads nowhere.
 */
export async function getExactRemindersStatus(): Promise<'granted' | 'denied' | null> {
    if (!isNative()) return null;
    try {
        const res = await LocalNotifications.checkExactNotificationSetting();
        return res.exact_alarm === 'granted' ? 'granted' : 'denied';
    } catch {
        return null;
    }
}

/** Open the system screen where the user can allow exact alarms. */
export async function openExactRemindersSetting(): Promise<void> {
    if (!isNative()) return;
    try {
        await LocalNotifications.changeExactNotificationSetting();
    } catch {
        /* the screen does not exist below Android 12 */
    }
}

/** Clear everything we scheduled (logout, or switching to another server). */
export async function clearAppointmentReminders(): Promise<void> {
    if (!isNative()) return;
    try {
        const pending = await LocalNotifications.getPending();
        if (pending.notifications.length > 0) {
            await LocalNotifications.cancel({ notifications: pending.notifications.map((n) => ({ id: n.id })) });
        }
    } catch {
        /* nothing to clean up */
    }
}
