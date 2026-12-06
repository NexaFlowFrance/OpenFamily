import { query } from '../db';
import { expandRecurringTransactions } from './budgetRecurrence';

// The accounts of a family (bank account, savings, cash...) and what is in
// each (#167). An account starts from a balance known on a date; what it holds
// on another date is that balance, plus the income and minus the expenses
// recorded on the account since, plus and minus the transfers.

export const ACCOUNT_KINDS = ['checking', 'savings', 'cash', 'other'] as const;
export type AccountKind = typeof ACCOUNT_KINDS[number];
export const MAX_ACCOUNTS = 20;

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 'YYYY-MM-DD' of a real day, or null. */
export const dateOnly = (value: unknown): string | null => {
    if (typeof value !== 'string' || !DATE_ONLY.test(value)) return null;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
};

/** An amount of money, to the cent, that fits the column. Null otherwise. */
export const money = (value: unknown): number | null => {
    const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
    if (!Number.isFinite(parsed) || Math.abs(parsed) >= 1e10) return null;
    return Math.round(parsed * 100) / 100;
};

const cents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);

/**
 * The account a budget item is put on, as a request gives it.
 * `undefined`: the request says nothing about it. `null`: no account.
 * `false`: an account that is not the family's.
 */
export const accountOfRequest = async (
    body: Record<string, unknown> | undefined,
    userId: string,
): Promise<string | null | undefined | false> => {
    if (!body || !('account_id' in body)) return undefined;
    const raw = body.account_id;
    if (raw === null || raw === '') return null;
    if (typeof raw !== 'string' || !UUID.test(raw)) return false;
    const found = await query('SELECT id FROM budget_accounts WHERE id = $1 AND user_id = $2', [raw, userId]);
    return found.rows.length > 0 ? raw : false;
};

export interface AccountBalance {
    id: string;
    name: string;
    kind: AccountKind;
    initial_balance: number;
    opening_date: string;
    balance: number;
}

/** Every account of the family with what it holds at the end of the given day. */
export const accountBalances = async (userId: string, asOf: string): Promise<{ accounts: AccountBalance[]; total: number }> => {
    const accounts = await query(
        `SELECT id, name, kind, initial_balance, opening_date
         FROM budget_accounts WHERE user_id = $1 ORDER BY position, created_at, id`,
        [userId],
    );
    if (accounts.rows.length === 0) return { accounts: [], total: 0 };

    const moved = new Map<string, number>();
    const add = (id: string, amount: number) => moved.set(id, (moved.get(id) ?? 0) + amount);

    // What happened before the day the balance was known is already in it.
    const [entries, received, sent, recurring] = await Promise.all([
        query(
            `SELECT be.account_id AS id, SUM(CASE WHEN be.is_expense THEN -be.amount ELSE be.amount END) AS amount
             FROM budget_entries be
             JOIN budget_accounts a ON a.id = be.account_id
             WHERE be.user_id = $1 AND be.date >= a.opening_date AND be.date <= $2::date
             GROUP BY be.account_id`,
            [userId, asOf],
        ),
        query(
            `SELECT t.to_account_id AS id, SUM(t.amount) AS amount
             FROM budget_transfers t
             JOIN budget_accounts a ON a.id = t.to_account_id
             WHERE t.user_id = $1 AND t.date >= a.opening_date AND t.date <= $2::date
             GROUP BY t.to_account_id`,
            [userId, asOf],
        ),
        query(
            `SELECT t.from_account_id AS id, SUM(t.amount) AS amount
             FROM budget_transfers t
             JOIN budget_accounts a ON a.id = t.from_account_id
             WHERE t.user_id = $1 AND t.date >= a.opening_date AND t.date <= $2::date
             GROUP BY t.from_account_id`,
            [userId, asOf],
        ),
        query(
            `SELECT re.*, a.opening_date AS account_opening_date
             FROM recurring_expenses re
             JOIN budget_accounts a ON a.id = re.account_id
             WHERE re.user_id = $1 AND re.is_active = true AND re.start_date <= $2::date`,
            [userId, asOf],
        ),
    ]);

    for (const row of entries.rows) add(row.id, cents(row.amount));
    for (const row of received.rows) add(row.id, cents(row.amount));
    for (const row of sent.rows) add(row.id, -cents(row.amount));
    // A recurring item has no row per occurrence: its dates are worked out.
    for (const series of recurring.rows) {
        const from = String(series.account_opening_date).slice(0, 10);
        const each = cents(series.amount) * (series.is_expense === false ? 1 : -1);
        add(series.account_id, expandRecurringTransactions([series], from, asOf).length * each);
    }

    const result = accounts.rows.map((row: any): AccountBalance => ({
        id: row.id,
        name: row.name,
        kind: (ACCOUNT_KINDS as readonly string[]).includes(row.kind) ? row.kind : 'other',
        initial_balance: cents(row.initial_balance) / 100,
        opening_date: String(row.opening_date).slice(0, 10),
        balance: (cents(row.initial_balance) + (moved.get(row.id) ?? 0)) / 100,
    }));
    return { accounts: result, total: result.reduce((sum, account) => sum + cents(account.balance), 0) / 100 };
};
