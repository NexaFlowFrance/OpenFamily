import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Check, Copy, Link2, Loader2, Sparkles } from 'lucide-react';
import { Button, Dialog } from '../ui';
import { api } from '../../lib/api';
import { splitBarBackground, splitTintBackground } from '../../lib/eventColors';
import { MatcherMember, PeopleMatcherList } from './PeopleMatcherList';

interface SmartParsePlannedChange {
    id: string;
    title: string;
    start: string;
    previousColor: string;
    nextColor: string;
    memberIds: string[];
    isShared: boolean;
}

interface SmartParsePreview {
    totalScanned: number;
    wouldUpdate: number;
    duplicatesToRemove: number;
    matchedEvents: number;
    sharedEvents: number;
    unmatchedEvents: number;
    unmatchedSubscriptions: number;
    byMember: Array<{ memberId: string; name: string; color: string; count: number }>;
    sampleChanges: SmartParsePlannedChange[];
}

interface SmartParseApplyResult {
    scanned: number;
    updated: number;
    unchanged: number;
    duplicatesRemoved: number;
    matchedEvents: number;
    sharedEvents: number;
    unmatchedEvents: number;
    subscriptionsEnabled: number;
}

interface SmartParseDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    members: MatcherMember[];
    onEventsChanged: () => void;
    onMembersChanged?: () => void;
}

