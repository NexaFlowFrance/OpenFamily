import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
    AlertCircle,
    Copy,
    Edit2,
    Link2,
    Loader2,
    RefreshCw,
    Sparkles,
    Trash2,
    Upload,
    X,
} from 'lucide-react';
import { Button, Input } from '../ui';
import { api } from '../../lib/api';
import { intlLocale } from '../../i18n/format';
import { splitBarBackground, splitTintBackground } from '../../lib/eventColors';
import { CALENDAR_COLORS, ColorChoice, MatcherMember, PeopleMatcherList } from './PeopleMatcherList';

export interface CalendarSubscription {
    id: string;
    name: string;
    url_host: string;
    color: string;
    family_member_ids: string[];
    match_members?: boolean;
    last_synced_at: string | null;
    last_error: string | null;
    event_count: number;
}

interface ImportResult {
    created: number;
    updated: number;
    unchanged: number;
    removed?: number;
    duplicatesRemoved?: number;
    matchedEvents?: number;
    sharedEvents?: number;
    unmatchedEvents?: number;
    total: number;
    truncated: boolean;
}

interface PreviewMemberSummary {
    memberId: string;
    name: string;
    color: string;
    count: number;
}

interface PreviewSampleEvent {
    uid: string;
    title: string;
    start: string;
    end: string | null;
    allDay: boolean;
    matchedMemberIds: string[];
    color: string;
    isDuplicate: boolean;
}

interface ImportPreview {
    name: string | null;
    totalRaw: number;
    totalUnique: number;
    inFileDuplicates: number;
    existingDuplicates: number;
    truncated: boolean;
    byMember: PreviewMemberSummary[];
    sharedCount: number;
    unmatchedCount: number;
    sampleEvents: PreviewSampleEvent[];
}

export type ExternalCalendarMember = MatcherMember;

interface ExternalCalendarsProps {
    members: ExternalCalendarMember[];
    canManage: boolean;
    /** Called after anything that changes the events shown in the calendar. */
    onEventsChanged: () => void;
    /** Called after adding or updating a family member from the import wizard. */
    onMembersChanged?: () => void;
    /** Opens the retroactive smart-parse dialog for existing calendar events. */
    onOpenSmartParse?: () => void;
}

const KNOWN_ERRORS = ['INVALID_URL', 'FETCH_FAILED', 'NOT_ICS', 'TOO_LARGE', 'EMPTY', 'TOO_MANY', 'DEMO_UNAVAILABLE'];

function sinceText(iso: string | null): string {
    if (!iso) return '';
    const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    const rtf = new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto' });
    if (Math.abs(minutes) < 60) return rtf.format(-Math.max(0, minutes), 'minute');
    if (Math.abs(minutes) < 24 * 60) return rtf.format(-Math.round(minutes / 60), 'hour');
    return rtf.format(-Math.round(minutes / (24 * 60)), 'day');
}

const MemberChoice: React.FC<{ members: ExternalCalendarMember[]; value: string[]; onChange: (ids: string[]) => void }> = ({
    members,
    value,
    onChange,
}) => (
    <div className="flex flex-wrap gap-1.5">
        {members.map((m) => {
            const on = value.includes(m.id);
            return (
                <button
                    key={m.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => onChange(on ? value.filter((id) => id !== m.id) : [...value, m.id])}
                    className={`inline-flex min-h-8 items-center gap-1.5 rounded-pill border px-3 py-1 text-caption transition-colors ${
                        on ? 'border-primary bg-primary-soft text-primary' : 'border-border bg-card text-foreground hover:border-primary/50'
                    }`}
                >
                    <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: m.color }} />
                    {m.name}
                </button>
            );
        })}
    </div>
);

