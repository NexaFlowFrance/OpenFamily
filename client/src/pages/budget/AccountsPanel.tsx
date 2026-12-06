import React, { useState } from 'react';
import { ArrowRight, ArrowRightLeft, Edit2, Landmark, Plus, Trash2 } from 'lucide-react';
import { format, parseISO } from 'date-fns';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api';
import { formatCurrency } from '../../lib/utils';
import { dateLocale, datePattern } from '../../i18n/format';
import { Field, Sheet } from './Sheet';

// The family's accounts and what each holds (#167): bank account, savings,
// cash. Shown on the budget page for the month being looked at.

export interface BudgetAccount {
    id: string;
    name: string;
    kind: 'checking' | 'savings' | 'cash' | 'other';
    initial_balance: number;
    opening_date: string;
    balance: number;
}
export interface BudgetAccounts { as_of: string; accounts: BudgetAccount[]; total: number }
export interface BudgetTransfer {
    id: string;
    from_account_name: string;
    to_account_name: string;
    amount: number;
    date: string;
    note?: string | null;
}

const KINDS: BudgetAccount['kind'][] = ['checking', 'savings', 'cash', 'other'];
const INPUT = 'w-full px-3 py-2.5 rounded-xl border border-border bg-surface-1 text-foreground text-base '
    + 'focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary transition';
const today = () => format(new Date(), 'yyyy-MM-dd');
const amountOf = (text: string) => parseFloat(text.replace(',', '.'));

