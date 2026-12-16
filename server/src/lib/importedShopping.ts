import { query } from '../db';

export interface ImportedShoppingItem {
    name: string;
    quantity: number | null;
    unit: string | null;
    notes: string | null;
}

/**
 * Puts an item of another program's shopping list (Grocy, Mealie) on the
 * family's list, once: its id there is remembered, so an item ticked or
 * removed here does not come back at the next sync, which may run by itself.
 * An item whose name is already on the list, not ticked, is not added twice.
 * Returns whether a line was added.
 */
export async function addImportedShoppingItem(
    integrationId: string,
    userId: string,
    externalId: string,
    item: ImportedShoppingItem
): Promise<boolean> {
    const claimed = await query(
        `INSERT INTO integration_imported_items (integration_id, external_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING RETURNING external_id`,
        [integrationId, externalId]
    );
    if (claimed.rows.length === 0) return false;

    const name = item.name.trim().slice(0, 255);
    const existing = await query(
        'SELECT id FROM shopping_items WHERE user_id = $1 AND LOWER(name) = LOWER($2) AND is_checked = false',
        [userId, name]
    );
    if (existing.rows.length > 0) return false;

    await query(
        `INSERT INTO shopping_items (user_id, name, category, quantity, unit, notes, is_checked)
         VALUES ($1, $2, 'Autre', $3, $4, $5, false)`,
        [userId, name, item.quantity, item.unit ? item.unit.slice(0, 50) : null, item.notes]
    );
    return true;
}
