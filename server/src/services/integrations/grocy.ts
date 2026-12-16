import { query } from '../../db';
import { decryptCredentials } from '../../utils/crypto';
import { safeFetch } from '../../lib/safeFetch';
import { addImportedShoppingItem } from '../../lib/importedShopping';

// Outbound Grocy calls go through safeFetch: redirects are re-validated on every
// hop (no SSRF bypass via a 302 to an internal/metadata address) and each request
// is bounded by a hard timeout.
const GROCY_TIMEOUT_MS = 15_000;

/** Grocy writes this date for a product that never goes bad. */
const NEVER_EXPIRES = '2999-12-31';

// Grocy answers numbers as numbers or as strings, depending on its version.
type Num = number | string | null | undefined;

interface GrocyShoppingItem {
    id: Num;
    product_id: Num;
    amount: Num;
    qu_id?: Num;
    note?: string | null;
}

interface GrocyProduct {
    id: Num;
    name: string;
    location_id?: Num;
    qu_id_stock?: Num;
    qu_id_purchase?: Num;
}

interface GrocyQuantityUnit {
    id: Num;
    name: string;
    name_plural?: string | null;
}

interface GrocyLocation {
    id: Num;
    name: string;
    is_freezer?: Num;
}

interface GrocyStockEntry {
    product_id: Num;
    amount: Num;
    best_before_date?: string | null;
    product?: GrocyProduct | null;
}

const key = (value: Num): string => (value === null || value === undefined ? '' : String(value));
const num = (value: Num): number => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
};

/** A unit's name, in the plural when there is more than one. */
function unitName(units: Map<string, GrocyQuantityUnit>, id: Num, amount: number): string | null {
    const unit = units.get(key(id));
    if (!unit) return null;
    return (amount !== 1 && unit.name_plural ? unit.name_plural : unit.name) || null;
}

/**
 * Where an item goes in OpenFamily's pantry: Grocy marks its freezers, and a
 * fridge is recognised by its name in the languages of the app. Anything else
 * is a cupboard.
 */
export function pantryLocation(location: GrocyLocation | undefined): 'fridge' | 'freezer' | 'cupboard' {
    if (!location) return 'cupboard';
    if (num(location.is_freezer) === 1) return 'freezer';
    if (/fridge|refrigerator|frigo|r[ée]frig|k[üu]hl|nevera|frigor|geladeira|холод|冰箱|冷蔵/i.test(location.name)) return 'fridge';
    return 'cupboard';
}

export async function testGrocyConnection(baseUrl: string, apiKey: string): Promise<{ success: boolean; message: string }> {
    try {
        const resp = await safeFetch(`${baseUrl}/api/system/info`, {
            headers: { 'GROCY-API-KEY': apiKey },
            timeoutMs: GROCY_TIMEOUT_MS,
        });
        if (resp.ok) {
            const data = await resp.json() as { grocy_version?: { Version: string } };
            return { success: true, message: `Connecte a Grocy ${data.grocy_version?.Version || ''}`.trim() };
        }
        return { success: false, message: `Erreur HTTP ${resp.status}` };
    } catch (e) {
        return { success: false, message: e instanceof Error ? e.message : 'Impossible de joindre le serveur' };
    }
}

/**
 * Brings over Grocy's shopping list (what is not bought yet, with its amount
 * and unit, each item once) and its stock, which fills the pantry: one pantry
 * item per product in stock, kept up to date at each sync and removed when
 * the product is no longer in stock. Pantry items added by hand are left alone.
 */
