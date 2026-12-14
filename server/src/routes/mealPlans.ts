import { Router } from 'express';
import { getClient, query } from '../db';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { toNullIfEmpty } from '../lib/normalize';
import { broadcast } from '../lib/broadcaster';

const router = Router();
router.use(authMiddleware);

const ensureRecipeBelongsToUser = async (recipeId: string | null, userId: string) => {
    if (!recipeId) {
        return;
    }

    const recipe = await query('SELECT id FROM recipes WHERE id = $1 AND user_id = $2', [recipeId, userId]);
    if (recipe.rows.length === 0) {
        throw new Error('INVALID_RECIPE');
    }
};

const mapMealPlanRow = (row: any) => ({
    ...row,
    recipe: row.recipe_id
        ? {
            id: row.recipe_id,
            name: row.recipe_name,
            category: row.recipe_category,
            image_url: row.recipe_image,
        }
        : null,
});

// Get meal plans for a date range
router.get('/', async (req: AuthRequest, res) => {
    try {
        const { start_date, end_date } = req.query;

        let queryText = `
      SELECT mp.*, r.name as recipe_name, r.category as recipe_category, r.image_url as recipe_image
      FROM meal_plans mp
      LEFT JOIN recipes r ON mp.recipe_id = r.id
      WHERE mp.user_id = $1
    `;
        const params: any[] = [req.userId];

        if (start_date) {
            params.push(start_date);
            queryText += ` AND mp.date >= $${params.length}`;
        }

        if (end_date) {
            params.push(end_date);
            queryText += ` AND mp.date <= $${params.length}`;
        }

        queryText += ' ORDER BY mp.date ASC, mp.meal_type ASC';

        const result = await query(queryText, params);
        res.json({ success: true, data: result.rows.map(mapMealPlanRow) });
    } catch (error) {
        console.error('Get meal plans error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Create or update meal plan by unique slot
router.post('/', async (req: AuthRequest, res) => {
    try {
        const { date, meal_type, recipe_id, custom_meal, notes } = req.body;
        const cleanedDate = toNullIfEmpty(date);
        const cleanedMealType = toNullIfEmpty(meal_type);
        const cleanedRecipeId = toNullIfEmpty(recipe_id) as string | null;

        if (!cleanedDate || !cleanedMealType) {
            return res.status(400).json({ success: false, error: 'date and meal_type are required' });
        }

        await ensureRecipeBelongsToUser(cleanedRecipeId, req.userId!);

        const result = await query(
            `INSERT INTO meal_plans (user_id, date, meal_type, recipe_id, custom_meal, notes)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, date, meal_type)
       DO UPDATE SET recipe_id = EXCLUDED.recipe_id,
                     custom_meal = EXCLUDED.custom_meal,
                     notes = EXCLUDED.notes
       RETURNING *`,
            [req.userId, cleanedDate, cleanedMealType, cleanedRecipeId, toNullIfEmpty(custom_meal), toNullIfEmpty(notes)]
        );

        const withRecipe = await query(
            `SELECT mp.*, r.name as recipe_name, r.category as recipe_category, r.image_url as recipe_image
       FROM meal_plans mp
       LEFT JOIN recipes r ON mp.recipe_id = r.id
       WHERE mp.id = $1 AND mp.user_id = $2`,
            [result.rows[0].id, req.userId]
        );

        broadcast(req.userId!, { type: 'update', entity: 'meal-plans', action: 'created' });
        res.json({ success: true, data: mapMealPlanRow(withRecipe.rows[0]) });
    } catch (error) {
        if (error instanceof Error && error.message === 'INVALID_RECIPE') {
            return res.status(400).json({ success: false, error: 'Recipe not found' });
        }

        console.error('Create meal plan error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// Update meal plan by id
router.put('/:id', async (req: AuthRequest, res) => {
    try {
        const { id } = req.params;
        const { date, meal_type, recipe_id, custom_meal, notes } = req.body;

        const updates: string[] = [];
        const values: any[] = [];

        const pushUpdate = (field: string, value: any) => {
            values.push(value);
            updates.push(`${field} = $${values.length}`);
        };

        if (date !== undefined) {
            const cleanedDate = toNullIfEmpty(date);
            if (!cleanedDate) {
                return res.status(400).json({ success: false, error: 'date cannot be empty' });
            }
            pushUpdate('date', cleanedDate);
        }

        if (meal_type !== undefined) {
            const cleanedMealType = toNullIfEmpty(meal_type);
            if (!cleanedMealType) {
                return res.status(400).json({ success: false, error: 'meal_type cannot be empty' });
            }
            pushUpdate('meal_type', cleanedMealType);
        }

        if (recipe_id !== undefined) {
            const cleanedRecipeId = toNullIfEmpty(recipe_id) as string | null;
            await ensureRecipeBelongsToUser(cleanedRecipeId, req.userId!);
            pushUpdate('recipe_id', cleanedRecipeId);
        }

        if (custom_meal !== undefined) {
            pushUpdate('custom_meal', toNullIfEmpty(custom_meal));
        }

        if (notes !== undefined) {
            pushUpdate('notes', toNullIfEmpty(notes));
        }

        if (updates.length === 0) {
            return res.status(400).json({ success: false, error: 'No fields to update' });
        }

        const result = await query(
            `UPDATE meal_plans
       SET ${updates.join(', ')}
       WHERE id = $${values.length + 1} AND user_id = $${values.length + 2}
       RETURNING id`,
            [...values, id, req.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Meal plan not found' });
        }

        const withRecipe = await query(
            `SELECT mp.*, r.name as recipe_name, r.category as recipe_category, r.image_url as recipe_image
       FROM meal_plans mp
       LEFT JOIN recipes r ON mp.recipe_id = r.id
       WHERE mp.id = $1 AND mp.user_id = $2`,
            [id, req.userId]
        );

        broadcast(req.userId!, { type: 'update', entity: 'meal-plans', action: 'updated' });
        res.json({ success: true, data: mapMealPlanRow(withRecipe.rows[0]) });
    } catch (error) {
        if (error instanceof Error && error.message === 'INVALID_RECIPE') {
            return res.status(400).json({ success: false, error: 'Recipe not found' });
        }

        console.error('Update meal plan error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Moves a meal to another slot, a day and a meal of the day. A meal already
 * there takes the moved one's place: the two swap, in one go, since a slot
 * holds one meal. For dragging meals around the planner (issue #174).
 */
router.post('/:id/move', async (req: AuthRequest, res) => {
    const date = typeof req.body?.date === 'string' ? req.body.date.trim() : '';
    const mealType = typeof req.body?.meal_type === 'string' ? req.body.meal_type.trim() : '';
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) {
        return res.status(404).json({ success: false, error: 'Meal plan not found' });
    }
    if (!ISO_DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || !mealType || mealType.length > 50) {
        return res.status(400).json({ success: false, error: 'date (YYYY-MM-DD) and meal_type are required' });
    }

    const client = await getClient();
    try {
        await client.query('BEGIN');
        const source = await client.query(
            `SELECT id, to_char(date, 'YYYY-MM-DD') AS date, meal_type
             FROM meal_plans WHERE id = $1 AND user_id = $2 FOR UPDATE`,
            [req.params.id, req.userId]
        );
        if (source.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, error: 'Meal plan not found' });
        }
        const from = source.rows[0];
        const target = await client.query(
            `SELECT id FROM meal_plans
             WHERE user_id = $1 AND date = $2 AND meal_type = $3 AND id <> $4 FOR UPDATE`,
            [req.userId, date, mealType, from.id]
        );
        const swapped = target.rows[0]?.id as string | undefined;
        if (swapped) {
            // Out of the way first: a slot takes one meal at a time, even
            // within a transaction. No one sees the empty meal type.
            await client.query("UPDATE meal_plans SET meal_type = '' WHERE id = $1", [swapped]);
        }
        await client.query(
            'UPDATE meal_plans SET date = $1, meal_type = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3',
            [date, mealType, from.id]
        );
        if (swapped) {
            await client.query(
                'UPDATE meal_plans SET date = $1, meal_type = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3',
                [from.date, from.meal_type, swapped]
            );
        }
        await client.query('COMMIT');

        broadcast(req.userId!, { type: 'update', entity: 'meal-plans', action: 'updated' });
        return res.json({ success: true, data: { id: from.id, swapped_with: swapped ?? null } });
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        console.error('Move meal plan error:', error);
        return res.status(500).json({ success: false, error: 'Internal server error' });
    } finally {
        client.release();
    }
});

// Delete meal plan
router.delete('/:id', async (req: AuthRequest, res) => {
    try {
        const { id } = req.params;

        const result = await query(
            'DELETE FROM meal_plans WHERE id = $1 AND user_id = $2 RETURNING id',
            [id, req.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Meal plan not found' });
        }

        broadcast(req.userId!, { type: 'update', entity: 'meal-plans', action: 'deleted' });
        res.json({ success: true, message: 'Meal plan deleted' });
    } catch (error) {
        console.error('Delete meal plan error:', error);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

export default router;
