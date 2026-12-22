import { Router } from 'express';
import { query } from '../db';
import { authMiddleware, requireParent, AuthRequest } from '../middleware/auth';
import { encryptCredentials, decryptCredentials } from '../utils/crypto';
import { assertSafeIntegrationUrl, UnsafeUrlError } from '../utils/urlGuard';
import { testMealieConnection } from '../services/integrations/mealie';
import { testTandoorConnection, fetchTandoorMealPlan, TandoorMealPlanEntry } from '../services/integrations/tandoor';
import {
    testHomeAssistantConnection, parseTodoEntityIds, MAX_TODO_ENTITIES, TOO_MANY_TODO_ENTITIES,
} from '../services/integrations/homeassistant';
import { testGrocyConnection } from '../services/integrations/grocy';
import { testHomeboxConnection, removeHomeboxEvents, searchHomeboxItems } from '../services/integrations/homebox';
import {
    testNextcloudConnection, listNextcloudCalendars, nextcloudCalendarSettings, parseNextcloudCalendarSettings,
} from '../services/integrations/nextcloud';
import {
    testImmichConnection, fetchImmichRandomPhoto, listImmichAlbums, immichPhotoChoice, parseImmichPhotoChoice,
} from '../services/integrations/immich';
import {
    GOOGLE_API_BASE, parseCalendarId, parseServiceAccountKey, removeGoogleEvents, sentGoogleEvents, testGoogleCalendarConnection,
} from '../services/integrations/googlecalendar';
import { logger } from '../lib/logger';
import { broadcast } from '../lib/broadcaster';
import {
    AUTO_SYNC_HOURS, AUTO_SYNC_TYPES, runIntegrationSync, SyncAlreadyRunningError, type IntegrationRow,
} from '../lib/integrationSync';

const router = Router();
router.use(authMiddleware);

