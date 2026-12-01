import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api';

// What this account wants to be told about, in the app and by push on its
// devices. Today: a task given to it (#160). Each account chooses for itself.

interface Preferences { task_assigned: boolean }

const NotificationPreferences: React.FC = () => {
    const { t } = useTranslation('settings');
    const [prefs, setPrefs] = useState<Preferences | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let cancelled = false;
        api.get<{ success: boolean; data: Preferences }>('/api/auth/notification-preferences')
            .then((res) => { if (!cancelled) setPrefs(res.data); })
            .catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; };
    }, []);

    if (failed || !prefs) return null;

    const toggle = async (value: boolean) => {
        setPrefs({ ...prefs, task_assigned: value });
        try {
            const res = await api.put<{ success: boolean; data: Preferences }>('/api/auth/notification-preferences', { task_assigned: value });
            setPrefs(res.data);
        } catch {
            setPrefs({ ...prefs, task_assigned: !value });
        }
    };

    return (
        <div className="mt-4 border-t border-border pt-4">
            <p className="text-micro font-medium uppercase tracking-wide text-muted-foreground">{t('notifPrefs.title')}</p>
            <label className="mt-2 flex cursor-pointer items-start gap-2 text-caption text-foreground">
                <input
                    type="checkbox"
                    checked={prefs.task_assigned}
                    onChange={(e) => { void toggle(e.target.checked); }}
                    className="mt-0.5 h-4 w-4 shrink-0 rounded border-border"
                />
                <span>{t('notifPrefs.taskAssigned')}</span>
            </label>
        </div>
    );
};

export default NotificationPreferences;
