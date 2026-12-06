import { Router } from 'express';
import { query } from '../db';
import { authMiddleware, AuthRequest, requireParent } from '../middleware/auth';
import { broadcast } from '../lib/broadcaster';
import { dayInZone, familyTimeZone } from '../lib/timeZone';
import { ACCOUNT_KINDS, MAX_ACCOUNTS, accountBalances, dateOnly, money } from '../lib/budgetAccounts';

// The family's accounts and the transfers between them (#167), next to the
// rest of the budget under /api/budget.

const router = Router();
router.use(authMiddleware);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const changed = (userId: string, action: 'created' | 'updated' | 'deleted') =>
    broadcast(userId, { type: 'update', entity: 'budget', action });

const today = async (userId: string) => dayInZone(new Date(), await familyTimeZone(userId));

const accountName = (value: unknown): string | null => {
    const name = typeof value === 'string' ? value.trim() : '';
    return name.length > 0 && name.length <= 80 ? name : null;
};
const accountKind = (value: unknown) =>
    (ACCOUNT_KINDS as readonly string[]).includes(String(value)) ? String(value) : null;

// GET /api/budget/accounts?as_of=YYYY-MM-DD - every account with what it holds
// at the end of that day (today when not given), and the total.
router.get('/accounts', async (req: AuthRequest, res) => {
    try {
        const asked = req.query.as_of;
        const asOf = asked === undefined ? await today(req.userId!) : dateOnly(asked);
        if (!asOf) return res.status(400).json({ success: false, error: 'as_of must be a date (YYYY-MM-DD)' });
        res.json({ success: true, data: { as_of: asOf, ...(await accountBalances(req.userId!, asOf)) } });
    } catch (error) {
        console.error('Get budget accounts error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// POST /api/budget/accounts - body: { name, kind?, initial_balance?, opening_date? }
router.post('/accounts', requireParent, async (req: AuthRequest, res) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const name = accountName(body.name);
        const kind = body.kind === undefined ? 'checking' : accountKind(body.kind);
        const initial = body.initial_balance === undefined || body.initial_balance === '' ? 0 : money(body.initial_balance);
        const opening = body.opening_date === undefined || body.opening_date === '' ? await today(req.userId!) : dateOnly(body.opening_date);
        if (!name || !kind || initial === null || !opening) {
            return res.status(400).json({ success: false, error: 'A name, a kind, a balance and a date are required' });
        }
        const count = await query('SELECT COUNT(*)::int AS n FROM budget_accounts WHERE user_id = $1', [req.userId]);
        if (count.rows[0].n >= MAX_ACCOUNTS) {
            return res.status(400).json({ success: false, error: 'too_many_accounts' });
        }
        const result = await query(
            `INSERT INTO budget_accounts (user_id, name, kind, initial_balance, opening_date, position)
             VALUES ($1, $2, $3, $4, $5::date, $6) RETURNING id`,
            [req.userId, name, kind, initial, opening, count.rows[0].n],
        );
        changed(req.userId!, 'created');
        res.json({ success: true, data: { id: result.rows[0].id } });
    } catch (error) {
        console.error('Create budget account error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// PUT /api/budget/accounts/:id - any of name, kind, initial_balance, opening_date
router.put('/accounts/:id', requireParent, async (req: AuthRequest, res) => {
    try {
        if (!UUID.test(req.params.id)) return res.status(404).json({ success: false, error: 'Account not found' });
        const body = (req.body ?? {}) as Record<string, unknown>;
        const name = body.name === undefined ? undefined : accountName(body.name);
        const kind = body.kind === undefined ? undefined : accountKind(body.kind);
        const initial = body.initial_balance === undefined ? undefined : money(body.initial_balance);
        const opening = body.opening_date === undefined ? undefined : dateOnly(body.opening_date);
        if (name === null || kind === null || initial === null || opening === null) {
            return res.status(400).json({ success: false, error: 'Invalid account' });
        }
        const result = await query(
            `UPDATE budget_accounts
             SET name = COALESCE($1, name), kind = COALESCE($2, kind),
                 initial_balance = COALESCE($3, initial_balance), opening_date = COALESCE($4::date, opening_date),
                 updated_at = NOW()
             WHERE id = $5 AND user_id = $6 RETURNING id`,
            [name ?? null, kind ?? null, initial ?? null, opening ?? null, req.params.id, req.userId],
        );
        if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'Account not found' });
        changed(req.userId!, 'updated');
        res.json({ success: true, data: { id: req.params.id } });
    } catch (error) {
        console.error('Update budget account error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// DELETE /api/budget/accounts/:id - its transfers go with it; what was
// recorded on it stays in the budget, on no account.
router.delete('/accounts/:id', requireParent, async (req: AuthRequest, res) => {
    try {
        if (!UUID.test(req.params.id)) return res.status(404).json({ success: false, error: 'Account not found' });
        const result = await query('DELETE FROM budget_accounts WHERE id = $1 AND user_id = $2 RETURNING id', [req.params.id, req.userId]);
        if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'Account not found' });
        changed(req.userId!, 'deleted');
        res.json({ success: true });
    } catch (error) {
        console.error('Delete budget account error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// GET /api/budget/transfers?start_date=&end_date= - most recent first
router.get('/transfers', async (req: AuthRequest, res) => {
    try {
        const start = req.query.start_date === undefined ? null : dateOnly(req.query.start_date);
        const end = req.query.end_date === undefined ? null : dateOnly(req.query.end_date);
        if ((req.query.start_date !== undefined && !start) || (req.query.end_date !== undefined && !end)) {
            return res.status(400).json({ success: false, error: 'Dates must be YYYY-MM-DD' });
        }
        const result = await query(
            `SELECT t.id, t.from_account_id, t.to_account_id, t.amount, t.date, t.note,
                    f.name AS from_account_name, d.name AS to_account_name
             FROM budget_transfers t
             JOIN budget_accounts f ON f.id = t.from_account_id
             JOIN budget_accounts d ON d.id = t.to_account_id
             WHERE t.user_id = $1
               AND ($2::date IS NULL OR t.date >= $2::date)
               AND ($3::date IS NULL OR t.date <= $3::date)
             ORDER BY t.date DESC, t.created_at DESC
             LIMIT 500`,
            [req.userId, start, end],
        );
        res.json({
            success: true,
            data: result.rows.map((row: any) => ({ ...row, amount: Number(row.amount), date: String(row.date).slice(0, 10) })),
        });
    } catch (error) {
        console.error('Get budget transfers error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// POST /api/budget/transfers - body: { from_account_id, to_account_id, amount, date?, note? }
router.post('/transfers', requireParent, async (req: AuthRequest, res) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const from = typeof body.from_account_id === 'string' && UUID.test(body.from_account_id) ? body.from_account_id : null;
        const to = typeof body.to_account_id === 'string' && UUID.test(body.to_account_id) ? body.to_account_id : null;
        const amount = money(body.amount);
        const date = body.date === undefined || body.date === '' ? await today(req.userId!) : dateOnly(body.date);
        const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 200) : null;
        if (!from || !to || from === to || amount === null || amount <= 0 || !date) {
            return res.status(400).json({ success: false, error: 'Two different accounts, an amount above zero and a date are required' });
        }
        const owned = await query('SELECT id FROM budget_accounts WHERE user_id = $1 AND id = ANY($2::uuid[])', [req.userId, [from, to]]);
        if (owned.rows.length !== 2) return res.status(400).json({ success: false, error: 'Account not found' });
        const result = await query(
            `INSERT INTO budget_transfers (user_id, from_account_id, to_account_id, amount, date, note)
             VALUES ($1, $2, $3, $4, $5::date, $6) RETURNING id`,
            [req.userId, from, to, amount, date, note],
        );
        changed(req.userId!, 'created');
        res.json({ success: true, data: { id: result.rows[0].id } });
    } catch (error) {
        console.error('Create budget transfer error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// DELETE /api/budget/transfers/:id
router.delete('/transfers/:id', requireParent, async (req: AuthRequest, res) => {
    try {
        if (!UUID.test(req.params.id)) return res.status(404).json({ success: false, error: 'Transfer not found' });
        const result = await query('DELETE FROM budget_transfers WHERE id = $1 AND user_id = $2 RETURNING id', [req.params.id, req.userId]);
        if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'Transfer not found' });
        changed(req.userId!, 'deleted');
        res.json({ success: true });
    } catch (error) {
        console.error('Delete budget transfer error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

export default router;
