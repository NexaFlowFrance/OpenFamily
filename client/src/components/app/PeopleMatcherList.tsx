import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Loader2, Plus, UserPlus } from 'lucide-react';
import { Button, Input } from '../ui';
import { api } from '../../lib/api';

export interface MatcherMember {
    id: string;
    name: string;
    color: string;
    match_aliases?: string[];
}

export const CALENDAR_COLORS = [
    '#16A34A',
    '#2563EB',
    '#DC2626',
    '#7C3AED',
    '#F97316',
    '#06B6D4',
    '#EAB308',
    '#DB2777',
    '#64748B',
];

export const ColorChoice: React.FC<{
    value: string;
    onChange: (c: string) => void;
    label: string;
    compact?: boolean;
}> = ({ value, onChange, label, compact = false }) => (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
        {CALENDAR_COLORS.map((color) => {
            const active = value.toUpperCase() === color.toUpperCase();
            return (
                <button
                    key={color}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={color}
                    onClick={() => onChange(color)}
                    className={`flex items-center justify-center rounded-full ${compact ? 'h-6 w-6' : 'h-8 w-8'}`}
                >
                    <span
                        className={`flex items-center justify-center rounded-full ${compact ? 'h-5 w-5' : 'h-6 w-6'} ${
                            active ? 'ring-2 ring-offset-2 ring-offset-card' : ''
                        }`}
                        style={{ backgroundColor: color, ['--tw-ring-color' as string]: color }}
                    >
                        {active && <Check className={compact ? 'h-3 w-3 text-white' : 'h-3.5 w-3.5 text-white'} />}
                    </span>
                </button>
            );
        })}
    </div>
);

interface PeopleMatcherListProps {
    members: MatcherMember[];
    includedMemberIds: string[];
    onIncludedChange: (ids: string[]) => void;
    countByMemberId?: Map<string, number>;
    showCounts?: boolean;
    defaultAddingOpen?: boolean;
    onMembersChanged?: () => void;
    onMemberMutated?: (newMemberId?: string) => void;
}

