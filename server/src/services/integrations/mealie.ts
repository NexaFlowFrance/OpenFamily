import { decryptCredentials } from '../../utils/crypto';
import { safeFetch } from '../../lib/safeFetch';
import { instructionLine } from '../../lib/recipeLines';
import { forEachLimited, parseDurationMinutes, saveSyncedRecipe } from '../../lib/recipeSync';
import { addImportedShoppingItem } from '../../lib/importedShopping';

// Outbound Mealie calls go through safeFetch: redirects are re-validated on every
// hop (no SSRF bypass via a 302 to an internal/metadata address) and each request
// is bounded by a hard timeout.
const MEALIE_TIMEOUT_MS = 15_000;

interface MealieIngredient {
    note?: string | null;
    quantity?: number | null;
    unit?: { name?: string | null } | null;
    food?: { name?: string | null } | null;
    /** Mealie's own rendering of the line ("2 cups pasta"), parsed or not. */
    display?: string | null;
    originalText?: string | null;
}

interface MealieRecipe {
    slug: string;
    name: string;
    description?: string | null;
    recipeServings?: number | null;
    prepTime?: string | null;
    cookTime?: string | null;
    performTime?: string | null;
    recipeCategory?: { name: string }[] | null;
    tags?: { name: string }[] | null;
    recipeIngredient?: MealieIngredient[] | null;
    recipeInstructions?: { title?: string | null; text?: string | null }[] | null;
    image?: string | null;
}

// Mealie v2 uses snake_case in the list response
interface MealieListResponse {
    items: MealieRecipe[];
    total_pages?: number;  // v2
    totalPages?: number;   // v1 fallback
    page: number;
    per_page: number;
    total: number;
}

/** One ingredient as a line: Mealie's rendering when it has one, else quantity, unit and food (or the note). */
function mealieIngredientLine(ing: MealieIngredient): string {
    const display = (ing.display ?? '').trim();
    if (display) return display;
    const parts: string[] = [];
    if (ing.quantity) parts.push(String(ing.quantity));
    if (ing.unit?.name) parts.push(ing.unit.name);
    if (ing.food?.name) parts.push(ing.food.name);
    if (ing.note && (!ing.food?.name || parts.length === 0)) parts.push(ing.note);
    return parts.join(' ').trim() || (ing.originalText ?? '').trim();
}

interface MealieShoppingItem {
    id: string;
    checked?: boolean | null;
    quantity?: number | null;
    note?: string | null;
    unit?: { name?: string | null; pluralName?: string | null; abbreviation?: string | null; useAbbreviation?: boolean | null } | null;
    food?: { name?: string | null; pluralName?: string | null } | null;
}

const NOTE_UNITS = 'kg|g|mg|l|ml|cl|dl|oz|lbs?|cups?|tbsp|tsp|pinch(?:es)?|cloves?|cans?|packs?|c\\.\\s*à\\s*[sc]\\.?';

/**
 * A free note of Mealie's list ("2 cups flour", "500 g farine", "3 eggs"):
 * the amount and unit it starts with, and the rest as the name.
 */
export function splitMealieNote(note: string): { name: string; quantity: number | null; unit: string | null } {
    const text = note.replace(/\s+/g, ' ').trim();
    const match = new RegExp(`^(\\d+/\\d+|\\d+(?:[.,]\\d+)?)\\s*(?:(${NOTE_UNITS})(?=\\s|$))?\\s*(?:de\\s+|d'|of\\s+)?`, 'i').exec(text);
    if (!match || match[0].length >= text.length) return { name: text, quantity: null, unit: null };
    const [whole, fraction] = match[1].split('/');
    const quantity = fraction ? Number(whole) / Number(fraction) : Number(match[1].replace(',', '.'));
    if (!Number.isFinite(quantity) || quantity <= 0) return { name: text, quantity: null, unit: null };
    const name = text.slice(match[0].length).trim();
    return { name: name.charAt(0).toUpperCase() + name.slice(1), quantity: Math.round(quantity * 100) / 100, unit: match[2] ?? null };
}

/**
 * One line of Mealie's list for OpenFamily's: the food's name with the amount
 * and unit Mealie parsed, or, for a line Mealie keeps as a free note, what the
 * note starts with (issue #177).
 */
export function mealieShoppingLine(item: MealieShoppingItem): { name: string; quantity: number | null; unit: string | null; notes: string | null } | null {
    const note = (item.note ?? '').trim();
    const food = item.food?.name?.trim();
    const amount = item.quantity && item.quantity > 0 ? Math.round(item.quantity * 100) / 100 : null;
    if (food) {
        const plural = amount !== null && amount > 1 && item.food?.pluralName?.trim();
        const unit = item.unit
            ? ((item.unit.useAbbreviation && item.unit.abbreviation?.trim())
                || (amount !== null && amount !== 1 && item.unit.pluralName?.trim())
                || item.unit.name?.trim() || null)
            : null;
        return { name: plural || food, quantity: amount, unit: amount !== null ? unit : null, notes: note || null };
    }
    if (!note) return null;
    const split = splitMealieNote(note);
    return { name: split.name, quantity: split.quantity, unit: split.unit, notes: null };
}

