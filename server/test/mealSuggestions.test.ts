import { describe, expect, it } from 'vitest';
import { buildMealsPrompt, validateMealProposals, type MealSlot } from '../src/services/ai/assistant';

const recipes = [{ id: 'a', name: 'Soup', category: null }, { id: 'b', name: 'Pasta', category: null }];
const lunch: MealSlot = { date: '2026-01-05', meal_type: 'Déjeuner' };
const dinner: MealSlot = { date: '2026-01-05', meal_type: 'Dîner' };

describe('meal suggestions', () => {
    it('keeps one proposal per slot, lunch before dinner', () => {
        const raw = { meals: [
            { ...dinner, recipe_id: 'b' },
            { ...lunch, recipe_id: 'a' },
            { ...lunch, recipe_id: 'b' },
            { ...lunch, date: '2026-01-09', recipe_id: 'a' },
        ] };
        expect(validateMealProposals(raw, [lunch, dinner], recipes)).toEqual([
            { ...lunch, recipe_id: 'a', recipe_name: 'Soup' },
            { ...dinner, recipe_id: 'b', recipe_name: 'Pasta' },
        ]);
    });

    it('understands a missing meal type only when a single one was asked for', () => {
        const raw = { meals: [{ date: lunch.date, recipe_id: 'a' }] };
        expect(validateMealProposals(raw, [lunch], recipes)).toHaveLength(1);
        expect(validateMealProposals(raw, [lunch, dinner], recipes)).toHaveLength(0);
    });

    it('names every requested slot in the prompt', () => {
        const { user } = buildMealsPrompt({ recipes, missingSlots: [lunch, dinner], plannedMeals: [], recentRecipeIds: [] });
        expect(user).toContain('2026-01-05 Déjeuner, 2026-01-05 Dîner');
    });
});
