import { Router, Response } from 'express';
import { query } from '../db';
import { authMiddleware, AuthRequest, requireParent } from '../middleware/auth';
import { encryptCredentials, decryptCredentials } from '../utils/crypto';
import { assertSafeIntegrationUrl, UnsafeUrlError } from '../utils/urlGuard';
import {
    aiComplete, aiCompleteWithUsage, AiError, AI_TEST_TIMEOUT_MS, DEFAULT_BASE_URLS, type AiProvider, type AiSettings,
} from '../services/ai';
import { ollamaHasModel, ollamaListModels } from '../services/ai/ollama';
import {
    PARSE_SCHEMA,
    MEALS_SCHEMA,
    buildParsePrompt,
    buildMealsPrompt,
    validateParsedItems,
    validateMealProposals,
    SUGGESTED_MEAL_TYPES,
    REFINE_RECIPE_SCHEMA,
    buildRefineRecipePrompt,
    validateRefinedRecipe,
    type FamilyMemberRef,
    type RecipeRef,
} from '../services/ai/assistant';
import { getFamilyCategories } from './categories';
import logger from '../lib/logger';

const router = Router();
router.use(authMiddleware);

const PROVIDERS: AiProvider[] = ['ollama', 'openai', 'anthropic', 'gemini'];
// Listing the models of an Ollama server is quick; it is the reachability check.
const AI_MODEL_LIST_TIMEOUT_MS = 15_000;

interface AiSettingsRow {
    provider: AiProvider;
    base_url: string | null;
    encrypted_api_key: string | null;
    model: string;
    enabled: boolean;
}

const loadSettingsRow = async (userId: string): Promise<AiSettingsRow | null> => {
    const result = await query(
        'SELECT provider, base_url, encrypted_api_key, model, enabled FROM ai_settings WHERE user_id = $1',
        [userId]
    );
    return (result.rows[0] as AiSettingsRow) ?? null;
};

const decryptApiKey = (encrypted: string | null): string | null => {
    if (!encrypted) return null;
    try {
        return decryptCredentials(encrypted).api_key ?? null;
    } catch {
        return null;
    }
};

const toAiSettings = (row: AiSettingsRow): AiSettings => ({
    provider: row.provider,
    base_url: row.base_url,
    api_key: decryptApiKey(row.encrypted_api_key),
    model: row.model,
});

const handleAiError = (res: Response, error: unknown, context: string) => {
    if (error instanceof AiError) {
        // The code is machine-readable (the client maps it to a localized message);
        // `message` carries the provider detail for power users.
        return res.status(502).json({ success: false, error: error.code, message: error.message });
    }
    logger.error(`ai.${context}_error`, {
        error: error instanceof Error ? error.message : String(error),
    });
    return res.status(500).json({ success: false, error: 'Internal server error' });
};