// GET /api/integrations
router.get('/', async (req: AuthRequest, res) => {
    try {
        const result = await query(
            `SELECT id, type, display_name, base_url, config, status, last_synced_at, last_error, auto_sync_hours, created_at
             FROM integrations WHERE family_id = $1 ORDER BY type`,
            [req.userId]
        );
        res.json({ success: true, data: result.rows });
    } catch {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// GET /api/integrations/immich/photo - proxy a random photo from the family's
// Immich instance (the Immich API key never reaches the browser).
router.get('/immich/photo', async (req: AuthRequest, res) => {
    try {
        const result = await query(
            `SELECT base_url, encrypted_credentials, config FROM integrations
             WHERE family_id = $1 AND type = 'immich'`,
            [req.userId]
        );
        const integ = result.rows[0] as { base_url: string; encrypted_credentials: string | null; config: unknown } | undefined;
        if (!integ || !integ.encrypted_credentials) {
            return res.status(404).json({ success: false, error: 'Aucune integration Immich configuree' });
        }

        // Re-validate the stored URL at use time (DNS answers can change).
        await assertSafeIntegrationUrl(integ.base_url);

        const photo = await fetchImmichRandomPhoto(integ.base_url, integ.encrypted_credentials, immichPhotoChoice(integ.config));
        res.set('Content-Type', photo.contentType);
        res.set('Cache-Control', 'no-store');
        res.send(photo.buffer);
    } catch (e) {
        if (e instanceof UnsafeUrlError) {
            return res.status(400).json({ success: false, error: e.message });
        }
        res.status(502).json({ success: false, error: 'Immich indisponible' });
    }
});

// GET /api/integrations/homebox/search?q=drill - items of the family's Homebox
// that match, for any member of the family (the key never reaches the browser).
const MAX_HOMEBOX_QUERY = 100;
router.get('/homebox/search', async (req: AuthRequest, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q || q.length > MAX_HOMEBOX_QUERY) {
        return res.status(400).json({ success: false, error: `q (1 a ${MAX_HOMEBOX_QUERY} caracteres) est requis` });
    }
    try {
        const result = await query(
            `SELECT base_url, encrypted_credentials FROM integrations
             WHERE family_id = $1 AND type = 'homebox'`,
            [req.userId]
        );
        const integ = result.rows[0] as { base_url: string; encrypted_credentials: string | null } | undefined;
        if (!integ || !integ.encrypted_credentials) {
            return res.status(404).json({ success: false, error: 'Aucune integration Homebox configuree' });
        }
        await assertSafeIntegrationUrl(integ.base_url);
        const apiKey = decryptCredentials(integ.encrypted_credentials).apiKey ?? '';
        const items = await searchHomeboxItems(integ.base_url, apiKey, q);
        res.json({ success: true, data: items });
    } catch (e) {
        if (e instanceof UnsafeUrlError) {
            return res.status(400).json({ success: false, error: e.message });
        }
        res.status(502).json({ success: false, error: 'Homebox indisponible' });
    }
});

// GET /api/integrations/immich/albums - the albums to choose from, and the
// current choice of photos for the kiosk.
router.get('/immich/albums', requireParent, async (req: AuthRequest, res) => {
    try {
        const result = await query(
            `SELECT base_url, encrypted_credentials, config FROM integrations
             WHERE family_id = $1 AND type = 'immich'`,
            [req.userId]
        );
        const integ = result.rows[0] as { base_url: string; encrypted_credentials: string | null; config: unknown } | undefined;
        if (!integ || !integ.encrypted_credentials) {
            return res.status(404).json({ success: false, error: 'Aucune integration Immich configuree' });
        }
        await assertSafeIntegrationUrl(integ.base_url);
        const albums = await listImmichAlbums(integ.base_url, integ.encrypted_credentials);
        res.json({ success: true, data: { albums, ...immichPhotoChoice(integ.config) } });
    } catch (e) {
        if (e instanceof UnsafeUrlError) {
            return res.status(400).json({ success: false, error: e.message });
        }
        res.status(502).json({ success: false, error: 'Immich indisponible' });
    }
});

// PUT /api/integrations/immich/photos - which photos the kiosk may show:
// all of them, the favourites, or chosen albums.
router.put('/immich/photos', requireParent, async (req: AuthRequest, res) => {
    const body = (req.body ?? {}) as { source?: unknown; albumIds?: unknown };
    const choice = parseImmichPhotoChoice(body.source, body.albumIds);
    if (!choice) return res.status(400).json({ success: false, error: 'invalid_photo_choice' });
    try {
        const result = await query(
            `UPDATE integrations
             SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb, updated_at = NOW()
             WHERE family_id = $1 AND type = 'immich'
             RETURNING config`,
            [req.userId, JSON.stringify({ photo_source: choice.source, photo_album_ids: choice.albumIds })]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Aucune integration Immich configuree' });
        }
        res.json({ success: true, data: immichPhotoChoice(result.rows[0].config) });
    } catch {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// GET /api/integrations/nextcloud/calendars - the calendars of the connected
// account, each with what the family chose for it (#118): whether to import it,
// and the family members its events are for.
router.get('/nextcloud/calendars', requireParent, async (req: AuthRequest, res) => {
    try {
        const result = await query(
            `SELECT base_url, encrypted_credentials, config FROM integrations
             WHERE family_id = $1 AND type = 'nextcloud'`,
            [req.userId]
        );
        const integ = result.rows[0] as { base_url: string; encrypted_credentials: string | null; config: unknown } | undefined;
        if (!integ || !integ.encrypted_credentials) {
            return res.status(404).json({ success: false, error: 'Aucune integration Nextcloud configuree' });
        }
        await assertSafeIntegrationUrl(integ.base_url);
        const calendars = await listNextcloudCalendars(integ.base_url, integ.encrypted_credentials);
        const settings = nextcloudCalendarSettings(integ.config);
        // A member removed from the family since is left out, so that saving
        // the list as it comes back does not fail.
        const members = new Set((await query('SELECT id FROM family_members WHERE user_id = $1', [req.userId]))
            .rows.map((row: { id: string }) => row.id));
        res.json({
            success: true,
            data: calendars.map((calendar) => ({
                ...calendar,
                enabled: settings.get(calendar.href)?.enabled ?? true,
                member_ids: (settings.get(calendar.href)?.member_ids ?? []).filter((id) => members.has(id)),
            })),
        });
    } catch (e) {
        if (e instanceof UnsafeUrlError) {
            return res.status(400).json({ success: false, error: e.message });
        }
        res.status(502).json({ success: false, error: 'Nextcloud indisponible' });
    }
});

// PUT /api/integrations/nextcloud/calendars - body: { calendars: [{ href, enabled, member_ids }] }
router.put('/nextcloud/calendars', requireParent, async (req: AuthRequest, res) => {
    const settings = parseNextcloudCalendarSettings((req.body ?? {}).calendars);
    if (!settings) return res.status(400).json({ success: false, error: 'invalid_calendar_settings' });
    try {
        const asked = [...new Set(settings.flatMap((setting) => setting.member_ids))];
        if (asked.length > 0) {
            const found = await query('SELECT id FROM family_members WHERE user_id = $1 AND id = ANY($2::uuid[])', [req.userId, asked]);
            if (found.rows.length !== asked.length) {
                return res.status(400).json({ success: false, error: 'Family member not found' });
            }
        }
        const result = await query(
            `UPDATE integrations
             SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb, updated_at = NOW()
             WHERE family_id = $1 AND type = 'nextcloud'
             RETURNING config`,
            [req.userId, JSON.stringify({ calendars: settings })]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Aucune integration Nextcloud configuree' });
        }
        res.json({ success: true, data: [...nextcloudCalendarSettings(result.rows[0].config).values()] });
    } catch {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// ── Tandoor meal plan import ──────────────────────────────────────────────────
// The Tandoor sync imports recipes only. These two routes let a parent pull the
// Tandoor meal plan of a given week into OpenFamily's meal planning, after
// choosing which OpenFamily meal each Tandoor meal type ("Lunch", "Midi"…) maps to.

// Meal slots used by the meal planning page (stored as-is in meal_plans.meal_type).
const OPENFAMILY_MEAL_TYPES = ['Petit-déjeuner', 'Déjeuner', 'Dîner', 'Snack'];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_IMPORT_RANGE_DAYS = 31;

const parseImportRange = (start: unknown, end: unknown): { start: string; end: string } | null => {
    if (typeof start !== 'string' || typeof end !== 'string' || !ISO_DAY.test(start) || !ISO_DAY.test(end)) return null;
    const span = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000;
    if (!Number.isFinite(span) || span < 0 || span > MAX_IMPORT_RANGE_DAYS) return null;
    return { start, end };
};

const loadTandoorIntegration = async (familyId: string) => {
    const result = await query(
        `SELECT base_url, encrypted_credentials FROM integrations
         WHERE family_id = $1 AND type = 'tandoor'`,
        [familyId]
    );
    return result.rows[0] as { base_url: string; encrypted_credentials: string | null } | undefined;
};

// GET /api/integrations/tandoor/meal-plan?start_date=yyyy-MM-dd&end_date=yyyy-MM-dd
// Preview: the Tandoor entries of the range and the Tandoor meal types they use.
router.get('/tandoor/meal-plan', requireParent, async (req: AuthRequest, res) => {
    const range = parseImportRange(req.query.start_date, req.query.end_date);
    if (!range) {
        return res.status(400).json({ success: false, error: 'start_date et end_date (yyyy-MM-dd, 31 jours max) sont requis' });
    }
    try {
        const integ = await loadTandoorIntegration(req.userId!);
        if (!integ || !integ.encrypted_credentials) {
            return res.status(404).json({ success: false, error: 'Aucune integration Tandoor configuree' });
        }
        await assertSafeIntegrationUrl(integ.base_url);
        const entries = await fetchTandoorMealPlan(integ.base_url, integ.encrypted_credentials, range.start, range.end);
        const mealTypes = Array.from(new Set(entries.map((e) => e.meal_type)));
        res.json({ success: true, data: { entries, meal_types: mealTypes } });
    } catch (e) {
        if (e instanceof UnsafeUrlError) {
            return res.status(400).json({ success: false, error: e.message });
        }
        res.status(502).json({ success: false, error: e instanceof Error ? e.message : 'Tandoor indisponible' });
    }
});

// POST /api/integrations/tandoor/meal-plan/import
// Body: { start_date, end_date, mapping: { [tandoorMealType]: openFamilyMealType | '' }, overwrite?: boolean }
// The entries are fetched again server-side: the client only sends its choices.
router.post('/tandoor/meal-plan/import', requireParent, async (req: AuthRequest, res) => {
    const body = req.body as { start_date?: unknown; end_date?: unknown; mapping?: unknown; overwrite?: unknown };
    const range = parseImportRange(body.start_date, body.end_date);
    if (!range) {
        return res.status(400).json({ success: false, error: 'start_date et end_date (yyyy-MM-dd, 31 jours max) sont requis' });
    }
    const mapping = new Map<string, string>();
    if (body.mapping && typeof body.mapping === 'object') {
        for (const [tandoorType, slot] of Object.entries(body.mapping as Record<string, unknown>)) {
            if (typeof slot === 'string' && OPENFAMILY_MEAL_TYPES.includes(slot)) mapping.set(tandoorType, slot);
        }
    }
    const overwrite = body.overwrite === true;

    try {
        const integ = await loadTandoorIntegration(req.userId!);
        if (!integ || !integ.encrypted_credentials) {
            return res.status(404).json({ success: false, error: 'Aucune integration Tandoor configuree' });
        }
        await assertSafeIntegrationUrl(integ.base_url);
        const entries = await fetchTandoorMealPlan(integ.base_url, integ.encrypted_credentials, range.start, range.end);

        // Several Tandoor entries can land on the same OpenFamily slot (one slot per
        // day and meal type): they are merged into a single meal.
        const slots = new Map<string, { date: string; mealType: string; entries: TandoorMealPlanEntry[] }>();
        let unmapped = 0;
        for (const entry of entries) {
            const mealType = mapping.get(entry.meal_type);
            if (!mealType) {
                unmapped += 1;
                continue;
            }
            const key = `${entry.date}|${mealType}`;
            const slot = slots.get(key) || { date: entry.date, mealType, entries: [] };
            slot.entries.push(entry);
            slots.set(key, slot);
        }

        const recipeRows = await query('SELECT id, name FROM recipes WHERE user_id = $1', [req.userId]);
        const recipeByName = new Map<string, string>();
        for (const row of recipeRows.rows as Array<{ id: string; name: string }>) {
            const key = row.name.trim().toLowerCase();
            if (!recipeByName.has(key)) recipeByName.set(key, row.id);
        }

        const existingRows = await query(
            `SELECT to_char(date, 'YYYY-MM-DD') AS date, meal_type FROM meal_plans
             WHERE user_id = $1 AND date >= $2 AND date <= $3`,
            [req.userId, range.start, range.end]
        );
        const occupied = new Set((existingRows.rows as Array<{ date: string; meal_type: string }>).map((r) => `${r.date}|${r.meal_type}`));

        let imported = 0;
        let skipped = 0;
        for (const [key, slot] of slots) {
            if (occupied.has(key) && !overwrite) {
                skipped += 1;
                continue;
            }
            const names = slot.entries
                .map((e) => e.recipe_name || e.title)
                .filter((name): name is string => Boolean(name));
            const single = slot.entries.length === 1 ? slot.entries[0] : null;
            // One entry whose recipe exists locally (e.g. imported by the Tandoor sync)
            // is linked to that recipe; anything else becomes a custom meal.
            const recipeId = single?.recipe_name ? recipeByName.get(single.recipe_name.toLowerCase()) ?? null : null;
            const customMeal = recipeId ? null : (names.join(' + ') || 'Tandoor');
            const notes = slot.entries.map((e) => e.note).filter(Boolean).join('\n') || null;

            await query(
                `INSERT INTO meal_plans (user_id, date, meal_type, recipe_id, custom_meal, notes)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (user_id, date, meal_type)
                 DO UPDATE SET recipe_id = EXCLUDED.recipe_id,
                               custom_meal = EXCLUDED.custom_meal,
                               notes = EXCLUDED.notes`,
                [req.userId, slot.date, slot.mealType, recipeId, customMeal, notes]
            );
            imported += 1;
        }

        if (imported > 0) {
            broadcast(req.userId!, { type: 'update', entity: 'meal-plans', action: 'created' });
        }
        res.json({ success: true, data: { imported, skipped, unmapped, total: entries.length } });
    } catch (e) {
        if (e instanceof UnsafeUrlError) {
            return res.status(400).json({ success: false, error: e.message });
        }
        res.status(502).json({ success: false, error: e instanceof Error ? e.message : 'Tandoor indisponible' });
    }
});

// POST /api/integrations/test - test without saving
router.post('/test', requireParent, async (req: AuthRequest, res) => {
    const { type, base_url, apiKey, token, ha_entity_id } = req.body as Record<string, string>;
    const cleanUrl = (base_url || '').replace(/\/$/, '');

    // Google is always at the same address: only the key and the calendar are given.
    if (type === 'googlecalendar') {
        const body = req.body as Record<string, unknown>;
        return res.json(await testGoogleCalendarConnection(body.service_account, body.calendar_id));
    }

    try {
        await assertSafeIntegrationUrl(cleanUrl);

        let result: { success: boolean; message: string };
        switch (type) {
            case 'mealie':        result = await testMealieConnection(cleanUrl, apiKey); break;
            case 'tandoor':       result = await testTandoorConnection(cleanUrl, apiKey); break;
            case 'homeassistant': result = await testHomeAssistantConnection(cleanUrl, token, ha_entity_id); break;
            case 'grocy':         result = await testGrocyConnection(cleanUrl, apiKey); break;
            case 'nextcloud':     result = await testNextcloudConnection(cleanUrl, (req.body as Record<string, string>).username, (req.body as Record<string, string>).password); break;
            case 'immich':        result = await testImmichConnection(cleanUrl, apiKey); break;
            case 'homebox':       result = await testHomeboxConnection(cleanUrl, apiKey); break;
            default:              result = { success: false, message: "Type d'integration inconnu" };
        }
        res.json(result);
    } catch (e) {
        res.json({ success: false, message: e instanceof Error ? e.message : 'Erreur inconnue' });
    }
});

// POST /api/integrations - connect
router.post('/', requireParent, async (req: AuthRequest, res) => {
    const { type, display_name, config: configFromBody, apiKey, token, username, password, ha_entity_id } = req.body as Record<string, string> & { config?: object };
    let { base_url } = req.body as Record<string, string>;

    // Google Calendar (#184): a service account's key, and the calendar it may write to.
    let googleKey: ReturnType<typeof parseServiceAccountKey> = null;
    let googleCalendarId: string | null = null;
    if (type === 'googlecalendar') {
        const body = req.body as Record<string, unknown>;
        googleKey = parseServiceAccountKey(body.service_account);
        googleCalendarId = parseCalendarId(body.calendar_id);
        if (!googleKey) return res.status(400).json({ success: false, error: "Ce n'est pas la clé JSON d'un compte de service Google" });
        if (!googleCalendarId) return res.status(400).json({ success: false, error: "Identifiant d'agenda invalide" });
        base_url = GOOGLE_API_BASE;
    }

    if (!type || !base_url) {
        return res.status(400).json({ success: false, error: 'type et base_url sont requis' });
    }

    const credentials: Record<string, string> = {};
    if (apiKey) credentials.apiKey = apiKey;
    if (token) credentials.token = token;
    if (username) credentials.username = username;
    if (password) credentials.password = password;
    if (googleKey) Object.assign(credentials, googleKey);

    // Merge any integration-specific config fields
    const extraConfig: Record<string, string> = {};
    // One or several todo entities, kept in one normalised form ("todo.a, todo.b").
    const todoEntityIds = parseTodoEntityIds(ha_entity_id);
    if (todoEntityIds.length > MAX_TODO_ENTITIES) {
        return res.status(400).json({ success: false, error: TOO_MANY_TODO_ENTITIES });
    }
    if (todoEntityIds.length > 0) extraConfig.ha_entity_id = todoEntityIds.join(', ');
    if (googleCalendarId) extraConfig.calendar_id = googleCalendarId;
    const config = Object.keys(extraConfig).length > 0 ? { ...(configFromBody || {}), ...extraConfig } : (configFromBody || {});

    const cleanUrl = base_url.replace(/\/$/, '');

    // Validate the URL at save time (it is validated again at every use).
    try {
        await assertSafeIntegrationUrl(cleanUrl);
    } catch (e) {
        return res.status(400).json({ success: false, error: e instanceof UnsafeUrlError ? e.message : 'URL invalide' });
    }

    const encrypted = Object.keys(credentials).length > 0 ? encryptCredentials(credentials) : null;

    try {
        const result = await query(
            `INSERT INTO integrations (family_id, type, display_name, base_url, encrypted_credentials, config, status)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'connected')
             ON CONFLICT (family_id, type) DO UPDATE SET
               display_name = EXCLUDED.display_name,
               base_url = EXCLUDED.base_url,
               encrypted_credentials = COALESCE(EXCLUDED.encrypted_credentials, integrations.encrypted_credentials),
               -- Connecting Immich or Nextcloud again (a new key) keeps the
               -- choice of photos, or of calendars and their people.
               config = CASE WHEN EXCLUDED.type IN ('immich', 'nextcloud')
                             THEN COALESCE(integrations.config, '{}'::jsonb) || EXCLUDED.config
                             ELSE EXCLUDED.config END,
               status = 'connected',
               last_error = NULL,
               updated_at = NOW()
             RETURNING id, type, display_name, base_url, config, status, last_synced_at, created_at`,
            [req.userId, type, display_name || type, cleanUrl, encrypted, JSON.stringify(config || {})]
        );
        res.json({ success: true, data: result.rows[0] });
        // The calendar gets the family's appointments at once, not at the next change.
        if (type === 'googlecalendar') {
            const integ = await query(
                'SELECT id, family_id, type, base_url, encrypted_credentials, config FROM integrations WHERE id = $1',
                [result.rows[0].id]
            );
            void runIntegrationSync(integ.rows[0] as IntegrationRow).catch((error) => {
                if (error instanceof SyncAlreadyRunningError) return;
                logger.warn('integration.google_push_failed', { error: error instanceof Error ? error.message : String(error) });
            });
        }
    } catch {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// POST /api/integrations/:id/sync
router.post('/:id/sync', requireParent, async (req: AuthRequest, res) => {
    try {
        const integResult = await query(
            'SELECT id, family_id, type, base_url, encrypted_credentials, config FROM integrations WHERE id = $1 AND family_id = $2',
            [req.params.id, req.userId]
        );
        if (integResult.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Integration introuvable' });
        }
        try {
            const syncResult = await runIntegrationSync(integResult.rows[0] as IntegrationRow);
            res.json({ success: true, data: syncResult });
        } catch (syncError) {
            if (syncError instanceof SyncAlreadyRunningError) {
                return res.status(409).json({ success: false, error: syncError.message, code: 'SYNC_RUNNING' });
            }
            res.status(500).json({ success: false, error: syncError instanceof Error ? syncError.message : 'Sync error' });
        }
    } catch {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// PUT /api/integrations/:id/auto-sync - { hours: 0 | 1 | 6 | 24 }: sync by
// itself every so many hours, 0 for only when a parent asks (issue #176).
router.put('/:id/auto-sync', requireParent, async (req: AuthRequest, res) => {
    const hours = Number((req.body as { hours?: unknown }).hours);
    if (!(AUTO_SYNC_HOURS as readonly number[]).includes(hours)) {
        return res.status(400).json({ success: false, error: `hours must be one of ${AUTO_SYNC_HOURS.join(', ')}` });
    }
    try {
        const result = await query(
            `UPDATE integrations SET auto_sync_hours = $3, updated_at = NOW()
             WHERE id = $1 AND family_id = $2 AND (type = ANY($4::text[]) OR $3 = 0)
             RETURNING id, auto_sync_hours`,
            [req.params.id, req.userId, hours, [...AUTO_SYNC_TYPES]]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Integration introuvable' });
        }
        broadcast(req.userId!, { type: 'update', entity: 'integrations', action: 'updated' });
        res.json({ success: true, data: result.rows[0] });
    } catch {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// DELETE /api/integrations/:id
router.delete('/:id', requireParent, async (req: AuthRequest, res) => {
    try {
        // What was sent to Google is read before the integration and its records go.
        const before = await query(
            "SELECT type, encrypted_credentials FROM integrations WHERE id = $1 AND family_id = $2 AND type = 'googlecalendar'",
            [req.params.id, req.userId]
        );
        const googleSent = before.rows.length > 0 ? await sentGoogleEvents(req.params.id) : [];
        const result = await query(
            'DELETE FROM integrations WHERE id = $1 AND family_id = $2 RETURNING id, type',
            [req.params.id, req.userId]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Integration introuvable' });
        }
        // The appointments a Homebox sync made go with it.
        if (result.rows[0].type === 'homebox' && await removeHomeboxEvents(req.userId!) > 0) {
            broadcast(req.userId!, { type: 'update', entity: 'appointments', action: 'deleted' });
        }
        res.json({ success: true });
        // The events OpenFamily put in the Google calendar are taken away with it.
        if (googleSent.length > 0 && before.rows[0].encrypted_credentials) {
            void removeGoogleEvents(before.rows[0].encrypted_credentials, googleSent).catch((error) => {
                logger.warn('integration.google_cleanup_failed', { error: error instanceof Error ? error.message : String(error) });
            });
        }
    } catch {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

export default router;
