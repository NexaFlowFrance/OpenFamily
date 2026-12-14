import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CheckCircle } from 'lucide-react';
import { App as CapacitorApp } from '@capacitor/app';
import { Button } from '../ui';
import { useAuth } from '../../contexts/AuthContext';
import {
    openPhoneNotificationSettings, phoneNotificationState, turnOnPhoneNotifications, type PhoneNotificationState,
} from '../../lib/deviceNotifications';
import { getExactRemindersStatus, openExactRemindersSetting } from '../../lib/localNotifications';

// Notifications in the Android app, in Settings. Web push does not exist in
// the app: reminders are scheduled on the phone and the rest is checked in
// the background (lib/deviceNotifications.ts). This says which it is, and
// leads to Android's settings when the app is not allowed to notify.
const PhoneNotifications: React.FC = () => {
    const { t } = useTranslation('settings');
    const { user } = useAuth();
    const [state, setState] = useState<PhoneNotificationState | null>(null);
    const [exact, setExact] = useState<'granted' | 'denied' | null>(null);

    const refresh = () => {
        void phoneNotificationState().then(setState);
        void getExactRemindersStatus().then(setExact);
    };

    useEffect(() => {
        refresh();
        // Back from Android's settings: read the answer again.
        let remove: (() => void) | undefined;
        void CapacitorApp.addListener('resume', refresh).then((handle) => { remove = () => void handle.remove(); }).catch(() => undefined);
        return () => remove?.();
    }, []);

    if (state === null) return null;

    if (state === 'on') {
        return (
            <>
                <p className="mt-2 flex items-start gap-1.5 text-micro text-green-600 dark:text-green-400">
                    <CheckCircle className="mt-px h-4 w-4 shrink-0" />
                    {t('notif.phoneOn')}
                </p>
                {exact === 'denied' && (
                    <div className="mt-3 rounded-input border border-border bg-surface-2 p-3">
                        <p className="text-micro text-muted-foreground">{t('notif.exactHint')}</p>
                        <Button type="button" variant="secondary" size="sm" className="mt-2" onClick={() => void openExactRemindersSetting()}>
                            {t('notif.exactAction')}
                        </Button>
                    </div>
                )}
            </>
        );
    }

    return (
        <>
            <p className="mt-2 flex items-start gap-1.5 text-micro text-muted-foreground">
                <AlertCircle className="mt-px h-4 w-4 shrink-0" />
                {state === 'blocked' ? t('notif.phoneBlocked') : t('notif.phoneOff')}
            </p>
            <Button
                type="button"
                className="mt-4"
                onClick={() => {
                    if (state === 'blocked') void openPhoneNotificationSettings();
                    else if (user?.id) void turnOnPhoneNotifications(user.id).then((next) => next && setState(next));
                }}
            >
                {state === 'blocked' ? t('notif.phoneOpenSettings') : t('notif.enable')}
            </Button>
        </>
    );
};

export default PhoneNotifications;