export const PeopleMatcherList: React.FC<PeopleMatcherListProps> = ({
    members,
    includedMemberIds,
    onIncludedChange,
    countByMemberId,
    showCounts = false,
    defaultAddingOpen = false,
    onMembersChanged,
    onMemberMutated,
}) => {
    const { t } = useTranslation(['calendar', 'common']);
    const [addingPerson, setAddingPerson] = useState(defaultAddingOpen || members.length === 0);
    const [newPersonName, setNewPersonName] = useState('');
    const [newPersonColor, setNewPersonColor] = useState(CALENDAR_COLORS[members.length % CALENDAR_COLORS.length]);
    const [newPersonAliases, setNewPersonAliases] = useState('');
    const [personSaving, setPersonSaving] = useState(false);
    const [personError, setPersonError] = useState('');
    const [editingColorMemberId, setEditingColorMemberId] = useState<string | null>(null);
    const [editingAliasMemberId, setEditingAliasMemberId] = useState<string | null>(null);
    const [aliasDraft, setAliasDraft] = useState('');

    const handleAddPerson = async (e: React.FormEvent) => {
        e.preventDefault();
        const trimmed = newPersonName.trim();
        if (!trimmed) return;
        setPersonSaving(true);
        setPersonError('');
        try {
            const aliases = newPersonAliases
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
            const res = await api.post<{ success: boolean; data: MatcherMember }>('/api/family', {
                name: trimmed,
                color: newPersonColor,
                match_aliases: aliases,
            });
            const createdId = res.data?.id;
            if (createdId && !includedMemberIds.includes(createdId)) {
                onIncludedChange([...includedMemberIds, createdId]);
            }
            setNewPersonName('');
            setNewPersonAliases('');
            setNewPersonColor(CALENDAR_COLORS[(members.length + 1) % CALENDAR_COLORS.length]);
            setAddingPerson(false);
            onMembersChanged?.();
            onMemberMutated?.(createdId);
        } catch (error) {
            setPersonError(error instanceof Error ? error.message : t('calendar:external.errors.generic'));
        } finally {
            setPersonSaving(false);
        }
    };

    const handleUpdateMemberColor = async (member: MatcherMember, nextColor: string) => {
        setEditingColorMemberId(null);
        try {
            await api.put(`/api/family/${member.id}`, { color: nextColor });
            onMembersChanged?.();
            onMemberMutated?.();
        } catch {
            /* ignore transient error */
        }
    };

    const handleSaveMemberAliases = async (member: MatcherMember) => {
        const aliases = aliasDraft
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        setEditingAliasMemberId(null);
        try {
            await api.put(`/api/family/${member.id}`, { match_aliases: aliases });
            onMembersChanged?.();
            onMemberMutated?.();
        } catch {
            /* ignore transient error */
        }
    };

    return (
        <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
                <p className="text-label font-medium text-foreground">
                    {t('calendar:external.importWizard.peopleTitle')}
                </p>
                <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                        setAddingPerson((v) => !v);
                        setPersonError('');
                    }}
                >
                    <UserPlus className="mr-1.5 h-3.5 w-3.5" />
                    {t('calendar:external.importWizard.addPerson')}
                </Button>
            </div>

            {addingPerson && (
                <form
                    onSubmit={handleAddPerson}
                    className="space-y-2.5 rounded-input border border-primary/30 bg-card p-3"
                >
                    <Input
                        label={t('calendar:external.importWizard.personNameLabel')}
                        value={newPersonName}
                        onChange={(e) => setNewPersonName(e.target.value)}
                        placeholder={t('calendar:external.importWizard.personNamePlaceholder')}
                        required
                    />
                    <div>
                        <p className="mb-1 text-micro font-medium text-foreground">
                            {t('calendar:external.colorLabel')}
                        </p>
                        <ColorChoice
                            value={newPersonColor}
                            onChange={setNewPersonColor}
                            label={t('calendar:external.colorLabel')}
                            compact
                        />
                    </div>
                    <Input
                        label={t('calendar:external.importWizard.aliasesLabel')}
                        value={newPersonAliases}
                        onChange={(e) => setNewPersonAliases(e.target.value)}
                        placeholder={t('calendar:external.importWizard.aliasesPlaceholder')}
                    />
                    {personError && <p className="text-micro text-danger">{personError}</p>}
                    <div className="flex justify-end gap-2">
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => setAddingPerson(false)}
                        >
                            {t('common:actions.cancel')}
                        </Button>
                        <Button type="submit" size="sm" disabled={personSaving || !newPersonName.trim()}>
                            {personSaving ? (
                                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                            ) : (
                                <Plus className="mr-1.5 h-3.5 w-3.5" />
                            )}
                            {t('common:actions.add')}
                        </Button>
                    </div>
                </form>
            )}

            {members.length === 0 ? (
                <p className="text-micro text-muted-foreground">
                    {t('calendar:external.importWizard.noPeopleHint')}
                </p>
            ) : (
                <div className="space-y-1.5">
                    {members.map((member) => {
                        const included = includedMemberIds.includes(member.id);
                        const matchCount = countByMemberId?.get(member.id) ?? 0;
                        const isEditingColor = editingColorMemberId === member.id;
                        const isEditingAlias = editingAliasMemberId === member.id;
                        const aliases = member.match_aliases ?? [];

                        return (
                            <div
                                key={member.id}
                                className="rounded-input border border-border bg-card px-2.5 py-2"
                            >
                                <div className="flex items-center gap-2">
                                    <input
                                        type="checkbox"
                                        checked={included}
                                        onChange={() =>
                                            onIncludedChange(
                                                included
                                                    ? includedMemberIds.filter((id) => id !== member.id)
                                                    : [...includedMemberIds, member.id],
                                            )
                                        }
                                        className="h-4 w-4 rounded border-border text-primary focus:ring-primary"
                                        aria-label={member.name}
                                    />
                                    <button
                                        type="button"
                                        onClick={() =>
                                            setEditingColorMemberId(isEditingColor ? null : member.id)
                                        }
                                        title={t('calendar:external.importWizard.changeColor')}
                                        className="h-5 w-5 flex-shrink-0 rounded-full border border-border ring-offset-1 transition-transform hover:scale-110"
                                        style={{ backgroundColor: member.color }}
                                    />
                                    <div className="min-w-0 flex-1">
                                        <span className="text-caption font-medium text-foreground">
                                            {member.name}
                                        </span>
                                        {aliases.length > 0 && !isEditingAlias && (
                                            <span className="ml-1.5 text-micro text-muted-foreground">
                                                ({aliases.join(', ')})
                                            </span>
                                        )}
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            if (isEditingAlias) {
                                                setEditingAliasMemberId(null);
                                            } else {
                                                setEditingAliasMemberId(member.id);
                                                setAliasDraft(aliases.join(', '));
                                            }
                                        }}
                                        title={t('calendar:external.importWizard.editAliases')}
                                        className="rounded px-1.5 py-0.5 text-micro text-muted-foreground hover:bg-surface-2 hover:text-foreground"
                                    >
                                        {t('calendar:external.importWizard.aliasesShort')}
                                    </button>
                                    {included && showCounts && (
                                        <span className="rounded-pill bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-foreground">
                                            {matchCount}
                                        </span>
                                    )}
                                </div>

                                {isEditingColor && (
                                    <div className="mt-2 border-t border-border pt-2">
                                        <ColorChoice
                                            value={member.color}
                                            onChange={(c) => void handleUpdateMemberColor(member, c)}
                                            label={t('calendar:external.colorLabel')}
                                            compact
                                        />
                                    </div>
                                )}

                                {isEditingAlias && (
                                    <div className="mt-2 flex items-center gap-2 border-t border-border pt-2">
                                        <input
                                            type="text"
                                            value={aliasDraft}
                                            onChange={(e) => setAliasDraft(e.target.value)}
                                            placeholder={t('calendar:external.importWizard.aliasesPlaceholder')}
                                            className="input-nexus flex-1 py-1 text-caption"
                                        />
                                        <Button
                                            type="button"
                                            size="sm"
                                            onClick={() => void handleSaveMemberAliases(member)}
                                        >
                                            {t('common:actions.save')}
                                        </Button>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
};