export async function syncGrocy(
    integrationId: string,
    userId: string,
    baseUrl: string,
    encryptedCredentials: string
): Promise<{ imported: number; errors: number; stock: number }> {
    const creds = decryptCredentials(encryptedCredentials);
    const apiKey = creds.apiKey;
    if (!apiKey) throw new Error('Cle API manquante');

    const headers = { 'GROCY-API-KEY': apiKey, 'Content-Type': 'application/json' };
    const get = async <T>(path: string, required: boolean): Promise<T[]> => {
        const resp = await safeFetch(`${baseUrl}${path}`, { headers, timeoutMs: GROCY_TIMEOUT_MS });
        if (!resp.ok) {
            if (required) throw new Error(`Grocy API error: ${resp.status}`);
            return [];
        }
        const data = await resp.json();
        return Array.isArray(data) ? data as T[] : [];
    };

    const [items, products, units, locations, stock] = await Promise.all([
        get<GrocyShoppingItem>('/api/objects/shopping_list?query[]=done=0', true),
        get<GrocyProduct>('/api/objects/products', false),
        get<GrocyQuantityUnit>('/api/objects/quantity_units', false),
        get<GrocyLocation>('/api/objects/locations', false),
        get<GrocyStockEntry>('/api/stock', true),
    ]);
    const productMap = new Map(products.map((p) => [key(p.id), p]));
    const unitMap = new Map(units.map((u) => [key(u.id), u]));
    const locationMap = new Map(locations.map((l) => [key(l.id), l]));

    let imported = 0;
    let errors = 0;

    // The shopping list. An item without a product is a free note in Grocy.
    for (const item of items) {
        try {
            const product = productMap.get(key(item.product_id));
            const name = (product?.name || item.note || '').trim();
            if (!name) continue;
            const amount = num(item.amount);
            const added = await addImportedShoppingItem(integrationId, userId, `item:${key(item.id)}`, {
                name,
                quantity: amount > 0 ? amount : null,
                unit: amount > 0 ? unitName(unitMap, item.qu_id ?? product?.qu_id_purchase, amount) : null,
                notes: product && item.note ? item.note : null,
            });
            if (added) imported++;
        } catch {
            errors++;
        }
    }

    // The stock, into the pantry.
    const inStock: string[] = [];
    for (const entry of stock) {
        try {
            const productId = key(entry.product_id);
            const product = entry.product ?? productMap.get(productId);
            const amount = num(entry.amount);
            if (!productId || !product?.name || amount <= 0) continue;
            inStock.push(productId);
            const expires = entry.best_before_date && entry.best_before_date.slice(0, 10) !== NEVER_EXPIRES
                ? entry.best_before_date.slice(0, 10)
                : null;
            const values = [
                userId,
                productId,
                product.name.slice(0, 255),
                amount,
                unitName(unitMap, product.qu_id_stock, amount),
                pantryLocation(locationMap.get(key(product.location_id))),
                expires,
            ];
            const updated = await query(
                `UPDATE pantry_items SET name = $3, quantity = $4, unit = $5, location = $6, expires_on = $7, updated_at = NOW()
                 WHERE user_id = $1 AND grocy_product_id = $2`,
                values
            );
            if ((updated.rowCount ?? 0) > 0) continue;
            // A pantry item of the same name, added by hand before Grocy was
            // connected, becomes this product's rather than a second line.
            const linked = await query(
                `UPDATE pantry_items SET grocy_product_id = $2, name = $3, quantity = $4, unit = $5, location = $6, expires_on = $7, updated_at = NOW()
                 WHERE id = (SELECT id FROM pantry_items
                             WHERE user_id = $1 AND grocy_product_id IS NULL AND LOWER(name) = LOWER($3)
                             ORDER BY created_at LIMIT 1)`,
                values
            );
            if ((linked.rowCount ?? 0) > 0) continue;
            await query(
                `INSERT INTO pantry_items (user_id, grocy_product_id, name, quantity, unit, location, expires_on)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                values
            );
        } catch {
            errors++;
        }
    }
    // What Grocy no longer has in stock leaves the pantry.
    await query(
        `DELETE FROM pantry_items
         WHERE user_id = $1 AND grocy_product_id IS NOT NULL AND NOT (grocy_product_id = ANY($2::text[]))`,
        [userId, inStock]
    );

    return { imported, errors, stock: inStock.length };
}
