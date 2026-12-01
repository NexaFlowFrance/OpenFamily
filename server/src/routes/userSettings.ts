import { Router } from 'express';
import { query } from '../db';
import { authMiddleware, AuthRequest, requireParent } from '../middleware/auth';
import { isLanguageCode } from '../lib/languages';
import { canonicalTimeZone, forgetFamilyTimeZones, isTimeZone, serverTimeZone } from '../lib/timeZone';

const router = Router();

// Single source of truth for the optional modules a family may hide.
// Always-on modules (dashboard, shopping, tasks, calendar, family, settings)
// are deliberately NOT in this list and can never be disabled.
export const TOGGLEABLE_MODULES = [
    'budget',
    'rewards',
    'meals',
    'recipes',
    'planning',
    'integrations',
    'kiosk',
    'notes',
    'ai',
    'pantry',
] as const;

// Dashboard widgets, in default display order. 'quick' is the shopping/budget/
// tasks quick-access card row; 'agenda' carries the day/week toggle. The small
// cards (tasks, meals, shopping, birthdays, pantry) each list a few lines of
// what is coming. 'quick' repeats figures the page already gives twice: it is
// hidden until someone asks for it.
export const DASHBOARD_WIDGETS = ['stats', 'agenda', 'tasks', 'meals', 'shopping', 'birthdays', 'pantry', 'planning', 'quick', 'notes'] as const;
const HIDDEN_BY_DEFAULT: readonly DashboardWidget[] = ['quick'];
export type DashboardWidget = typeof DASHBOARD_WIDGETS[number];

export interface DashboardPrefs {
    order: DashboardWidget[];
    hidden: DashboardWidget[];
    agendaView: 'day' | 'week';
}

const isWidget = (v: unknown): v is DashboardWidget =>
    typeof v === 'string' && (DASHBOARD_WIDGETS as readonly string[]).includes(v);

/**
 * A saved order, completed with the widgets it does not know: each one goes
 * right after the nearest widget that comes before it by default and that the
 * order already holds. A layout saved before the small cards existed thus
 * gets them under the agenda, where they belong, not at the foot of the page.
 */
export const completeWidgetOrder = (order: DashboardWidget[]): DashboardWidget[] => {
    const complete = [...order];
    DASHBOARD_WIDGETS.forEach((widget, index) => {
        if (complete.includes(widget)) return;
        let at = 0;
        for (let before = index - 1; before >= 0; before -= 1) {
            const position = complete.indexOf(DASHBOARD_WIDGETS[before]);
            if (position !== -1) {
                at = position + 1;
                break;
            }
        }
        complete.splice(at, 0, widget);
    });
    return complete;
};

// Parse the JSON text stored in users.dashboard_prefs into a complete, valid
// prefs object. Unknown widgets are dropped and missing ones put in their
// place, so the dashboard always knows where every widget goes.
export const parseDashboardPrefs = (raw: unknown): DashboardPrefs => {
    const defaults: DashboardPrefs = { order: [...DASHBOARD_WIDGETS], hidden: [...HIDDEN_BY_DEFAULT], agendaView: 'day' };
    if (typeof raw !== 'string' || raw.trim() === '') return defaults;
    try {
        const parsed = JSON.parse(raw) as Partial<DashboardPrefs> | null;
        if (!parsed || typeof parsed !== 'object') return defaults;

        const order = Array.isArray(parsed.order) ? parsed.order.filter(isWidget) : [];
        const dedupedOrder = completeWidgetOrder(Array.from(new Set(order)));

        const hidden = Array.isArray(parsed.hidden)
            ? Array.from(new Set(parsed.hidden.filter(isWidget)))
            : [];

        return {
            order: dedupedOrder,
            hidden,
            agendaView: parsed.agendaView === 'week' ? 'week' : 'day',
        };
    } catch {
        return defaults;
    }
};

// Parse the JSON text stored in users.disabled_modules into a clean string array.
// Tolerates legacy/empty values so existing accounts never break.
export const parseDisabledModules = (raw: unknown): string[] => {
    if (typeof raw !== 'string' || raw.trim() === '') return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(
            (v): v is string => typeof v === 'string' && (TOGGLEABLE_MODULES as readonly string[]).includes(v)
        );
    } catch {
        return [];
    }
};