export const ExternalCalendars: React.FC<ExternalCalendarsProps> = ({
    members,
    canManage,
    onEventsChanged,
    onMembersChanged,
    onOpenSmartParse,
}) => {
    const { t } = useTranslation(['calendar', 'common']);
    const [subscriptions, setSubscriptions] = useState<CalendarSubscription[]>([]);
    const [loading, setLoading] = useState(true);

    // Add or edit followed calendar form
    const [formOpen, setFormOpen] = useState(false);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [url, setUrl] = useState('');
    const [name, setName] = useState('');
    const [color, setColor] = useState(CALENDAR_COLORS[1]);
    const [memberIds, setMemberIds] = useState<string[]>([]);
    const [matchMembers, setMatchMembers] = useState(false);
    const [saving, setSaving] = useState(false);
    const [formError, setFormError] = useState('');

    const [busyId, setBusyId] = useState<string | null>(null);
    const [listError, setListError] = useState('');

    // File import wizard state
    const fileInput = useRef<HTMLInputElement>(null);
    const [pendingFile, setPendingFile] = useState<{ name: string; text: string } | null>(null);
    const [importMode, setImportMode] = useState<'smart' | 'straight'>('smart');
    const [importColor, setImportColor] = useState('#3B82F6');
    const [importStraightMembers, setImportStraightMembers] = useState<string[]>([]);
    const [importDeduplicate, setImportDeduplicate] = useState(true);
    const [includedMemberIds, setIncludedMemberIds] = useState<string[]>(() => members.map((m) => m.id));
    const [preview, setPreview] = useState<ImportPreview | null>(null);
    const [previewLoading, setPreviewLoading] = useState(false);
    const [previewError, setPreviewError] = useState('');
    const [importing, setImporting] = useState(false);
    const [importMessage, setImportMessage] = useState<{ ok: boolean; text: string } | null>(null);
    const [memberRevision, setMemberRevision] = useState(0);

    // Keep newly added members automatically selected for matching.
    const knownMemberIdsRef = useRef<Set<string>>(new Set(members.map((m) => m.id)));
    useEffect(() => {
        const currentIds = new Set(members.map((m) => m.id));
        const newlyAdded = members.filter((m) => !knownMemberIdsRef.current.has(m.id)).map((m) => m.id);
        knownMemberIdsRef.current = currentIds;
        setIncludedMemberIds((prev) => {
            const kept = prev.filter((id) => currentIds.has(id));
            return [...kept, ...newlyAdded];
        });
    }, [members]);

    const memberById = useMemo(
        () => new Map(members.map((m) => [m.id, m])),
        [members],
    );

    const errorText = useCallback((error: unknown) => {
        const code = error instanceof Error ? error.message : '';
        return KNOWN_ERRORS.includes(code) ? t(`calendar:external.errors.${code}`) : t('calendar:external.errors.generic');
    }, [t]);

    const load = useCallback(async () => {
        try {
            const res = await api.get<{ success: boolean; data: CalendarSubscription[] }>('/api/calendar/subscriptions');
            setSubscriptions(Array.isArray(res.data) ? res.data : []);
        } catch {
            setSubscriptions([]);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void load();
    }, [load]);

    // Fetch live preview whenever the pending file, dedup toggle, fallback colour,
    // selected people, or member data changes.
    useEffect(() => {
        if (!pendingFile) return;
        let cancelled = false;
        const run = async () => {
            setPreviewLoading(true);
            setPreviewError('');
            try {
                const params = new URLSearchParams({
                    color: importColor,
                    deduplicate: String(importDeduplicate),
                    include_member_ids: includedMemberIds.join(','),
                });
                const res = await api.postText<{ success: boolean; data: ImportPreview }>(
                    `/api/calendar/import/preview?${params.toString()}`,
                    pendingFile.text,
                    'text/calendar',
                );
                if (!cancelled) {
                    setPreview(res.data);
                }
            } catch (error) {
                if (!cancelled) {
                    setPreview(null);
                    setPreviewError(errorText(error));
                }
            } finally {
                if (!cancelled) setPreviewLoading(false);
            }
        };
        void run();
        return () => {
            cancelled = true;
        };
    }, [pendingFile, importColor, importDeduplicate, includedMemberIds, memberRevision, members, errorText]);

    const openAdd = () => {
        setEditingId(null);
        setUrl('');
        setName('');
        setColor(CALENDAR_COLORS[subscriptions.length % CALENDAR_COLORS.length]);
        setMemberIds([]);
        setMatchMembers(false);
        setFormError('');
        setFormOpen(true);
    };

    const openEdit = (sub: CalendarSubscription) => {
        setEditingId(sub.id);
        setUrl('');
        setName(sub.name);
        setColor(sub.color);
        setMemberIds(sub.family_member_ids);
        setMatchMembers(Boolean(sub.match_members));
        setFormError('');
        setFormOpen(true);
    };

    const save = async (e: React.FormEvent) => {
        e.preventDefault();
        setSaving(true);
        setFormError('');
        try {
            if (editingId) {
                await api.put(`/api/calendar/subscriptions/${editingId}`, {
                    name,
                    color,
                    family_member_ids: memberIds,
                    match_members: matchMembers,
                });
            } else {
                await api.post('/api/calendar/subscriptions', {
                    url,
                    name,
                    color,
                    family_member_ids: memberIds,
                    match_members: matchMembers,
                });
            }
            setFormOpen(false);
            await load();
            onEventsChanged();
        } catch (error) {
            setFormError(errorText(error));
        } finally {
            setSaving(false);
        }
    };

    const refresh = async (sub: CalendarSubscription) => {
        setBusyId(sub.id);
        setListError('');
        try {
            await api.post(`/api/calendar/subscriptions/${sub.id}/sync`, {});
            onEventsChanged();
        } catch (error) {
            setListError(`${sub.name} : ${errorText(error)}`);
        } finally {
            await load();
            setBusyId(null);
        }
    };

    const remove = async (sub: CalendarSubscription) => {
        if (!confirm(t('calendar:external.confirmRemove', { name: sub.name }))) return;
        setBusyId(sub.id);
        try {
            await api.delete(`/api/calendar/subscriptions/${sub.id}`);
            await load();
            onEventsChanged();
        } catch (error) {
            setListError(errorText(error));
        } finally {
            setBusyId(null);
        }
    };

    const handleFileChosen = async (file: File) => {
        setImportMessage(null);
        setPreviewError('');
        setPreview(null);
        try {
            const text = await file.text();
            setPendingFile({ name: file.name, text });
            setImportMode('smart');
            setIncludedMemberIds(members.map((m) => m.id));
        } catch (error) {
            setImportMessage({ ok: false, text: errorText(error) });
        } finally {
            if (fileInput.current) fileInput.current.value = '';
        }
    };

    const cancelPendingImport = () => {
        setPendingFile(null);
        setPreview(null);
        setPreviewError('');
    };

    const confirmImport = async () => {
        if (!pendingFile) return;
        setImporting(true);
        setImportMessage(null);
        try {
            const params = new URLSearchParams({
                mode: importMode,
                color: importColor,
                deduplicate: String(importDeduplicate),
            });
            if (importMode === 'smart') {
                params.set('include_member_ids', includedMemberIds.join(','));
            } else if (importStraightMembers.length > 0) {
                params.set('member_ids', importStraightMembers.join(','));
            }
            const res = await api.postText<{ success: boolean; data: ImportResult }>(
                `/api/calendar/import?${params.toString()}`,
                pendingFile.text,
                'text/calendar',
            );
            const r = res.data;
            const dupes = r.duplicatesRemoved ?? 0;
            const baseText = t('calendar:external.importDone', {
                created: r.created,
                updated: r.updated,
                unchanged: r.unchanged,
            });
            const dupeText = dupes > 0 ? ` ${t('calendar:external.importDuplicatesRemoved', { count: dupes })}` : '';
            const truncText = r.truncated ? ` ${t('calendar:external.importTruncated')}` : '';
            setImportMessage({
                ok: true,
                text: `${baseText}${dupeText}${truncText}`,
            });
            cancelPendingImport();
            onEventsChanged();
        } catch (error) {
            setImportMessage({ ok: false, text: errorText(error) });
        } finally {
            setImporting(false);
        }
    };

    const countByMemberId = useMemo(() => {
        const map = new Map<string, number>();
        for (const item of preview?.byMember ?? []) {
            map.set(item.memberId, item.count);
        }
        return map;
    }, [preview]);

    const totalDetectedDuplicates = (preview?.inFileDuplicates ?? 0) + (preview?.existingDuplicates ?? 0);

    return (
        <div className="space-y-6">
            {/* Followed calendars */}
            <section className="space-y-3">
                <div>
                    <h3 className="text-body font-semibold text-foreground">{t('calendar:external.followTitle')}</h3>
                    <p className="text-caption text-muted-foreground">{t('calendar:external.followDescription')}</p>
                </div>

                {loading ? (
                    <p className="flex items-center gap-2 text-caption text-muted-foreground">
                        <Loader2 className="h-4 w-4 animate-spin" /> {t('common:states.loading')}
                    </p>
                ) : subscriptions.length > 0 ? (
                    <ul className="space-y-2">
                        {subscriptions.map((sub) => (
                            <li key={sub.id} className="flex items-start gap-3 rounded-input border border-border bg-surface-1 p-3">
                                <span className="mt-1.5 h-3 w-3 flex-shrink-0 rounded-full" style={{ backgroundColor: sub.color }} />
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <p className="break-words text-body-sm font-medium text-foreground">{sub.name}</p>
                                        {sub.match_members && (
                                            <span className="inline-flex items-center gap-1 rounded-pill bg-primary-soft px-2 py-0.5 text-[10px] font-medium text-primary">
                                                <Sparkles className="h-2.5 w-2.5" />
                                                {t('calendar:external.smartBadge')}
                                            </span>
                                        )}
                                    </div>
                                    <p className="text-micro text-muted-foreground">
                                        {sub.url_host} · {t('calendar:external.eventCount', { count: sub.event_count })}
                                    </p>
                                    {sub.last_error ? (
                                        <p className="mt-0.5 flex items-start gap-1 text-micro text-danger">
                                            <AlertCircle className="mt-px h-3 w-3 flex-shrink-0" />
                                            {KNOWN_ERRORS.includes(sub.last_error)
                                                ? t(`calendar:external.errors.${sub.last_error}`)
                                                : t('calendar:external.errors.generic')}
                                        </p>
                                    ) : sub.last_synced_at ? (
                                        <p className="mt-0.5 text-micro text-muted-foreground">
                                            {t('calendar:external.syncedAgo', { when: sinceText(sub.last_synced_at) })}
                                        </p>
                                    ) : null}
                                </div>
                                {canManage && (
                                    <div className="-mr-1 flex flex-shrink-0 items-center">
                                        <button
                                            type="button"
                                            onClick={() => void refresh(sub)}
                                            disabled={busyId === sub.id}
                                            title={t('calendar:external.refresh')}
                                            aria-label={t('calendar:external.refresh')}
                                            className="flex h-8 w-8 items-center justify-center rounded-input text-muted-foreground hover:bg-surface-2 hover:text-foreground disabled:opacity-50"
                                        >
                                            <RefreshCw className={`h-3.5 w-3.5 ${busyId === sub.id ? 'animate-spin' : ''}`} />
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => openEdit(sub)}
                                            title={t('common:actions.edit')}
                                            aria-label={t('common:actions.edit')}
                                            className="flex h-8 w-8 items-center justify-center rounded-input text-muted-foreground hover:bg-surface-2 hover:text-foreground"
                                        >
                                            <Edit2 className="h-3.5 w-3.5" />
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => void remove(sub)}
                                            disabled={busyId === sub.id}
                                            title={t('calendar:external.remove')}
                                            aria-label={t('calendar:external.remove')}
                                            className="flex h-8 w-8 items-center justify-center rounded-input text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                                        >
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                    </div>
                                )}
                            </li>
                        ))}
                    </ul>
                ) : (
                    <p className="text-caption text-muted-foreground">{t('calendar:external.none')}</p>
                )}
                {listError && <p className="text-caption text-danger">{listError}</p>}

                {canManage && !formOpen && (
                    <Button type="button" variant="secondary" size="sm" onClick={openAdd}>
                        <Link2 className="mr-2 h-4 w-4" />
                        {t('calendar:external.add')}
                    </Button>
                )}

                {canManage && formOpen && (
                    <form onSubmit={save} className="space-y-3 rounded-input border border-border p-3">
                        {!editingId && (
                            <>
                                <Input
                                    label={t('calendar:external.urlLabel')}
                                    type="url"
                                    inputMode="url"
                                    required
                                    value={url}
                                    onChange={(e) => setUrl(e.target.value)}
                                    placeholder="https://calendar.google.com/calendar/ical/…/basic.ics"
                                />
                                <details className="rounded-input bg-surface-2/60 px-3 py-2 text-caption text-muted-foreground">
                                    <summary className="cursor-pointer font-medium text-foreground">{t('calendar:external.whereTitle')}</summary>
                                    <ul className="mt-2 list-disc space-y-1 pl-4">
                                        <li>{t('calendar:external.whereGoogle')}</li>
                                        <li>{t('calendar:external.whereOutlook')}</li>
                                        <li>{t('calendar:external.whereApple')}</li>
                                        <li>{t('calendar:external.whereOther')}</li>
                                    </ul>
                                    <p className="mt-2">{t('calendar:external.privacy')}</p>
                                </details>
                            </>
                        )}
                        <Input
                            label={t('calendar:external.nameLabel')}
                            value={name}
                            maxLength={100}
                            onChange={(e) => setName(e.target.value)}
                            placeholder={t('calendar:external.namePlaceholder')}
                        />
                        <label className="flex cursor-pointer items-start gap-2.5 rounded-input border border-border bg-surface-1 px-3 py-2.5">
                            <input
                                type="checkbox"
                                checked={matchMembers}
                                onChange={(e) => setMatchMembers(e.target.checked)}
                                className="mt-0.5 h-4 w-4 rounded border-border text-primary focus:ring-primary"
                            />
                            <span className="min-w-0 flex-1">
                                <span className="flex items-center gap-1.5 text-caption font-medium text-foreground">
                                    <Sparkles className="h-3.5 w-3.5 text-primary" />
                                    {t('calendar:external.matchMembersLabel')}
                                </span>
                                <span className="mt-0.5 block text-micro text-muted-foreground">
                                    {t('calendar:external.matchMembersHint')}
                                </span>
                            </span>
                        </label>
                        <div>
                            <p className="mb-1.5 text-label font-medium text-foreground">
                                {matchMembers ? t('calendar:external.fallbackColorLabel') : t('calendar:external.colorLabel')}
                            </p>
                            <ColorChoice
                                value={color}
                                onChange={setColor}
                                label={matchMembers ? t('calendar:external.fallbackColorLabel') : t('calendar:external.colorLabel')}
                            />
                        </div>
                        {members.length > 0 && (
                            <div>
                                <p className="mb-1.5 text-label font-medium text-foreground">
                                    {matchMembers ? t('calendar:external.fallbackMembersLabel') : t('calendar:external.membersLabel')}
                                </p>
                                <MemberChoice members={members} value={memberIds} onChange={setMemberIds} />
                            </div>
                        )}
                        {formError && <p className="text-caption text-danger">{formError}</p>}
                        <div className="flex justify-end gap-2">
                            <Button type="button" variant="ghost" size="sm" onClick={() => setFormOpen(false)}>
                                {t('common:actions.cancel')}
                            </Button>
                            <Button type="submit" size="sm" disabled={saving}>
                                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                                {editingId ? t('common:actions.save') : t('calendar:external.follow')}
                            </Button>
                        </div>
                        {!editingId && <p className="text-micro text-muted-foreground">{t('calendar:external.refreshNote')}</p>}
                    </form>
                )}
            </section>

            {/* One-off file import with options & live preview */}
            {canManage && (
                <section className="space-y-3 border-t border-border pt-4">
                    <div>
                        <h3 className="text-body font-semibold text-foreground">{t('calendar:external.importTitle')}</h3>
                        <p className="text-caption text-muted-foreground">{t('calendar:external.importDescription')}</p>
                    </div>
                    <input
                        ref={fileInput}
                        type="file"
                        accept=".ics,.ical,.ifb,.icalendar,text/calendar"
                        className="hidden"
                        onChange={(e) => {
                            const file = e.target.files?.[0];
                            if (file) void handleFileChosen(file);
                        }}
                    />

                    {!pendingFile ? (
                        <Button type="button" variant="secondary" size="sm" disabled={importing} onClick={() => fileInput.current?.click()}>
                            {importing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
                            {t('calendar:external.importButton')}
                        </Button>
                    ) : (
                        <div className="space-y-4 rounded-input border border-border bg-surface-1/60 p-3.5">
                            {/* File header */}
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <p className="truncate text-body-sm font-semibold text-foreground">
                                        {preview?.name ? `${preview.name} (${pendingFile.name})` : pendingFile.name}
                                    </p>
                                    {previewLoading ? (
                                        <p className="mt-0.5 flex items-center gap-1.5 text-micro text-muted-foreground">
                                            <Loader2 className="h-3 w-3 animate-spin" />
                                            {t('calendar:external.importWizard.analyzing')}
                                        </p>
                                    ) : preview ? (
                                        <p className="mt-0.5 text-micro text-muted-foreground">
                                            {t('calendar:external.importWizard.summaryLine', {
                                                total: preview.totalUnique,
                                                shared: preview.sharedCount,
                                                unmatched: preview.unmatchedCount,
                                            })}
                                        </p>
                                    ) : null}
                                </div>
                                <button
                                    type="button"
                                    onClick={cancelPendingImport}
                                    aria-label={t('common:actions.cancel')}
                                    className="flex h-7 w-7 items-center justify-center rounded-input text-muted-foreground hover:bg-surface-2 hover:text-foreground"
                                >
                                    <X className="h-4 w-4" />
                                </button>
                            </div>

                            {previewError && (
                                <p className="flex items-center gap-1.5 text-caption text-danger">
                                    <AlertCircle className="h-4 w-4 flex-shrink-0" />
                                    {previewError}
                                </p>
                            )}

                            {!previewError && (
                                <>
                                    {/* Mode selector */}
                                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                        <button
                                            type="button"
                                            onClick={() => setImportMode('smart')}
                                            className={`flex flex-col items-start rounded-input border p-2.5 text-left transition-colors ${
                                                importMode === 'smart'
                                                    ? 'border-primary bg-primary-soft/60 text-foreground'
                                                    : 'border-border bg-card text-muted-foreground hover:border-primary/40'
                                            }`}
                                        >
                                            <span className="flex items-center gap-1.5 text-caption font-semibold text-foreground">
                                                <Sparkles className="h-3.5 w-3.5 text-primary" />
                                                {t('calendar:external.importWizard.modeSmartTitle')}
                                            </span>
                                            <span className="mt-0.5 text-micro text-muted-foreground">
                                                {t('calendar:external.importWizard.modeSmartDesc')}
                                            </span>
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setImportMode('straight')}
                                            className={`flex flex-col items-start rounded-input border p-2.5 text-left transition-colors ${
                                                importMode === 'straight'
                                                    ? 'border-primary bg-primary-soft/60 text-foreground'
                                                    : 'border-border bg-card text-muted-foreground hover:border-primary/40'
                                            }`}
                                        >
                                            <span className="flex items-center gap-1.5 text-caption font-semibold text-foreground">
                                                <Upload className="h-3.5 w-3.5 text-primary" />
                                                {t('calendar:external.importWizard.modeStraightTitle')}
                                            </span>
                                            <span className="mt-0.5 text-micro text-muted-foreground">
                                                {t('calendar:external.importWizard.modeStraightDesc')}
                                            </span>
                                        </button>
                                    </div>

                                    {importMode === 'smart' ? (
                                        <div className="space-y-3">
                                            <PeopleMatcherList
                                                members={members}
                                                includedMemberIds={includedMemberIds}
                                                onIncludedChange={setIncludedMemberIds}
                                                countByMemberId={countByMemberId}
                                                showCounts={Boolean(preview)}
                                                defaultAddingOpen={members.length === 0}
                                                onMembersChanged={onMembersChanged}
                                                onMemberMutated={() => setMemberRevision((n) => n + 1)}
                                            />

                                            {/* Fallback colour for unmatched events */}
                                            <div>
                                                <p className="mb-1.5 text-label font-medium text-foreground">
                                                    {t('calendar:external.fallbackColorLabel')}
                                                </p>
                                                <ColorChoice
                                                    value={importColor}
                                                    onChange={setImportColor}
                                                    label={t('calendar:external.fallbackColorLabel')}
                                                    compact
                                                />
                                            </div>
                                        </div>
                                    ) : (
                                        <div className="space-y-3">
                                            <div>
                                                <p className="mb-1.5 text-label font-medium text-foreground">
                                                    {t('calendar:external.colorLabel')}
                                                </p>
                                                <ColorChoice
                                                    value={importColor}
                                                    onChange={setImportColor}
                                                    label={t('calendar:external.colorLabel')}
                                                    compact
                                                />
                                            </div>
                                            {members.length > 0 && (
                                                <div>
                                                    <p className="mb-1.5 text-label font-medium text-foreground">
                                                        {t('calendar:external.membersLabel')}
                                                    </p>
                                                    <MemberChoice
                                                        members={members}
                                                        value={importStraightMembers}
                                                        onChange={setImportStraightMembers}
                                                    />
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    {/* Deduplicate toggle */}
                                    <label className="flex cursor-pointer items-start gap-2.5 rounded-input border border-border bg-card px-3 py-2">
                                        <input
                                            type="checkbox"
                                            checked={importDeduplicate}
                                            onChange={(e) => setImportDeduplicate(e.target.checked)}
                                            className="mt-0.5 h-4 w-4 rounded border-border text-primary focus:ring-primary"
                                        />
                                        <span className="min-w-0 flex-1">
                                            <span className="flex flex-wrap items-center gap-1.5 text-caption font-medium text-foreground">
                                                <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                                                {t('calendar:external.importWizard.deduplicateLabel')}
                                                {totalDetectedDuplicates > 0 && (
                                                    <span className="rounded-pill bg-primary-soft px-2 py-0.5 text-[10px] font-medium text-primary">
                                                        {t('calendar:external.importWizard.duplicatesFound', {
                                                            count: totalDetectedDuplicates,
                                                        })}
                                                    </span>
                                                )}
                                            </span>
                                            <span className="mt-0.5 block text-micro text-muted-foreground">
                                                {t('calendar:external.importWizard.deduplicateHint')}
                                            </span>
                                        </span>
                                    </label>

                                    {/* Live sample event preview */}
                                    {importMode === 'smart' && preview && preview.sampleEvents.length > 0 && (
                                        <div className="space-y-1.5">
                                            <p className="text-label font-medium text-foreground">
                                                {t('calendar:external.importWizard.previewTitle')}
                                            </p>
                                            <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                                                {preview.sampleEvents.map((sample) => {
                                                    const matched = sample.matchedMemberIds
                                                        .map((id) => memberById.get(id))
                                                        .filter((m): m is ExternalCalendarMember => Boolean(m));
                                                    const colors = matched.length >= 2
                                                        ? matched.map((m) => m.color)
                                                        : [matched[0]?.color ?? sample.color];

                                                    return (
                                                        <div
                                                            key={`${sample.uid}-${sample.start}`}
                                                            className="relative overflow-hidden rounded-input py-1.5 pl-3 pr-2.5"
                                                            style={{ background: splitTintBackground(colors, '1F') }}
                                                        >
                                                            <span
                                                                aria-hidden="true"
                                                                className="absolute inset-y-0 left-0 w-1"
                                                                style={{ background: splitBarBackground(colors, 'to bottom') }}
                                                            />
                                                            <div className="flex items-start justify-between gap-2">
                                                                <p className="truncate text-caption font-medium text-foreground">
                                                                    {sample.title}
                                                                </p>
                                                                <span className="flex-shrink-0 text-[10px] text-muted-foreground">
                                                                    {sample.start.slice(0, 10)}
                                                                </span>
                                                            </div>
                                                            <div className="mt-1 flex flex-wrap items-center gap-1">
                                                                {matched.length > 0 ? (
                                                                    matched.map((m) => (
                                                                        <span
                                                                            key={m.id}
                                                                            className="inline-flex items-center gap-1 rounded-pill bg-card/80 px-1.5 py-0.5 text-[10px] font-medium text-foreground"
                                                                        >
                                                                            <span
                                                                                className="h-2 w-2 rounded-full"
                                                                                style={{ backgroundColor: m.color }}
                                                                            />
                                                                            {m.name}
                                                                        </span>
                                                                    ))
                                                                ) : (
                                                                    <span className="text-[10px] text-muted-foreground">
                                                                        {t('calendar:external.importWizard.unmatchedTag')}
                                                                    </span>
                                                                )}
                                                                {sample.isDuplicate && (
                                                                    <span className="rounded-pill bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                                                        {t('calendar:external.importWizard.duplicateTag')}
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    )}

                                    {/* Confirm / Cancel */}
                                    <div className="flex items-center justify-end gap-2 pt-1">
                                        <Button type="button" variant="ghost" size="sm" onClick={cancelPendingImport} disabled={importing}>
                                            {t('common:actions.cancel')}
                                        </Button>
                                        <Button
                                            type="button"
                                            size="sm"
                                            disabled={importing || previewLoading || !preview}
                                            onClick={() => void confirmImport()}
                                        >
                                            {importing ? (
                                                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                            ) : (
                                                <Upload className="mr-2 h-4 w-4" />
                                            )}
                                            {t('calendar:external.importWizard.confirmButton', {
                                                count: preview?.totalUnique ?? 0,
                                            })}
                                        </Button>
                                    </div>
                                </>
                            )}
                        </div>
                    )}

                    {importMessage && (
                        <p className={`text-caption ${importMessage.ok ? 'text-success' : 'text-danger'}`}>{importMessage.text}</p>
                    )}
                </section>
            )}

            {/* Retroactive smart parse for existing calendar events */}
            {canManage && onOpenSmartParse && (
                <section className="space-y-2 border-t border-border pt-4">
                    <div>
                        <h3 className="text-body font-semibold text-foreground">{t('calendar:smartParse.title')}</h3>
                        <p className="text-caption text-muted-foreground">{t('calendar:smartParse.description')}</p>
                    </div>
                    <Button type="button" variant="secondary" size="sm" onClick={onOpenSmartParse}>
                        <Sparkles className="mr-2 h-4 w-4" />
                        {t('calendar:smartParse.button')}
                    </Button>
                </section>
            )}
        </div>
    );
};

export default ExternalCalendars;