export const SmartParseDialog: React.FC<SmartParseDialogProps> = ({
    open,
    onOpenChange,
    members,
    onEventsChanged,
    onMembersChanged,
}) => {
    const { t } = useTranslation(['calendar', 'common']);
    const [includedMemberIds, setIncludedMemberIds] = useState<string[]>(() => members.map((m) => m.id));
    const [deduplicate, setDeduplicate] = useState(true);
    const [enableSubscriptions, setEnableSubscriptions] = useState(true);
    const [memberRevision, setMemberRevision] = useState(0);

    const [preview, setPreview] = useState<SmartParsePreview | null>(null);
    const [loading, setLoading] = useState(false);
    const [applying, setApplying] = useState(false);
    const [error, setError] = useState('');
    const [resultMessage, setResultMessage] = useState('');

    // Auto-select any newly created family member.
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

    // Reset feedback message when reopened.
    useEffect(() => {
        if (open) {
            setResultMessage('');
            setError('');
            setIncludedMemberIds(members.map((m) => m.id));
        }
    }, [open]);

    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        const loadPreview = async () => {
            setLoading(true);
            setError('');
            try {
                const res = await api.post<{ success: boolean; data: SmartParsePreview }>(
                    '/api/calendar/smart-parse/preview',
                    {
                        deduplicate,
                        include_member_ids: includedMemberIds,
                    },
                );
                if (!cancelled) {
                    setPreview(res.data);
                }
            } catch (err) {
                if (!cancelled) {
                    setPreview(null);
                    setError(err instanceof Error ? err.message : t('calendar:external.errors.generic'));
                }
            } finally {
                if (!cancelled) setLoading(false);
            }
        };
        void loadPreview();
        return () => {
            cancelled = true;
        };
    }, [open, deduplicate, includedMemberIds, memberRevision, members, t]);

    const memberById = useMemo(
        () => new Map(members.map((m) => [m.id, m])),
        [members],
    );

    const countByMemberId = useMemo(() => {
        const map = new Map<string, number>();
        for (const entry of preview?.byMember ?? []) {
            map.set(entry.memberId, entry.count);
        }
        return map;
    }, [preview]);

    const handleApply = async () => {
        setApplying(true);
        setError('');
        setResultMessage('');
        try {
            const res = await api.post<{ success: boolean; data: SmartParseApplyResult }>(
                '/api/calendar/smart-parse',
                {
                    deduplicate,
                    include_member_ids: includedMemberIds,
                    enable_subscriptions: enableSubscriptions && (preview?.unmatchedSubscriptions ?? 0) > 0,
                },
            );
            const r = res.data;
            const base = t('calendar:smartParse.done', {
                updated: r.updated,
                scanned: r.scanned,
            });
            const dupes = r.duplicatesRemoved > 0
                ? ` ${t('calendar:external.importDuplicatesRemoved', { count: r.duplicatesRemoved })}`
                : '';
            setResultMessage(`${base}${dupes}`);
            onEventsChanged();
            setMemberRevision((n) => n + 1);
        } catch (err) {
            setError(err instanceof Error ? err.message : t('calendar:external.errors.generic'));
        } finally {
            setApplying(false);
        }
    };

    const totalChanges = (preview?.wouldUpdate ?? 0) + (preview?.duplicatesToRemove ?? 0)
        + (enableSubscriptions ? (preview?.unmatchedSubscriptions ?? 0) : 0);

    return (
        <Dialog
            open={open}
            onOpenChange={onOpenChange}
            title={t('calendar:smartParse.title')}
            description={t('calendar:smartParse.description')}
        >
            <div className="space-y-4">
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

                {/* Duplicate cleanup toggle */}
                <label className="flex cursor-pointer items-start gap-2.5 rounded-input border border-border bg-surface-1 px-3 py-2.5">
                    <input
                        type="checkbox"
                        checked={deduplicate}
                        onChange={(e) => setDeduplicate(e.target.checked)}
                        className="mt-0.5 h-4 w-4 rounded border-border text-primary focus:ring-primary"
                    />
                    <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5 text-caption font-medium text-foreground">
                            <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                            {t('calendar:external.importWizard.deduplicateLabel')}
                            {(preview?.duplicatesToRemove ?? 0) > 0 && (
                                <span className="rounded-pill bg-primary-soft px-2 py-0.5 text-[10px] font-medium text-primary">
                                    {t('calendar:external.importWizard.duplicatesFound', {
                                        count: preview?.duplicatesToRemove ?? 0,
                                    })}
                                </span>
                            )}
                        </span>
                        <span className="mt-0.5 block text-micro text-muted-foreground">
                            {t('calendar:smartParse.deduplicateHint')}
                        </span>
                    </span>
                </label>

                {/* Optional: enable auto-matching on followed calendars so future refreshes keep the colours */}
                {(preview?.unmatchedSubscriptions ?? 0) > 0 && (
                    <label className="flex cursor-pointer items-start gap-2.5 rounded-input border border-border bg-surface-1 px-3 py-2.5">
                        <input
                            type="checkbox"
                            checked={enableSubscriptions}
                            onChange={(e) => setEnableSubscriptions(e.target.checked)}
                            className="mt-0.5 h-4 w-4 rounded border-border text-primary focus:ring-primary"
                        />
                        <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5 text-caption font-medium text-foreground">
                                <Link2 className="h-3.5 w-3.5 text-primary" />
                                {t('calendar:smartParse.enableSubscriptionsLabel')}
                            </span>
                            <span className="mt-0.5 block text-micro text-muted-foreground">
                                {t('calendar:smartParse.enableSubscriptionsHint')}
                            </span>
                        </span>
                    </label>
                )}

                {/* Summary & live preview of changes */}
                <div className="space-y-2 rounded-input border border-border bg-surface-1/60 p-3">
                    {loading ? (
                        <p className="flex items-center gap-2 text-caption text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin" />
                            {t('calendar:smartParse.scanning')}
                        </p>
                    ) : preview ? (
                        <>
                            <p className="text-caption font-medium text-foreground">
                                {t('calendar:smartParse.summary', {
                                    scanned: preview.totalScanned,
                                    updated: preview.wouldUpdate,
                                    shared: preview.sharedEvents,
                                })}
                            </p>
                            {preview.sampleChanges.length > 0 ? (
                                <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                                    {preview.sampleChanges.map((change) => {
                                        const matched = change.memberIds
                                            .map((id) => memberById.get(id))
                                            .filter((m): m is MatcherMember => Boolean(m));
                                        const colors = matched.length >= 2
                                            ? matched.map((m) => m.color)
                                            : [matched[0]?.color ?? change.nextColor];

                                        return (
                                            <div
                                                key={change.id}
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
                                                        {change.title}
                                                    </p>
                                                    <span className="flex-shrink-0 text-[10px] text-muted-foreground">
                                                        {change.start.slice(0, 10)}
                                                    </span>
                                                </div>
                                                <div className="mt-1 flex flex-wrap items-center gap-1">
                                                    {matched.map((m) => (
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
                                                    ))}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : (
                                <p className="text-micro text-muted-foreground">
                                    {preview.totalScanned === 0
                                        ? t('calendar:smartParse.noEvents')
                                        : t('calendar:smartParse.alreadyUpToDate')}
                                </p>
                            )}
                        </>
                    ) : null}
                </div>

                {error && (
                    <p className="flex items-center gap-1.5 text-caption text-danger">
                        <AlertCircle className="h-4 w-4 flex-shrink-0" />
                        {error}
                    </p>
                )}

                {resultMessage && (
                    <p className="flex items-center gap-1.5 text-caption text-success">
                        <Check className="h-4 w-4 flex-shrink-0" />
                        {resultMessage}
                    </p>
                )}

                <div className="flex justify-end gap-2 pt-1">
                    <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
                        {t('common:actions.close')}
                    </Button>
                    <Button
                        type="button"
                        disabled={applying || loading || totalChanges === 0}
                        onClick={() => void handleApply()}
                    >
                        {applying ? (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        ) : (
                            <Sparkles className="mr-2 h-4 w-4" />
                        )}
                        {t('calendar:smartParse.applyButton', {
                            count: preview?.wouldUpdate ?? 0,
                        })}
                    </Button>
                </div>
            </div>
        </Dialog>
    );
};

export default SmartParseDialog;