// Update the authenticated user's preferred language (used for the UI and for
// server-generated notifications such as appointment reminders).
// PUT /api/auth/language - body: { "language": "fr" } (a two or three letter code)
// A language the interface has and the server does not yet is kept all the
// same: what the server writes to that person is then in English.
router.put('/language', authMiddleware, async (req: AuthRequest, res) => {
    try {
        const { language } = req.body as { language?: unknown };

        if (!isLanguageCode(language)) {
            return res.status(400).json({ success: false, error: 'Invalid language: a two or three letter code is expected, such as "fr" or "en"' });
        }

        // actualUserId: the preference belongs to the logged-in member, not the family owner.
        const result = await query(
            'UPDATE users SET language = $1 WHERE id = $2 RETURNING id, email, name, role, currency, language, week_start_day, avatar_url',
            [language, req.actualUserId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        return res.json({ success: true, data: { user: result.rows[0] } });
    } catch (error) {
        console.error('Update language error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// What the signed-in account wants to be told about. Today: a task given to
// it (#160). Each account chooses for itself.
// GET/PUT /api/auth/notification-preferences - { "task_assigned": true }
router.get('/notification-preferences', authMiddleware, async (req: AuthRequest, res) => {
    try {
        const result = await query('SELECT notify_task_assigned FROM users WHERE id = $1', [req.actualUserId]);
        if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'User not found' });
        return res.json({ success: true, data: { task_assigned: result.rows[0].notify_task_assigned !== false } });
    } catch (error) {
        console.error('Get notification preferences error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

router.put('/notification-preferences', authMiddleware, async (req: AuthRequest, res) => {
    const { task_assigned } = (req.body ?? {}) as { task_assigned?: unknown };
    if (typeof task_assigned !== 'boolean') {
        return res.status(400).json({ success: false, error: 'task_assigned must be true or false' });
    }
    try {
        const result = await query(
            'UPDATE users SET notify_task_assigned = $1 WHERE id = $2 RETURNING notify_task_assigned',
            [task_assigned, req.actualUserId]
        );
        if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'User not found' });
        return res.json({ success: true, data: { task_assigned: result.rows[0].notify_task_assigned } });
    } catch (error) {
        console.error('Update notification preferences error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Update the authenticated member's regional display preferences.
// week_start_day uses ISO numbering (Monday = 1 ... Sunday = 7); null = automatic.
// PUT /api/auth/regional-preferences - body: { "week_start_day": 1..7 | null }
router.put('/regional-preferences', authMiddleware, async (req: AuthRequest, res) => {
    try {
        const raw = (req.body ?? {}).week_start_day;
        const weekStartDay = raw === null || raw === '' || raw === undefined ? null : Number(raw);
        if (weekStartDay !== null && (!Number.isInteger(weekStartDay) || weekStartDay < 1 || weekStartDay > 7)) {
            return res.status(400).json({ success: false, error: 'Invalid week_start_day. Use 1-7 or null.' });
        }

        // actualUserId: a display preference belongs to the member, not the family.
        const result = await query(
            `UPDATE users SET week_start_day = $1 WHERE id = $2
             RETURNING id, email, name, role, currency, language, week_start_day, avatar_url`,
            [weekStartDay, req.actualUserId]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }
        return res.json({ success: true, data: { user: result.rows[0] } });
    } catch (error) {
        console.error('Update regional preferences error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// The family's time zone (lib/timeZone): where its wall-clock times are read
// to send reminders, to know which day a display shows and to tell other
// calendars when an event starts. Family-wide, so it lives on the owner's row;
// null means "the one the server runs in".
const timeZoneAnswer = (family: string | null) => ({
    timezone: family ?? serverTimeZone(),
    family_timezone: family,
    server_timezone: serverTimeZone(),
});

// GET /api/auth/timezone → { timezone, family_timezone, server_timezone }
router.get('/timezone', authMiddleware, async (req: AuthRequest, res) => {
    try {
        const result = await query('SELECT timezone FROM users WHERE id = $1', [req.userId]);
        const stored = result.rows[0]?.timezone;
        return res.json({ success: true, data: timeZoneAnswer(isTimeZone(stored) ? stored : null) });
    } catch (error) {
        console.error('Get time zone error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// PUT /api/auth/timezone - body: { "timezone": "Europe/Paris" | null } (parents)
router.put('/timezone', authMiddleware, requireParent, async (req: AuthRequest, res) => {
    try {
        const raw = (req.body ?? {}).timezone;
        const cleared = raw === null || raw === '';
        if (!cleared && !isTimeZone(raw)) {
            return res.status(400).json({ success: false, error: 'invalid_timezone' });
        }
        const zone = cleared ? null : canonicalTimeZone(raw);
        await query('UPDATE users SET timezone = $1 WHERE id = $2', [zone, req.userId]);
        forgetFamilyTimeZones();
        return res.json({ success: true, data: timeZoneAnswer(zone) });
    } catch (error) {
        console.error('Update time zone error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Read the family's optional-modules setting. Any member sees the same effective
// value, which lives on the family owner's row (req.userId is the owner id).
// GET /api/auth/modules → { disabled_modules: string[] }
router.get('/modules', authMiddleware, async (req: AuthRequest, res) => {
    try {
        const result = await query('SELECT disabled_modules FROM users WHERE id = $1', [req.userId]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }
        return res.json({
            success: true,
            data: { disabled_modules: parseDisabledModules(result.rows[0].disabled_modules) },
        });
    } catch (error) {
        console.error('Get modules error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Update the family's optional-modules setting (parents only). The value is
// family-wide and stored on the owner's row.
// PUT /api/auth/modules - body: { disabled_modules: string[] }
router.put('/modules', authMiddleware, requireParent, async (req: AuthRequest, res) => {
    try {
        const { disabled_modules } = req.body as { disabled_modules?: unknown };

        if (!Array.isArray(disabled_modules)) {
            return res.status(400).json({ success: false, error: 'disabled_modules must be an array' });
        }

        const allowed = TOGGLEABLE_MODULES as readonly string[];
        for (const key of disabled_modules) {
            if (typeof key !== 'string' || !allowed.includes(key)) {
                return res.status(400).json({ success: false, error: `Invalid module key: ${String(key)}` });
            }
        }

        // Dedupe and store as JSON text on the owner's row.
        const cleaned = Array.from(new Set(disabled_modules as string[]));
        const result = await query(
            'UPDATE users SET disabled_modules = $1 WHERE id = $2 RETURNING disabled_modules',
            [JSON.stringify(cleaned), req.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        return res.json({
            success: true,
            data: { disabled_modules: parseDisabledModules(result.rows[0].disabled_modules) },
        });
    } catch (error) {
        console.error('Update modules error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Read the logged-in member's dashboard personalisation. Per-user (each family
// member arranges their own home), hence actualUserId.
// GET /api/auth/dashboard-prefs → { order, hidden, agendaView }
router.get('/dashboard-prefs', authMiddleware, async (req: AuthRequest, res) => {
    try {
        const result = await query('SELECT dashboard_prefs FROM users WHERE id = $1', [req.actualUserId]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }
        return res.json({ success: true, data: parseDashboardPrefs(result.rows[0].dashboard_prefs) });
    } catch (error) {
        console.error('Get dashboard prefs error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Update the logged-in member's dashboard personalisation. The payload is
// sanitised through parseDashboardPrefs so only valid widget keys and views are
// ever stored (child accounts may customise too: it is purely cosmetic).
// PUT /api/auth/dashboard-prefs - body: { order?, hidden?, agendaView? }
router.put('/dashboard-prefs', authMiddleware, async (req: AuthRequest, res) => {
    try {
        const body = req.body as Record<string, unknown> | undefined;
        if (!body || typeof body !== 'object') {
            return res.status(400).json({ success: false, error: 'Invalid payload' });
        }

        const cleaned = parseDashboardPrefs(JSON.stringify(body));
        const result = await query(
            'UPDATE users SET dashboard_prefs = $1 WHERE id = $2 RETURNING dashboard_prefs',
            [JSON.stringify(cleaned), req.actualUserId]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        return res.json({ success: true, data: parseDashboardPrefs(result.rows[0].dashboard_prefs) });
    } catch (error) {
        console.error('Update dashboard prefs error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

export default router;