/**
 * The lines still to buy on every Mealie shopping list. Mealie 2 keeps lists
 * per household, Mealie 1 per group.
 */
async function fetchMealieShoppingItems(baseUrl: string, headers: Record<string, string>): Promise<MealieShoppingItem[]> {
    for (const scope of ['households', 'groups']) {
        const resp = await safeFetch(`${baseUrl}/api/${scope}/shopping/lists?page=1&perPage=-1`, { headers, timeoutMs: MEALIE_TIMEOUT_MS });
        if (resp.status === 404) continue;
        if (!resp.ok) throw new Error(`Mealie API error ${resp.status}`);
        const lists = (await resp.json() as { items?: { id: string }[] }).items ?? [];
        const items: MealieShoppingItem[] = [];
        for (const list of lists) {
            const listResp = await safeFetch(`${baseUrl}/api/${scope}/shopping/lists/${encodeURIComponent(list.id)}`, { headers, timeoutMs: MEALIE_TIMEOUT_MS });
            if (!listResp.ok) throw new Error(`Mealie API error ${listResp.status}`);
            const detail = await listResp.json() as { listItems?: MealieShoppingItem[] };
            items.push(...(detail.listItems ?? []).filter((item) => !item.checked));
        }
        return items;
    }
    return [];
}

export async function testMealieConnection(baseUrl: string, apiKey: string): Promise<{ success: boolean; message: string }> {
    try {
        const resp = await safeFetch(`${baseUrl}/api/app/about`, {
            headers: { 'Authorization': `Bearer ${apiKey}` },
            timeoutMs: MEALIE_TIMEOUT_MS,
        });
        if (resp.ok) {
            const data = await resp.json() as { version?: string };
            return { success: true, message: `Connecté a Mealie ${data.version || ''}`.trim() };
        }
        if (resp.status === 401) return { success: false, message: 'Clé API incorrecte' };
        return { success: false, message: `Erreur HTTP ${resp.status}` };
    } catch (e) {
        return { success: false, message: e instanceof Error ? e.message : 'Impossible de joindre le serveur' };
    }
}

export async function syncMealie(
    integrationId: string,
    userId: string,
    baseUrl: string,
    encryptedCredentials: string
): Promise<{ imported: number; errors: number; shopping: number }> {
    const creds = decryptCredentials(encryptedCredentials);
    const apiKey = creds.apiKey;
    if (!apiKey) throw new Error('Clé API manquante');

    const headers = { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' };

    let page = 1;
    let imported = 0;
    let errors = 0;

    // The list gives each recipe's slug, name and description only: the
    // ingredients and steps come from the recipe's own endpoint.
    while (true) {
        const resp = await safeFetch(`${baseUrl}/api/recipes?page=${page}&perPage=50`, { headers, timeoutMs: MEALIE_TIMEOUT_MS });
        if (!resp.ok) throw new Error(`Mealie API error ${resp.status}`);

        const data = await resp.json() as MealieListResponse;
        if (!data.items || data.items.length === 0) break;

        // Support both Mealie v1 (totalPages) and v2 (total_pages)
        const totalPages = data.total_pages ?? data.totalPages ?? 1;

        await forEachLimited(data.items, 4, async (summary) => {
            try {
                const detailResp = await safeFetch(`${baseUrl}/api/recipes/${encodeURIComponent(summary.slug)}`, { headers, timeoutMs: MEALIE_TIMEOUT_MS });
                if (!detailResp.ok) throw new Error(`Mealie API error ${detailResp.status}`);
                const recipe = { ...summary, ...(await detailResp.json() as MealieRecipe) };

                const outcome = await saveSyncedRecipe(userId, {
                    name: recipe.name,
                    category: recipe.recipeCategory?.[0]?.name || recipe.tags?.[0]?.name || 'Autre',
                    description: recipe.description || null,
                    ingredients: (recipe.recipeIngredient || []).map(mealieIngredientLine).filter(Boolean),
                    instructions: (recipe.recipeInstructions || []).map((step) => instructionLine(step.text)).filter(Boolean),
                    prepTime: parseDurationMinutes(recipe.prepTime),
                    cookTime: parseDurationMinutes(recipe.performTime) ?? parseDurationMinutes(recipe.cookTime),
                    servings: recipe.recipeServings || null,
                    imageUrl: recipe.image ? `${baseUrl}/api/media/recipes/${recipe.slug}/images/min-original.webp` : null,
                });
                if (outcome !== 'skipped') imported++;
            } catch {
                errors++;
            }
        });

        if (page >= totalPages) break;
        page++;
    }

    // The shopping lists: each line still to buy comes over once.
    let shopping = 0;
    for (const item of await fetchMealieShoppingItems(baseUrl, headers)) {
        try {
            const line = mealieShoppingLine(item);
            if (!line || !line.name) continue;
            if (await addImportedShoppingItem(integrationId, userId, `shopping:${item.id}`, line)) shopping++;
        } catch {
            errors++;
        }
    }

    return { imported, errors, shopping };
}
