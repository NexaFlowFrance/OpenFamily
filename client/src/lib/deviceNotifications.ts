// Notifications on the phone while the app is closed (native only).
//
// An Android WebView has no web push. The app gets a token of its own from
// the server (POST /api/notifications/devices) and hands it to the native
// side (android/.../DeviceNotificationsPlugin.java), which checks for new
// notifications in the background, about every 15 minutes, and shows them.
// Appointment reminders are scheduled on the phone instead, to the minute
// (localNotifications.ts). No third party is involved.
//
// Everything here is a no-op in the browser, where web push does the job.
import { registerPlugin } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import i18n from '../i18n';
import { api } from './api';
import { getServerUrl, isNative } from './serverConfig';
import { ensureNotificationPermission } from './localNotifications';

interface DeviceStatus {
    serverUrl: string | null;
    deviceId: string | null;
    accountId: string | null;
    /** Whether Android lets the app show notifications at all. */
    enabled: boolean;
}

interface ChannelTexts {
    channelName: string;
    channelDescription: string;
}

interface DeviceNotificationsPlugin {
    status(): Promise<DeviceStatus>;
    start(options: { serverUrl: string; token: string; deviceId: string; accountId: string } & ChannelTexts): Promise<void>;
    setChannel(options: ChannelTexts): Promise<void>;
    stop(): Promise<{ deviceId: string | null }>;
    checkNow(): Promise<void>;
    openSettings(): Promise<void>;
}

const DeviceNotifications = registerPlugin<DeviceNotificationsPlugin>('DeviceNotifications');

const channelTexts = (): ChannelTexts => ({
    channelName: i18n.t('settings:notif.channelName'),
    channelDescription: i18n.t('settings:notif.channelDescription'),
});

/**
 * Makes sure this phone checks for the account's notifications: registers it
 * with the server the first time, or again after a change of server or of
 * account. Quietly does nothing when notifications are not allowed, or when
 * the server is older than this feature.
 */
export function startDeviceNotifications(accountId: string): Promise<void> {
    return inTurn(() => setUp(accountId));
}

// Starts and stops run one after the other: two starts close together then
// register the phone once, and signing out cannot be overtaken by a start.
let queue: Promise<void> = Promise.resolve();
function inTurn(step: () => Promise<void>): Promise<void> {
    if (!isNative()) return Promise.resolve();
    const run = queue.then(step);
    queue = run.catch(() => undefined);
    return run;
}

async function setUp(accountId: string): Promise<void> {
    const serverUrl = getServerUrl();
    if (!serverUrl || !(await ensureNotificationPermission())) return;
    try {
        const current = await DeviceNotifications.status();
        if (current.deviceId && current.serverUrl === serverUrl && current.accountId === accountId) {
            // Already set up: the channel's name follows the language.
            await DeviceNotifications.setChannel(channelTexts());
            return;
        }
        const res = await api.post<{ success: boolean; data: { id: string; token: string } }>(
            '/api/notifications/devices',
            { name: 'Android' }
        );
        if (!res.success) return;
        await DeviceNotifications.start({
            serverUrl,
            token: res.data.token,
            deviceId: res.data.id,
            accountId,
            ...channelTexts(),
        });
    } catch {
        // A server without this feature, or offline: the next start tries again.
    }
}

/**
 * Signing out: the phone stops checking and the server forgets it. `token`
 * is the session's, taken before it is cleared.
 */
export function stopDeviceNotifications(token: string | null): Promise<void> {
    return inTurn(() => forget(token));
}

async function forget(token: string | null): Promise<void> {
    try {
        const { deviceId } = await DeviceNotifications.stop();
        const serverUrl = getServerUrl();
        if (deviceId && token && serverUrl) {
            await fetch(`${serverUrl}/api/notifications/devices/${encodeURIComponent(deviceId)}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${token}` },
            });
        }
    } catch {
        // Offline: the phone has forgotten its token, which is what matters.
    }
}

export type PhoneNotificationState = 'on' | 'off' | 'blocked';

/** Whether this phone shows notifications, for Settings. Null off-native. */
export async function phoneNotificationState(): Promise<PhoneNotificationState | null> {
    if (!isNative()) return null;
    try {
        const permission = await LocalNotifications.checkPermissions();
        if (permission.display === 'granted') return 'on';
        return permission.display === 'denied' ? 'blocked' : 'off';
    } catch {
        return null;
    }
}

/**
 * Asks Android for notifications, from a button. Once refused, Android does
 * not ask again: its settings screen for the app opens instead.
 */
export async function turnOnPhoneNotifications(accountId: string): Promise<PhoneNotificationState | null> {
    if (!isNative()) return null;
    try {
        const asked = await LocalNotifications.requestPermissions();
        if (asked.display !== 'granted') {
            await DeviceNotifications.openSettings();
            return 'blocked';
        }
        await startDeviceNotifications(accountId);
        return 'on';
    } catch {
        return null;
    }
}

export async function openPhoneNotificationSettings(): Promise<void> {
    if (!isNative()) return;
    try {
        await DeviceNotifications.openSettings();
    } catch {
        /* nothing to open */
    }
}

/** A tapped reminder opens its page. Registered once at boot. */
export async function initNotificationTaps(navigate: (path: string) => void): Promise<void> {
    if (!isNative()) return;
    try {
        await LocalNotifications.addListener('localNotificationActionPerformed', (action) => {
            const url = (action.notification.extra as { url?: unknown } | undefined)?.url;
            if (typeof url === 'string' && url.startsWith('/') && !url.startsWith('//')) navigate(url);
        });
    } catch {
        /* the plugin is missing: taps open the app where it was */
    }
}
