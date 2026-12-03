import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api';
import { Button } from '../ui/Button';
import { cn } from '../../lib/utils';

// The calendars of the connected Nextcloud account (#118): which ones to
// import, and the family members their events are for. An idea of marianpaul.

interface Calendar { href: string; name: string; color: string | null; enabled: boolean; member_ids: string[] }
interface Member { id: string; name: string; color: string }

const NextcloudCalendarsPanel: React.FC = () => {
    const { t } = useTranslation(['integrations', 'common']);
    const [calendars, setCalendars] = useState<Calendar[] | null>(null);
    const [saved, setSaved] = useState<string>('');
    const [members, setMembers] = useState<Member[]>([]);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const [status, setStatus] = useState<'saved' | 'error' | null>(null);

    useEffect(() => {
        let cancelled = false;
        Promise.all([
            api.get<{ success: boolean; data: Calendar[] }>('/api/integrations/nextcloud/calendars'),
            api.get<{ success: boolean; data: Member[] }>('/api/family'),
        ])
            .then(([cals, family]) => {
                if (cancelled) return;
                setCalendars(cals.data);
                setSaved(JSON.stringify(cals.data));
                setMembers(family.data);
            })
            .catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; };
    }, []);

    const change = (href: string, next: (calendar: Calendar) => Calendar) => {
        setStatus(null);
        setCalendars((prev) => prev?.map((calendar) => (calendar.href === href ? next(calendar) : calendar)) ?? prev);
    };

    const save = async () => {
        if (!calendars) return;
        setSaving(true);
        setStatus(null);
        try {
            await api.put('/api/integrations/nextcloud/calendars', {
                calendars: calendars.map(({ href, enabled, member_ids }) => ({ href, enabled, member_ids })),
            });
            setSaved(JSON.stringify(calendars));
            setStatus('saved');
        } catch {
            setStatus('error');
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="border-t border-border bg-surface-2/40 px-5 py-4">
            <p className="text-caption font-semibold text-foreground">{t('integrations:nextcloudCalendars.title')}</p>
            <p className="mt-0.5 text-micro text-muted-foreground">{t('integrations:nextcloudCalendars.hint')}</p>

            {failed ? (
                <p className="mt-3 text-micro text-danger">{t('integrations:nextcloudCalendars.unreachable')}</p>
            ) : calendars === null ? (
                <p className="mt-3 text-micro text-muted-foreground">{t('common:states.loading')}</p>
            ) : calendars.length === 0 ? (
                <p className="mt-3 text-micro text-muted-foreground">{t('integrations:nextcloudCalendars.none')}</p>
            ) : (
                <>
                    <ul className="mt-3 space-y-2">
                        {calendars.map((calendar) => (
                            <li key={calendar.href} className="rounded-input border border-border bg-card px-3 py-2.5">
                                <label className="flex cursor-pointer items-center gap-2">
                                    <input
                                        type="checkbox"
                                        checked={calendar.enabled}
                                        onChange={(e) => change(calendar.href, (c) => ({ ...c, enabled: e.target.checked }))}
                                        className="h-4 w-4 shrink-0 rounded border-border"
                                    />
                                    <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: calendar.color || 'rgb(var(--muted-foreground))' }} />
                                    <span className={cn('min-w-0 flex-1 truncate text-caption', calendar.enabled ? 'text-foreground' : 'text-muted-foreground line-through')}>
                                        {calendar.name || calendar.href}
                                    </span>
                                </label>
                                {calendar.enabled && members.length > 0 && (
                                    <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-6">
                                        <span className="text-micro text-muted-foreground">{t('integrations:nextcloudCalendars.for')}</span>
                                        {members.map((member) => {
                                            const chosen = calendar.member_ids.includes(member.id);
                                            return (
                                                <button
                                                    key={member.id}
                                                    type="button"
                                                    role="checkbox"
                                                    aria-checked={chosen}
                                                    onClick={() => change(calendar.href, (c) => ({
                                                        ...c,
                                                        member_ids: chosen ? c.member_ids.filter((id) => id !== member.id) : [...c.member_ids, member.id],
                                                    }))}
                                                    className={cn(
                                                        'inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-pill border px-2.5 py-0.5 text-micro transition-colors',
                                                        chosen ? 'border-primary bg-primary-soft text-primary' : 'border-border bg-card text-foreground hover:border-border-strong',
                                                    )}
                                                >
                                                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: member.color }} />
                                                    {member.name}
                                                </button>
                                            );
                                        })}
                                    </div>
                                )}
                            </li>
                        ))}
                    </ul>
                    <div className="mt-3 flex flex-wrap items-center gap-3">
                        <Button type="button" size="sm" disabled={saving || JSON.stringify(calendars) === saved} onClick={() => { void save(); }}>
                            {t('common:actions.save')}
                        </Button>
                        {status === 'saved' && <span className="text-micro text-success" role="status">{t('integrations:nextcloudCalendars.saved')}</span>}
                        {status === 'error' && <span className="text-micro text-danger" role="alert">{t('integrations:nextcloudCalendars.error')}</span>}
                    </div>
                </>
            )}
        </div>
    );
};

export default NextcloudCalendarsPanel;