const AccountsPanel: React.FC<{
    data: BudgetAccounts | null;
    transfers: BudgetTransfer[];
    currency: string;
    canEdit: boolean;
    onChanged: () => void;
}> = ({ data, transfers, currency, canEdit, onChanged }) => {
    const { t } = useTranslation(['budget', 'common']);
    const [editing, setEditing] = useState<BudgetAccount | 'new' | null>(null);
    const [accountForm, setAccountForm] = useState({ name: '', kind: 'checking' as BudgetAccount['kind'], balance: '', opening: today() });
    const [transferOpen, setTransferOpen] = useState(false);
    const [transferForm, setTransferForm] = useState({ from: '', to: '', amount: '', date: today(), note: '' });
    const [error, setError] = useState('');

    if (!data) return null;
    const accounts = data.accounts;
    if (accounts.length === 0 && !canEdit) return null;

    const openNew = () => {
        setAccountForm({ name: '', kind: 'checking', balance: '', opening: today() });
        setError('');
        setEditing('new');
    };
    const openEdit = (account: BudgetAccount) => {
        setAccountForm({ name: account.name, kind: account.kind, balance: String(account.initial_balance), opening: account.opening_date });
        setError('');
        setEditing(account);
    };
    const openTransfer = () => {
        setTransferForm({ from: accounts[0]?.id ?? '', to: accounts[1]?.id ?? '', amount: '', date: today(), note: '' });
        setError('');
        setTransferOpen(true);
    };

    const saveAccount = async (e: React.FormEvent) => {
        e.preventDefault();
        const balance = accountForm.balance.trim() === '' ? 0 : amountOf(accountForm.balance);
        if (!accountForm.name.trim()) { setError(t('budget:accounts.errors.name')); return; }
        if (!Number.isFinite(balance)) { setError(t('budget:accounts.errors.balance')); return; }
        const body = { name: accountForm.name.trim(), kind: accountForm.kind, initial_balance: balance, opening_date: accountForm.opening || today() };
        try {
            if (editing && editing !== 'new') await api.put(`/api/budget/accounts/${editing.id}`, body);
            else await api.post('/api/budget/accounts', body);
            setEditing(null);
            onChanged();
        } catch {
            setError(t('budget:errors.save'));
        }
    };

    const deleteAccount = async (account: BudgetAccount) => {
        if (!confirm(t('budget:accounts.confirmDelete'))) return;
        try {
            await api.delete(`/api/budget/accounts/${account.id}`);
            setEditing(null);
            onChanged();
        } catch {
            setError(t('budget:errors.save'));
        }
    };

    const saveTransfer = async (e: React.FormEvent) => {
        e.preventDefault();
        const amount = amountOf(transferForm.amount);
        if (!transferForm.from || !transferForm.to || transferForm.from === transferForm.to) { setError(t('budget:accounts.errors.sameAccount')); return; }
        if (!Number.isFinite(amount) || amount <= 0) { setError(t('budget:errors.amountInvalid')); return; }
        try {
            await api.post('/api/budget/transfers', {
                from_account_id: transferForm.from,
                to_account_id: transferForm.to,
                amount,
                date: transferForm.date || today(),
                note: transferForm.note.trim(),
            });
            setTransferOpen(false);
            onChanged();
        } catch {
            setError(t('budget:errors.save'));
        }
    };

    const deleteTransfer = async (id: string) => {
        if (!confirm(t('budget:accounts.confirmDeleteTransfer'))) return;
        try { await api.delete(`/api/budget/transfers/${id}`); onChanged(); } catch { /* the list stays as it is */ }
    };

    const day = (iso: string, pattern: string) => format(parseISO(iso), datePattern(pattern), { locale: dateLocale() });
    const when = data.as_of === today() ? t('budget:accounts.today') : t('budget:accounts.onDate', { date: day(data.as_of, 'd MMMM yyyy') });
    const errorBox = error && (
        <div className="rounded-xl bg-danger/10 border border-danger/20 px-3 py-2 text-sm text-danger">{error}</div>
    );
    const sheetButtons = (submit: string) => (
        <div className="flex gap-3 pt-2">
            <button
                type="button"
                onClick={() => { setEditing(null); setTransferOpen(false); }}
                className="flex-1 py-3 rounded-xl border border-border text-foreground font-medium active:scale-95 transition-transform"
            >
                {t('common:actions.cancel')}
            </button>
            <button type="submit" className="flex-1 py-3 rounded-xl bg-primary text-white font-medium active:scale-95 transition-transform">
                {submit}
            </button>
        </div>
    );

    return (
        <section className="rounded-card border border-border bg-card p-4" data-testid="budget-accounts">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <div className="flex items-center gap-2">
                    <Landmark className="h-4 w-4 text-muted-foreground" />
                    <h2 className="font-semibold text-base">{t('budget:accounts.title')}</h2>
                </div>
                {accounts.length > 0 && <span className="text-xs text-muted-foreground">{when}</span>}
            </div>

            {accounts.length === 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">{t('budget:accounts.emptyHint')}</p>
            ) : (
                <>
                    <ul className="mt-3 divide-y divide-border">
                        {accounts.map((account) => (
                            <li key={account.id} className="flex items-center gap-3 py-2.5">
                                <div className="min-w-0 flex-1">
                                    <p className="truncate text-sm font-medium text-foreground">{account.name}</p>
                                    <p className="text-xs text-muted-foreground">{t(`budget:accounts.kinds.${account.kind}`)}</p>
                                </div>
                                <span className={`whitespace-nowrap text-base font-bold ${account.balance < 0 ? 'text-danger' : 'text-foreground'}`}>
                                    {formatCurrency(account.balance, currency)}
                                </span>
                                {canEdit && (
                                    <button
                                        type="button"
                                        onClick={() => openEdit(account)}
                                        aria-label={t('budget:accounts.sheets.edit')}
                                        title={t('budget:accounts.sheets.edit')}
                                        className="flex-shrink-0 rounded-lg p-1.5 transition-colors hover:bg-surface-2"
                                    >
                                        <Edit2 className="h-3.5 w-3.5 text-muted-foreground" />
                                    </button>
                                )}
                            </li>
                        ))}
                    </ul>
                    {accounts.length > 1 && (
                        <div className="flex items-center justify-between gap-3 border-t border-border-strong pt-2.5">
                            <span className="text-sm font-medium text-muted-foreground">{t('budget:accounts.total')}</span>
                            <span className={`whitespace-nowrap text-lg font-bold ${data.total < 0 ? 'text-danger' : 'text-foreground'}`}>
                                {formatCurrency(data.total, currency)}
                            </span>
                        </div>
                    )}
                </>
            )}

            {transfers.length > 0 && (
                <div className="mt-3">
                    <p className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">{t('budget:accounts.transfers')}</p>
                    <ul className="mt-1.5 space-y-1.5">
                        {transfers.map((transfer) => (
                            <li key={transfer.id} className="flex items-center gap-2 text-sm">
                                <div className="min-w-0 flex-1">
                                    <p className="flex flex-wrap items-center gap-x-1.5 text-foreground">
                                        <span className="break-words">{transfer.from_account_name}</span>
                                        <ArrowRight className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
                                        <span className="break-words">{transfer.to_account_name}</span>
                                    </p>
                                    <p className="text-xs text-muted-foreground">
                                        {day(transfer.date, 'd MMM')}{transfer.note ? ` · ${transfer.note}` : ''}
                                    </p>
                                </div>
                                <span className="whitespace-nowrap font-medium text-foreground">{formatCurrency(transfer.amount, currency)}</span>
                                {canEdit && (
                                    <button
                                        type="button"
                                        onClick={() => { void deleteTransfer(transfer.id); }}
                                        aria-label={t('common:actions.delete')}
                                        title={t('common:actions.delete')}
                                        className="flex-shrink-0 rounded-lg p-1.5 transition-colors hover:bg-danger/10"
                                    >
                                        <Trash2 className="h-3.5 w-3.5 text-danger/60" />
                                    </button>
                                )}
                            </li>
                        ))}
                    </ul>
                </div>
            )}

            {canEdit && (
                <div className="mt-3 flex flex-wrap gap-2">
                    <button
                        type="button"
                        onClick={openNew}
                        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-border px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-surface-2"
                    >
                        <Plus className="h-4 w-4" />
                        {t('budget:accounts.add')}
                    </button>
                    {accounts.length > 1 && (
                        <button
                            type="button"
                            onClick={openTransfer}
                            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-border px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-surface-2"
                        >
                            <ArrowRightLeft className="h-4 w-4" />
                            {t('budget:accounts.transfer')}
                        </button>
                    )}
                </div>
            )}

            <Sheet
                open={editing !== null}
                onClose={() => setEditing(null)}
                title={editing === 'new' ? t('budget:accounts.sheets.new') : t('budget:accounts.sheets.edit')}
            >
                <form onSubmit={saveAccount} className="space-y-4">
                    {errorBox}
                    <Field
                        label={t('budget:accounts.fields.name')}
                        value={accountForm.name}
                        onChange={(v) => setAccountForm((f) => ({ ...f, name: v }))}
                        placeholder={t('budget:accounts.fields.namePlaceholder')}
                        required
                    />
                    <div>
                        <label className="block text-sm font-medium text-foreground mb-1">{t('budget:accounts.fields.kind')}</label>
                        <select
                            value={accountForm.kind}
                            onChange={(e) => setAccountForm((f) => ({ ...f, kind: e.target.value as BudgetAccount['kind'] }))}
                            className={INPUT}
                        >
                            {KINDS.map((kind) => <option key={kind} value={kind}>{t(`budget:accounts.kinds.${kind}`)}</option>)}
                        </select>
                    </div>
                    <Field
                        label={t('budget:accounts.fields.balance', { currency })}
                        type="number"
                        value={accountForm.balance}
                        onChange={(v) => setAccountForm((f) => ({ ...f, balance: v }))}
                        placeholder="0.00"
                        step="0.01"
                    />
                    <div>
                        <Field
                            label={t('budget:accounts.fields.openingDate')}
                            type="date"
                            value={accountForm.opening}
                            onChange={(v) => setAccountForm((f) => ({ ...f, opening: v }))}
                            required
                        />
                        <p className="mt-1 text-xs text-muted-foreground">{t('budget:accounts.fields.openingHint')}</p>
                    </div>
                    {sheetButtons(editing === 'new' ? t('common:actions.add') : t('common:actions.save'))}
                    {editing && editing !== 'new' && (
                        <button
                            type="button"
                            onClick={() => { void deleteAccount(editing); }}
                            className="flex w-full items-center justify-center gap-1.5 py-2 text-sm font-medium text-danger"
                        >
                            <Trash2 className="h-4 w-4" />
                            {t('budget:accounts.delete')}
                        </button>
                    )}
                </form>
            </Sheet>

            <Sheet open={transferOpen} onClose={() => setTransferOpen(false)} title={t('budget:accounts.sheets.transfer')}>
                <form onSubmit={saveTransfer} className="space-y-4">
                    {errorBox}
                    {(['from', 'to'] as const).map((side) => (
                        <div key={side}>
                            <label className="block text-sm font-medium text-foreground mb-1">{t(`budget:accounts.fields.${side}`)}</label>
                            <select
                                value={transferForm[side]}
                                onChange={(e) => setTransferForm((f) => ({ ...f, [side]: e.target.value }))}
                                className={INPUT}
                            >
                                {accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
                            </select>
                        </div>
                    ))}
                    <Field
                        label={t('budget:fields.amount', { currency })}
                        type="number"
                        value={transferForm.amount}
                        onChange={(v) => setTransferForm((f) => ({ ...f, amount: v }))}
                        placeholder="0.00"
                        step="0.01"
                        min="0.01"
                        required
                    />
                    <Field
                        label={t('budget:fields.date')}
                        type="date"
                        value={transferForm.date}
                        onChange={(v) => setTransferForm((f) => ({ ...f, date: v }))}
                        required
                    />
                    <Field
                        label={t('budget:accounts.fields.note')}
                        value={transferForm.note}
                        onChange={(v) => setTransferForm((f) => ({ ...f, note: v }))}
                    />
                    {sheetButtons(t('budget:accounts.transfer'))}
                </form>
            </Sheet>
        </section>
    );
};

export default AccountsPanel;