// GET /api/ai/settings — visible to every family member; the key NEVER leaves the server.
router.get('/settings', async (req: AuthRequest, res) => {
    try {
        const row = await loadSettingsRow(req.userId!);
        if (!row) {
            return res.json({ success: true, data: { configured: false, enabled: false } });
        }
        res.json({
            success: true,
            data: {
                configured: Boolean(row.model),
                enabled: row.enabled,
                provider: row.provider,
                base_url: row.base_url,
                model: row.model,
                has_api_key: Boolean(row.encrypted_api_key),
            },
        });
    } catch (error) {
        console.error('Get AI settings error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// PUT /api/ai/settings — parents only. Empty api_key keeps the stored one,
// explicit null clears it; the key is encrypted at rest (AES-256-GCM).
router.put('/settings', requireParent, async (req: AuthRequest, res) => {
    try {
        const { provider, base_url, api_key, model, enabled } = req.body as {
            provider?: string;
            base_url?: string | null;
            api_key?: string | null;
            model?: string;
            enabled?: boolean;
        };

        if (!provider || !PROVIDERS.includes(provider as AiProvider)) {
            return res.status(400).json({ success: false, error: 'provider invalide' });
        }
        const cleanedModel = typeof model === 'string' ? model.trim().slice(0, 100) : '';
        if (!cleanedModel) {
            return res.status(400).json({ success: false, error: 'model est requis' });
        }

        // Anthropic and Gemini use their official endpoints — no base URL to store.
        let cleanedBaseUrl: string | null = null;
        if (provider !== 'anthropic' && provider !== 'gemini') {
            const rawUrl = typeof base_url === 'string' ? base_url.trim().replace(/\/+$/, '') : '';
            if (rawUrl) {
                try {
                    await assertSafeIntegrationUrl(rawUrl);
                } catch (e) {
                    return res.status(400).json({
                        success: false,
                        error: e instanceof UnsafeUrlError ? e.message : 'URL invalide',
                    });
                }
                cleanedBaseUrl = rawUrl;
            }
        }

        // api_key: undefined/'' → keep existing; explicit null → clear; string → replace.
        let encryptedKeyExpr: string | null | undefined;
        if (api_key === null) {
            encryptedKeyExpr = null;
        } else if (typeof api_key === 'string' && api_key.trim()) {
            encryptedKeyExpr = encryptCredentials({ api_key: api_key.trim() });
        } else {
            encryptedKeyExpr = undefined; // keep
        }

        const result = await query(
            `INSERT INTO ai_settings (user_id, provider, base_url, encrypted_api_key, model, enabled)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (user_id) DO UPDATE SET
               provider = EXCLUDED.provider,
               base_url = EXCLUDED.base_url,
               encrypted_api_key = CASE WHEN $7 THEN EXCLUDED.encrypted_api_key ELSE ai_settings.encrypted_api_key END,
               model = EXCLUDED.model,
               enabled = EXCLUDED.enabled,
               updated_at = NOW()
             RETURNING provider, base_url, encrypted_api_key, model, enabled`,
            [
                req.userId,
                provider,
                cleanedBaseUrl,
                encryptedKeyExpr === undefined ? null : encryptedKeyExpr,
                cleanedModel,
                enabled === undefined ? true : Boolean(enabled),
                encryptedKeyExpr !== undefined, // $7: replace/clear the key?
            ]
        );

        const row = result.rows[0] as AiSettingsRow;
        res.json({
            success: true,
            data: {
                configured: Boolean(row.model),
                enabled: row.enabled,
                provider: row.provider,
                base_url: row.base_url,
                model: row.model,
                has_api_key: Boolean(row.encrypted_api_key),
            },
        });
    } catch (error) {
        console.error('Update AI settings error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// POST /api/ai/test — parents only: trivial completion through the abstraction.
// Body fields override the saved settings so "Tester" works before saving;
// an empty api_key falls back to the stored (decrypted) one.
router.post('/test', requireParent, async (req: AuthRequest, res) => {
    try {
        const row = await loadSettingsRow(req.userId!);
        const body = req.body as { provider?: string; base_url?: string; api_key?: string; model?: string };

        const provider = (PROVIDERS.includes(body.provider as AiProvider) ? body.provider : row?.provider) as
            | AiProvider
            | undefined;
        const model = (typeof body.model === 'string' && body.model.trim()) || row?.model || '';
        if (!provider || !model) {
            return res.status(400).json({ success: false, error: 'AI_NOT_CONFIGURED' });
        }

        const settings: AiSettings = {
            provider,
            base_url:
                (typeof body.base_url === 'string' && body.base_url.trim().replace(/\/+$/, '')) ||
                row?.base_url ||
                DEFAULT_BASE_URLS[provider],
            api_key:
                (typeof body.api_key === 'string' && body.api_key.trim()) ||
                decryptApiKey(row?.encrypted_api_key ?? null),
            model: model.trim().slice(0, 100),
        };

        const startedAt = Date.now();

        // Ollama first: is there an Ollama at this address, and does it have the
        // model? Its answer names the installed ones, which a missing model's
        // error alone never says (issue #137).
        if (settings.provider === 'ollama') {
            const installed = await ollamaListModels(settings.base_url, AI_MODEL_LIST_TIMEOUT_MS);
            if (!ollamaHasModel(installed, settings.model)) {
                return res.status(502).json({
                    success: false,
                    error: 'AI_MODEL_NOT_FOUND',
                    message: installed.length > 0
                        ? `Modèles installés sur ce serveur : ${installed.slice(0, 12).join(', ')}${installed.length > 12 ? '…' : ''}`
                        : `Aucun modèle installé sur ce serveur. Sur la machine d'Ollama : ollama pull ${settings.model}`,
                });
            }
        }

        // The first call to a local model loads it, which can take a while: the
        // test waits longer than the assistant does.
        const result = await aiComplete(settings, {
            system: 'Tu es un test de connexion. Réponds uniquement en JSON.',
            user: 'Réponds avec {"ok":true}',
            jsonSchema: {
                type: 'object',
                additionalProperties: false,
                required: ['ok'],
                properties: { ok: { type: 'boolean' } },
            },
            timeoutMs: AI_TEST_TIMEOUT_MS,
        });

        if (result.ok !== true) {
            return res.status(502).json({
                success: false,
                error: 'AI_INVALID_RESPONSE',
                message: 'Le modèle a répondu, mais pas le JSON attendu',
            });
        }
        res.json({ success: true, message: 'OK', elapsed_ms: Date.now() - startedAt });
    } catch (error) {
        if (error instanceof AiError) {
            // The settings page shows the reason once; the server log keeps it.
            logger.warn('ai.test_failed', {
                provider: (req.body as { provider?: unknown })?.provider,
                code: error.code,
                reason: error.message,
            });
        }
        handleAiError(res, error, 'test');
    }
});

/** Loads + checks configured & enabled settings, or sends the 4xx response. */
const requireConfiguredAi = async (req: AuthRequest, res: Response): Promise<AiSettings | null> => {
    const row = await loadSettingsRow(req.userId!);
    if (!row || !row.model) {
        res.status(400).json({ success: false, error: 'AI_NOT_CONFIGURED' });
        return null;
    }
    if (!row.enabled) {
        res.status(400).json({ success: false, error: 'AI_DISABLED' });
        return null;
    }
    return toAiSettings(row);
};

// POST /api/ai/parse — any member: natural-language note → validated proposals.
// Nothing is saved: the client confirms then POSTs to the existing endpoints.
router.post('/parse', async (req: AuthRequest, res) => {
    try {
        const settings = await requireConfiguredAi(req, res);
        if (!settings) return;

        const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
        if (!text) {
            return res.status(400).json({ success: false, error: 'text est requis' });
        }

        const membersResult = await query(
            'SELECT id, name FROM family_members WHERE user_id = $1 ORDER BY name',
            [req.userId]
        );
        const members = membersResult.rows as FamilyMemberRef[];
        // Offer the family's own (possibly customized) category lists to the model.
        const familyCategories = await getFamilyCategories(req.userId!);

        const raw = await aiComplete(settings, {
            system: buildParsePrompt(members, familyCategories.shopping, familyCategories.budget),
            user: text.slice(0, 2000),
            jsonSchema: PARSE_SCHEMA,
        });

        const items = validateParsedItems(raw, members, familyCategories.shopping, familyCategories.budget);
        // What the model sent but could not be used (no title, an appointment
        // without a valid time...): the review screen says so rather than
        // dropping it in silence.
        const sent = Array.isArray(raw.items) ? Math.min(raw.items.length, 20) : 0;
        res.json({ success: true, data: { items, skipped: Math.max(0, sent - items.length) } });
    } catch (error) {
        handleAiError(res, error, 'parse');
    }
});

// POST /api/ai/suggest-meals — any member: propose lunches and/or dinners for the week's empty
// 'Dîner' slots, using only the family's own recipes. Nothing is saved.
router.post('/suggest-meals', async (req: AuthRequest, res) => {
    try {
        const settings = await requireConfiguredAi(req, res);
        if (!settings) return;

        const weekStart = typeof req.body?.week_start === 'string' ? req.body.week_start.trim() : '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
            return res.status(400).json({ success: false, error: 'week_start (YYYY-MM-DD) est requis' });
        }

        const recipesResult = await query(
            'SELECT id, name, category FROM recipes WHERE user_id = $1 ORDER BY name',
            [req.userId]
        );
        const recipes = recipesResult.rows as RecipeRef[];
        if (recipes.length < 5) {
            return res.status(422).json({ success: false, error: 'AI_NOT_ENOUGH_RECIPES' });
        }

        // The 7 days of the requested week (noon avoids DST edge cases).
        const start = new Date(`${weekStart}T12:00:00`);
        if (Number.isNaN(start.getTime())) {
            return res.status(400).json({ success: false, error: 'week_start invalide' });
        }
        const pad2 = (n: number) => String(n).padStart(2, '0');
        const isoOf = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
        const weekDates: string[] = [];
        for (let i = 0; i < 7; i++) {
            const d = new Date(start);
            d.setDate(d.getDate() + i);
            weekDates.push(isoOf(d));
        }
        const weekEnd = weekDates[6];

        // Which meals to fill; dinners only when the request does not say.
        const asked: unknown[] = Array.isArray(req.body?.meal_types) ? req.body.meal_types : ['Dîner'];
        const mealTypes = SUGGESTED_MEAL_TYPES.filter((type) => asked.includes(type));
        if (mealTypes.length === 0) {
            return res.status(400).json({ success: false, error: 'meal_types invalide' });
        }

        // Meals already planned that week (any slot with a recipe or custom meal counts).
        const plannedResult = await query(
            `SELECT mp.date, mp.meal_type, mp.recipe_id, mp.custom_meal, r.name AS recipe_name
             FROM meal_plans mp
             LEFT JOIN recipes r ON mp.recipe_id = r.id
             WHERE mp.user_id = $1 AND mp.meal_type = ANY($2) AND mp.date >= $3 AND mp.date <= $4`,
            [req.userId, mealTypes, weekStart, weekEnd]
        );
        const plannedMeals = plannedResult.rows.map((r: any) => ({
            date: r.date as string,
            meal_type: r.meal_type as (typeof mealTypes)[number],
            name: (r.recipe_name as string) || (r.custom_meal as string) || '-',
        }));
        const taken = new Set(plannedMeals.map((p) => `${p.date}|${p.meal_type}`));
        const missingSlots = weekDates
            .flatMap((date) => mealTypes.map((meal_type) => ({ date, meal_type })))
            .filter((slot) => !taken.has(`${slot.date}|${slot.meal_type}`));
        if (missingSlots.length === 0) {
            return res.json({ success: true, data: { proposals: [] } });
        }

        // Recipes used during the previous 2 weeks → avoid repeats.
        const prevStart = new Date(start);
        prevStart.setDate(prevStart.getDate() - 14);
        const prevEnd = new Date(start);
        prevEnd.setDate(prevEnd.getDate() - 1);
        const recentResult = await query(
            `SELECT DISTINCT recipe_id FROM meal_plans
             WHERE user_id = $1 AND recipe_id IS NOT NULL AND date >= $2 AND date <= $3`,
            [req.userId, isoOf(prevStart), isoOf(prevEnd)]
        );
        const recentRecipeIds = recentResult.rows.map((r: any) => r.recipe_id as string);

        const { system, user } = buildMealsPrompt({ recipes, missingSlots, plannedMeals, recentRecipeIds });
        // Lunch and dinner are twice the answer: give a local model the time for it.
        const timeoutMs = mealTypes.length > 1 ? AI_TEST_TIMEOUT_MS : undefined;
        const raw = await aiComplete(settings, { system, user, jsonSchema: MEALS_SCHEMA, timeoutMs });

        const proposals = validateMealProposals(raw, missingSlots, recipes);
        res.json({ success: true, data: { proposals } });
    } catch (error) {
        handleAiError(res, error, 'suggest_meals');
    }
});

// POST /api/ai/refine-recipe — any member: tidy up a rough recipe into the shape
// the recipe form expects. Nothing is saved; the client prefills the form.
// `usage` travels NEXT TO the recipe, never inside it: it is diagnostics, not data.
router.post('/refine-recipe', async (req: AuthRequest, res) => {
    try {
        const settings = await requireConfiguredAi(req, res);
        if (!settings) return;

        const { text, name, description, ingredients, instructions } = req.body as {
            text?: unknown; name?: unknown; description?: unknown;
            ingredients?: unknown; instructions?: unknown;
        };

        const asLines = (value: unknown): string =>
            Array.isArray(value) ? value.filter((v) => typeof v === 'string').join('\n')
                : typeof value === 'string' ? value : '';

        // Either a raw pasted block, or the fields currently in the form.
        const rawText = typeof text === 'string' ? text.trim() : '';
        const recipeText = rawText || [
            typeof name === 'string' ? name : '',
            typeof description === 'string' ? description : '',
            asLines(ingredients),
            asLines(instructions),
        ].filter(Boolean).join('\n');

        if (!recipeText.trim()) {
            return res.status(400).json({ success: false, error: 'text est requis' });
        }

        // Offer the family's own (possibly customized) recipe categories to the model.
        const familyCategories = await getFamilyCategories(req.userId!);

        const { data: raw, usage } = await aiCompleteWithUsage(settings, {
            system: buildRefineRecipePrompt(familyCategories.recipe),
            user: recipeText.slice(0, 6000),
            jsonSchema: REFINE_RECIPE_SCHEMA,
        });

        const recipe = validateRefinedRecipe(raw, familyCategories.recipe);
        res.json({ success: true, data: { recipe }, usage });
    } catch (error) {
        handleAiError(res, error, 'refine_recipe');
    }
});

export default router;
