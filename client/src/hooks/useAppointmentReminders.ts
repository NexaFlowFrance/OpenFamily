import { useEffect } from 'react';
import { useWebSocketUpdates } from './useWebSocketUpdates';
import { syncAppointmentReminders } from '../lib/localNotifications';

/**
 * Keeps the device's scheduled appointment reminders in sync (native only).
 *
 * Runs once the user is authenticated, then again whenever any family member
 * changes an appointment - otherwise a reminder would keep firing for a slot
 * that was moved or cancelled from another device.
 *
 * No-op in the browser, where Web Push already covers reminders.
 */
export function useAppointmentReminders(enabled: boolean): void {
    useEffect(() => {
        if (!enabled) return;
        void syncAppointmentReminders();
    }, [enabled]);

    useWebSocketUpdates('appointments', () => {
        if (enabled) void syncAppointmentReminders();
    });
}
