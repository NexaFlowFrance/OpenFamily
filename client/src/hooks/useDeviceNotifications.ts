import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { App as CapacitorApp } from '@capacitor/app';
import { startDeviceNotifications } from '../lib/deviceNotifications';
import { isNative } from '../lib/serverConfig';

/**
 * Keeps this phone checking for the signed-in account's notifications
 * (native only). Runs again on a change of account, of language (which
 * renames the notification channel in Android's settings), and when the app
 * comes back to the front, for someone who has just allowed notifications in
 * Android's settings.
 */
export function useDeviceNotifications(accountId: string | null): void {
    const { i18n } = useTranslation();
    useEffect(() => {
        if (!accountId) return;
        void startDeviceNotifications(accountId);
        if (!isNative()) return;
        let remove: (() => void) | undefined;
        let gone = false;
        void CapacitorApp.addListener('resume', () => void startDeviceNotifications(accountId))
            .then((handle) => {
                if (gone) void handle.remove();
                else remove = () => void handle.remove();
            })
            .catch(() => undefined);
        return () => {
            gone = true;
            remove?.();
        };
    }, [accountId, i18n.language]);
}
