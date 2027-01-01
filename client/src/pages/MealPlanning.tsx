import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useWebSocketUpdates } from '../hooks/useWebSocketUpdates';
import { api } from '../lib/api';
import { Plus, ChevronLeft, ChevronRight, Edit2, Trash2, ShoppingCart, Sparkles, Loader2, UtensilsCrossed, Download, BookOpen, GripVertical } from 'lucide-react';
import { Card, CardContent, Button, Dialog, Input, Select, Textarea, useToast } from '../components/ui';
import { format, startOfWeek, endOfWeek, eachDayOfInterval, addWeeks, subWeeks, isToday } from 'date-fns';
import { dateLocale, weekStartsOn, datePattern, formatNumber } from '../i18n/format';
import { parseIngredientForShopping } from '../lib/ingredientParser';
import { foldText } from '../lib/textSearch';
import { useAiEnabled } from '../lib/aiStatus';
import { useAuth } from '../contexts/AuthContext';
import { aiErrorMessage } from '../components/app/MagicInput';

interface MealPlan {
    id: string;
    date: string;
    meal_type: string;
    recipe_id?: string;
    custom_meal?: string;
    notes?: string;
    recipe?: {
        id: string;
        name: string;
    };
}

interface Recipe {
    id: string;
    name: string;
    category: string;
    ingredients?: string[];
    tags?: string[];
}

interface IngredientLine {
    key: string; // the product's name, lowercase, and its unit
    label: string; // the product's name (lib/ingredientParser)
    count: number; // occurrences across the shown weeks' recipe meals
    // The amounts added up when every line said one, in the same unit.
    quantity: number | null;
    unit: string | null;
    recipeNames: string[];
    alreadyOnList: boolean;
}

const MEAL_TYPES = ['Petit-déjeuner', 'Déjeuner', 'Dîner', 'Snack'];
// The meals the assistant can fill, one of them or both.
const SUGGEST_CHOICES = [['Déjeuner'], ['Dîner'], ['Déjeuner', 'Dîner']];
const proposalKey = (p: { date: string; meal_type: string }) => `${p.date}|${p.meal_type}`;

// How many weeks the planner shows at once, kept on the device (issue #174):
// a family that plans a month on one evening sees it all, another keeps one.
const WEEKS_KEY = 'of_meal_weeks';
const WEEK_COUNTS = [1, 2, 3, 4];
const storedWeekCount = (): number => {
    try {
        const n = Number(localStorage.getItem(WEEKS_KEY));
        return WEEK_COUNTS.includes(n) ? n : 1;
    } catch {
        return 1;
    }
};

/** What is being dragged: a planned meal, or a recipe from the recipe book. */
type Dragged = { kind: 'meal'; id: string } | { kind: 'recipe'; id: string };

// One Tandoor meal plan entry, as returned by GET /api/integrations/tandoor/meal-plan.
interface TandoorMealEntry {
    id: number;
    date: string;
    meal_type: string;
    recipe_name: string | null;
    title: string | null;
    note: string | null;
}

// Best guess of the OpenFamily meal matching a Tandoor meal type name, which is
// free text in Tandoor ("Lunch", "Midi", "Almuerzo"…). '' = not imported; the
// user can change every guess in the import dialog.
const guessMealType = (tandoorType: string): string => {
    const name = foldText(tandoorType);
    if (/(petit|breakfast|brunch|matin|morning|desayuno|cafe da manha|pequeno almoco|завтрак|早)/.test(name)) return 'Petit-déjeuner';
    if (/(gouter|snack|collation|encas|merienda|lanche|перекус|点心|加餐|零食)/.test(name)) return 'Snack';
    if (/(midi|lunch|dejeuner|almuerzo|comida|almoco|обед|午)/.test(name)) return 'Déjeuner';
    if (/(soir|diner|dinner|supper|souper|cena|jantar|ужин|晚)/.test(name)) return 'Dîner';
    return '';
};

interface MealProposal {
    date: string;
    meal_type: 'Dîner';
    recipe_id: string;
    recipe_name: string;
}

const MealPlanning: React.FC = () => {
    const { t } = useTranslation(['meals', 'recipes', 'common', 'ai']);
    const mealTypeLabel = (v: string) => t(`meals:mealTypes.${v}`, { defaultValue: v });
    const recipeCategoryLabel = (v: string) => t(`recipes:categories.${v}`, { defaultValue: v });
    const [currentWeek, setCurrentWeek] = useState(new Date());
    const [weekCount, setWeekCountState] = useState(storedWeekCount);
    const setWeekCount = (n: number) => {
        setWeekCountState(n);
        try {
            localStorage.setItem(WEEKS_KEY, String(n));
        } catch {
            // Storage refused: the choice lasts for this visit.
        }
    };
    // The recipe book beside the planner, to drag recipes from.
    const [recipeBookOpen, setRecipeBookOpen] = useState(false);
    const [bookQuery, setBookQuery] = useState('');
    const [bookTag, setBookTag] = useState<string | null>(null);
    const dragged = useRef<Dragged | null>(null);
    const [dropTarget, setDropTarget] = useState<string | null>(null);
    const [mealPlans, setMealPlans] = useState<MealPlan[]>([]);
    const [recipes, setRecipes] = useState<Recipe[]>([]);
    // Typed filter over the recipe menu, shown once the list is long.
    const [recipeQuery, setRecipeQuery] = useState('');
    const [loading, setLoading] = useState(true);
    const [dialogOpen, setDialogOpen] = useState(false);
    const [editingMeal, setEditingMeal] = useState<MealPlan | null>(null);
    const [selectedDate, setSelectedDate] = useState<Date | null>(null);
    const [selectedMealType, setSelectedMealType] = useState<string>('');
    const [error, setError] = useState('');
    const { showToast } = useToast();
    const [shoppingDialogOpen, setShoppingDialogOpen] = useState(false);
    const [ingredientLines, setIngredientLines] = useState<IngredientLine[]>([]);
    const [selectedIngredients, setSelectedIngredients] = useState<Set<string>>(new Set());
    const [addingIngredients, setAddingIngredients] = useState(false);
    const aiEnabled = useAiEnabled();
    const { isModuleEnabled, user } = useAuth();
    const [aiDialogOpen, setAiDialogOpen] = useState(false);
    const [aiLoading, setAiLoading] = useState(false);
    const [aiError, setAiError] = useState('');
    const [aiMealTypes, setAiMealTypes] = useState<string[]>(['Dîner']);
    const [aiProposals, setAiProposals] = useState<MealProposal[]>([]);
    const [selectedProposals, setSelectedProposals] = useState<Set<string>>(new Set());
    const [creatingMeals, setCreatingMeals] = useState(false);
    // Tandoor meal plan import (parents only, when a Tandoor integration exists)
    const [tandoorAvailable, setTandoorAvailable] = useState(false);
    const [tandoorDialogOpen, setTandoorDialogOpen] = useState(false);
    const [tandoorLoading, setTandoorLoading] = useState(false);
    const [tandoorError, setTandoorError] = useState('');
    const [tandoorEntries, setTandoorEntries] = useState<TandoorMealEntry[]>([]);
    const [tandoorMapping, setTandoorMapping] = useState<Record<string, string>>({});
    const [tandoorOverwrite, setTandoorOverwrite] = useState(false);
    const [tandoorImporting, setTandoorImporting] = useState(false);
    const canImportTandoor = tandoorAvailable && user?.role !== 'enfant';

    const [formData, setFormData] = useState({
        date: '',
        meal_type: 'Déjeuner',
        recipe_id: '',
        custom_meal: '',
        notes: '',
    });

    // The weeks shown: the one picked and the next ones.
    const weekStart = startOfWeek(currentWeek, { weekStartsOn: weekStartsOn() });
    const weekEnd = endOfWeek(currentWeek, { weekStartsOn: weekStartsOn() });
    const rangeEnd = endOfWeek(addWeeks(weekStart, weekCount - 1), { weekStartsOn: weekStartsOn() });
    const weeks = WEEK_COUNTS.slice(0, weekCount).map((_, index) => {
        const start = addWeeks(weekStart, index);
        const end = endOfWeek(start, { weekStartsOn: weekStartsOn() });
        return { start, end, days: eachDayOfInterval({ start, end }) };
    });

    useEffect(() => {
        loadMealPlans();
        loadRecipes();
    }, [currentWeek, weekCount]);
    useEffect(() => {
        // The import button only makes sense once Tandoor is connected.
        api.get<{ success: boolean; data: Array<{ type: string }> }>('/api/integrations')
            .then((response) => setTandoorAvailable(Boolean(response.success && response.data.some((i) => i.type === 'tandoor'))))
            .catch(() => setTandoorAvailable(false));
    }, []);
    useWebSocketUpdates('meal-plans', () => { void loadMealPlans(); });
    useWebSocketUpdates('recipes', () => { void loadRecipes(); });

    const loadMealPlans = async () => {
        try {
            const response = await api.get<{ success: boolean; data: MealPlan[] }>(
                `/api/meal-plans?start_date=${format(weekStart, 'yyyy-MM-dd')}&end_date=${format(rangeEnd, 'yyyy-MM-dd')}`
            );
            if (response.success) {
                setMealPlans(response.data);
            }
        } catch (error) {
            console.error('Failed to load meal plans:', error);
            setError(error instanceof Error ? error.message : t('meals:errors.loadPlans'));
        } finally {
            setLoading(false);
        }
    };

    const loadRecipes = async () => {
        try {
            const response = await api.get<{ success: boolean; data: Recipe[] }>('/api/recipes');
            if (response.success) {
                setRecipes(response.data);
            }
        } catch (error) {
            console.error('Failed to load recipes:', error);
            setError(error instanceof Error ? error.message : t('meals:errors.loadRecipes'));
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedDate) return;
        setError('');

        try {
            const day = formData.date || format(selectedDate, 'yyyy-MM-dd');
            const content = {
                recipe_id: formData.recipe_id || null,
                custom_meal: formData.custom_meal || null,
                notes: formData.notes || null,
            };

            if (editingMeal) {
                // Another day or meal: moved first, swapping with a meal already there.
                if (day !== editingMeal.date || formData.meal_type !== editingMeal.meal_type) {
                    await api.post(`/api/meal-plans/${editingMeal.id}/move`, { date: day, meal_type: formData.meal_type });
                }
                await api.put(`/api/meal-plans/${editingMeal.id}`, content);
            } else {
                await api.post('/api/meal-plans', { date: day, meal_type: formData.meal_type, ...content });
            }
            setDialogOpen(false);
            resetForm();
            loadMealPlans();
        } catch (error) {
            console.error('Failed to save meal plan:', error);
            setError(error instanceof Error ? error.message : t('meals:errors.save'));
        }
    };

    const handleDelete = async (id: string) => {
        if (!confirm(t('meals:confirmDelete'))) return;
        try {
            await api.delete(`/api/meal-plans/${id}`);
            loadMealPlans();
        } catch (error) {
            console.error('Failed to delete meal plan:', error);
            setError(error instanceof Error ? error.message : t('meals:errors.delete'));
        }
    };

    const handleEdit = (meal: MealPlan) => {
        setEditingMeal(meal);
        // Use noon to avoid timezone shifts when parsing date strings
        setSelectedDate(new Date(meal.date + 'T12:00:00'));
        setSelectedMealType(meal.meal_type);
        setFormData({
            date: meal.date,
            meal_type: meal.meal_type,
            recipe_id: meal.recipe_id || '',
            custom_meal: meal.custom_meal || '',
            notes: meal.notes || '',
        });
        setRecipeQuery('');
        setDialogOpen(true);
    };

    const handleAddMeal = (date: Date, mealType: string) => {
        setEditingMeal(null);
        setSelectedDate(date);
        setSelectedMealType(mealType);
        setFormData({
            date: format(date, 'yyyy-MM-dd'),
            meal_type: mealType,
            recipe_id: '',
            custom_meal: '',
            notes: '',
        });
        setRecipeQuery('');
        setError('');
        setDialogOpen(true);
    };

    const resetForm = () => {
        setEditingMeal(null);
        setSelectedDate(null);
        setSelectedMealType('');
        setError('');
        setFormData({
            date: '',
            meal_type: 'Déjeuner',
            recipe_id: '',
            custom_meal: '',
            notes: '',
        });
    };

    // ── Drag and drop (issue #174) ──────────────────────────────────────────
    // A meal dropped on another slot moves there, and swaps with the meal
    // already in it. A recipe from the recipe book fills the slot, in place of
    // what was planned. On a phone, the day of a meal changes in its dialog.
    const slotKey = (date: Date, mealType: string) => `${format(date, 'yyyy-MM-dd')}|${mealType}`;

    const dropOn = async (date: Date, mealType: string) => {
        const payload = dragged.current;
        dragged.current = null;
        setDropTarget(null);
        if (!payload) return;
        const day = format(date, 'yyyy-MM-dd');
        try {
            if (payload.kind === 'meal') {
                const meal = mealPlans.find((m) => m.id === payload.id);
                if (!meal || (meal.date === day && meal.meal_type === mealType)) return;
                await api.post(`/api/meal-plans/${payload.id}/move`, { date: day, meal_type: mealType });
            } else {
                await api.post('/api/meal-plans', { date: day, meal_type: mealType, recipe_id: payload.id, custom_meal: null });
            }
            await loadMealPlans();
        } catch (error) {
            console.error('Failed to move meal:', error);
            setError(error instanceof Error ? error.message : t('meals:errors.move'));
        }
    };

    const slotDrag = (date: Date, mealType: string, meal?: MealPlan) => ({
        draggable: Boolean(meal),
        onDragStart: (e: React.DragEvent) => {
            if (!meal) return;
            dragged.current = { kind: 'meal', id: meal.id };
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', meal.recipe?.name || meal.custom_meal || '');
        },
        onDragEnd: () => {
            dragged.current = null;
            setDropTarget(null);
        },
        onDragOver: (e: React.DragEvent) => {
            if (!dragged.current) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = dragged.current.kind === 'meal' ? 'move' : 'copy';
            const key = slotKey(date, mealType);
            if (dropTarget !== key) setDropTarget(key);
        },
        onDrop: (e: React.DragEvent) => {
            e.preventDefault();
            void dropOn(date, mealType);
        },
    });
    const dropRing = (date: Date, mealType: string) =>
        dropTarget === slotKey(date, mealType) ? 'ring-2 ring-primary ring-offset-1 ring-offset-card' : '';

    const recipeDrag = (recipe: Recipe) => ({
        draggable: true,
        onDragStart: (e: React.DragEvent) => {
            dragged.current = { kind: 'recipe', id: recipe.id };
            e.dataTransfer.effectAllowed = 'copy';
            e.dataTransfer.setData('text/plain', recipe.name);
        },
        onDragEnd: () => {
            dragged.current = null;
            setDropTarget(null);
        },
    });

    const bookTags = [...new Set(recipes.flatMap((recipe) => recipe.tags || []).map((tag) => tag.trim()).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b));
    const bookRecipes = recipes
        .filter((recipe) => !bookTag || (recipe.tags || []).some((tag) => tag.trim() === bookTag))
        .filter((recipe) => !bookQuery.trim()
            || foldText(`${recipe.name} ${recipeCategoryLabel(recipe.category)} ${(recipe.tags || []).join(' ')}`).includes(foldText(bookQuery)))
        .sort((a, b) => a.name.localeCompare(b.name));

    // Aggregate every ingredient from the displayed weeks' recipe-based meals
    // (custom meals without recipe_id are skipped), then open the confirmation
    // dialog. Identical strings (trimmed, case-insensitive) are merged with a
    // ×N count; ingredients already on the list (unchecked) start unselected.
    const openShoppingDialog = async () => {
        setError('');
        const lines = new Map<string, IngredientLine>();
        for (const meal of mealPlans) {
            if (!meal.recipe_id) continue;
            const recipe = recipes.find((r) => r.id === meal.recipe_id);
            if (!recipe?.ingredients?.length) continue;
            for (const raw of recipe.ingredients) {
                if (!raw.trim()) continue;
                const parsed = parseIngredientForShopping(raw);
                const label = parsed.name.trim();
                if (!label) continue;
                const unit = parsed.unit;
                const key = `${label.toLowerCase()}|${(unit ?? '').toLowerCase()}`;
                const line = lines.get(key);
                if (line) {
                    line.count += 1;
                    line.quantity = line.quantity !== null && parsed.quantity !== null
                        ? Math.round((line.quantity + parsed.quantity) * 100) / 100
                        : null;
                    if (!line.recipeNames.includes(recipe.name)) line.recipeNames.push(recipe.name);
                } else {
                    lines.set(key, { key, label, count: 1, quantity: parsed.quantity, unit, recipeNames: [recipe.name], alreadyOnList: false });
                }
            }
        }

        try {
            const response = await api.get<{ success: boolean; data: Array<{ name: string; is_checked: boolean }> }>(
                '/api/shopping'
            );
            if (response.success) {
                const unchecked = new Set(
                    response.data
                        .filter((item) => !item.is_checked)
                        .map((item) => item.name.trim().toLowerCase())
                );
                for (const line of lines.values()) {
                    line.alreadyOnList = unchecked.has(line.label.toLowerCase());
                }
            }
        } catch (error) {
            // Non-blocking: without the list we simply skip the "already on the list" hint.
            console.error('Failed to load shopping items:', error);
        }

        const list = Array.from(lines.values());
        setIngredientLines(list);
        setSelectedIngredients(new Set(list.filter((line) => !line.alreadyOnList).map((line) => line.key)));
        setShoppingDialogOpen(true);
    };

    const toggleIngredient = (key: string) => {
        setSelectedIngredients((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    };

    const handleConfirmAddToShopping = async () => {
        const selected = ingredientLines.filter((line) => selectedIngredients.has(line.key));
        if (selected.length === 0) return;
        setAddingIngredients(true);
        let added = 0;
        let failed = 0;
        for (const line of selected) {
            try {
                await api.post('/api/shopping', {
                    name: line.label,
                    category: 'Alimentation',
                    // What the recipes ask for, or how many of them use it.
                    quantity: line.quantity ?? (line.count > 1 ? line.count : undefined),
                    unit: line.quantity !== null && line.unit ? line.unit : undefined,
                });
                added += 1;
            } catch (error) {
                console.error('Failed to add ingredient to shopping list:', error);
                failed += 1;
            }
        }
        setAddingIngredients(false);
        setShoppingDialogOpen(false);
        if (failed === 0) {
            showToast({
                title: t('meals:shopping.successTitle'),
                description: t('meals:shopping.successDescription', { count: added }),
            });
        } else if (added > 0) {
            showToast({
                title: t('meals:shopping.partialTitle'),
                description: t('meals:shopping.partialDescription', { added, failed }),
            });
        } else {
            showToast({
                title: t('meals:shopping.errorTitle'),
                description: t('meals:shopping.errorDescription'),
            });
        }
    };

    // ── AI menu suggestions ("Proposer un menu ✨") ───────────────────────────
    // Only days that are not over get suggestions, so the dialog names the week
    // from today on, and a past week has nothing to suggest.
    const today = new Date();
    const suggestStart = today > weekStart && today <= weekEnd ? today : weekStart;
    const weekIsOver = format(weekEnd, 'yyyy-MM-dd') < format(today, 'yyyy-MM-dd');

    const handleSuggestMeals = async (mealTypes: string[] = aiMealTypes) => {
        setAiMealTypes(mealTypes);
        setAiLoading(true);
        setAiError('');
        setAiProposals([]);
        setSelectedProposals(new Set());
        setAiDialogOpen(true);
        try {
            const start = startOfWeek(currentWeek, { weekStartsOn: weekStartsOn() });
            const response = await api.post<{ success: boolean; data: { proposals: MealProposal[] } }>(
                '/api/ai/suggest-meals',
                { week_start: format(start, 'yyyy-MM-dd'), meal_types: mealTypes }
            );
            const proposals = response.success ? response.data.proposals : [];
            setAiProposals(proposals);
            setSelectedProposals(new Set(proposals.map(proposalKey)));
        } catch (error) {
            setAiError(aiErrorMessage(error, t));
        } finally {
            setAiLoading(false);
        }
    };

    const toggleProposal = (key: string) => {
        setSelectedProposals((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    };

    const handleConfirmProposals = async () => {
        const chosen = aiProposals.filter((p) => selectedProposals.has(proposalKey(p)));
        if (chosen.length === 0) return;
        setCreatingMeals(true);
        let added = 0;
        let failed = 0;
        for (const proposal of chosen) {
            try {
                await api.post('/api/meal-plans', {
                    date: proposal.date,
                    meal_type: proposal.meal_type,
                    recipe_id: proposal.recipe_id,
                });
                added += 1;
            } catch (error) {
                console.error('Failed to create suggested meal:', error);
                failed += 1;
            }
        }
        setCreatingMeals(false);
        setAiDialogOpen(false);
        void loadMealPlans();
        if (failed === 0) {
            showToast({
                title: t('ai:meals.successTitle'),
                description: t('ai:meals.successDescription', { count: added }),
            });
        } else {
            showToast({
                title: t('ai:meals.partialTitle'),
                description: t('ai:meals.partialDescription', { added, failed }),
            });
        }
    };

    // ── Tandoor meal plan import ("Importer depuis Tandoor") ─────────────────
    const tandoorRange = () => ({
        start_date: format(startOfWeek(currentWeek, { weekStartsOn: weekStartsOn() }), 'yyyy-MM-dd'),
        end_date: format(endOfWeek(currentWeek, { weekStartsOn: weekStartsOn() }), 'yyyy-MM-dd'),
    });

    const openTandoorDialog = async () => {
        setTandoorLoading(true);
        setTandoorError('');
        setTandoorEntries([]);
        setTandoorOverwrite(false);
        setTandoorDialogOpen(true);
        try {
            const range = tandoorRange();
            const response = await api.get<{ success: boolean; data: { entries: TandoorMealEntry[]; meal_types: string[] } }>(
                `/api/integrations/tandoor/meal-plan?start_date=${range.start_date}&end_date=${range.end_date}`
            );
            if (response.success) {
                setTandoorEntries(response.data.entries);
                setTandoorMapping(Object.fromEntries(response.data.meal_types.map((type) => [type, guessMealType(type)])));
            }
        } catch (error) {
            setTandoorError(error instanceof Error && error.message ? error.message : t('meals:tandoor.error'));
        } finally {
            setTandoorLoading(false);
        }
    };

    // Preview of what the import will do, slot by slot (same rules as the server:
    // one OpenFamily meal per day and meal type, several Tandoor entries merged).
    const tandoorPreview = (() => {
        const slots = new Map<string, { date: string; mealType: string; names: string[]; existing?: MealPlan }>();
        const skipped: TandoorMealEntry[] = [];
        for (const entry of tandoorEntries) {
            const mealType = tandoorMapping[entry.meal_type];
            if (!mealType) {
                skipped.push(entry);
                continue;
            }
            const key = `${entry.date}|${mealType}`;
            const slot = slots.get(key) || {
                date: entry.date,
                mealType,
                names: [],
                existing: mealPlans.find((meal) => meal.date === entry.date && meal.meal_type === mealType),
            };
            slot.names.push(entry.recipe_name || entry.title || 'Tandoor');
            slots.set(key, slot);
        }
        const list = Array.from(slots.values()).sort(
            (a, b) => a.date.localeCompare(b.date) || MEAL_TYPES.indexOf(a.mealType) - MEAL_TYPES.indexOf(b.mealType)
        );
        const toWrite = list.filter((slot) => !slot.existing || tandoorOverwrite).length;
        return { list, skipped, toWrite };
    })();

    const handleConfirmTandoorImport = async () => {
        setTandoorImporting(true);
        try {
            const response = await api.post<{ success: boolean; data: { imported: number; skipped: number; unmapped: number } }>(
                '/api/integrations/tandoor/meal-plan/import',
                { ...tandoorRange(), mapping: tandoorMapping, overwrite: tandoorOverwrite }
            );
            setTandoorDialogOpen(false);
            void loadMealPlans();
            if (response.success) {
                const { imported, skipped } = response.data;
                showToast({
                    title: t('meals:tandoor.successTitle'),
                    description: [
                        t('meals:tandoor.successDescription', { count: imported }),
                        skipped > 0 ? t('meals:tandoor.keptDescription', { count: skipped }) : '',
                    ].filter(Boolean).join(' '),
                });
            }
        } catch (error) {
            setTandoorError(error instanceof Error && error.message ? error.message : t('meals:tandoor.error'));
        } finally {
            setTandoorImporting(false);
        }
    };

    const getMealForSlot = (date: Date, mealType: string) => {
        const dateStr = format(date, 'yyyy-MM-dd');
        return mealPlans.find(
            (meal) => meal.date === dateStr && meal.meal_type === mealType
        );
    };

    const getMealTypeColor = (mealType: string) => {
        switch (mealType) {
            case 'Petit-déjeuner':
                return 'from-amber-50 to-orange-50 border-amber-200 dark:from-amber-950/30 dark:to-orange-950/30 dark:border-amber-800';
            case 'Déjeuner':
                return 'from-blue-50 to-cyan-50 border-blue-200 dark:from-blue-950/30 dark:to-cyan-950/30 dark:border-blue-800';
            case 'Dîner':
                return 'from-purple-50 to-pink-50 border-purple-200 dark:from-purple-950/30 dark:to-pink-950/30 dark:border-purple-800';
            case 'Snack':
                return 'from-emerald-50 to-teal-50 border-emerald-200 dark:from-emerald-950/30 dark:to-teal-950/30 dark:border-emerald-800';
            default:
                return 'from-gray-50 to-gray-100 border-gray-200 dark:from-gray-900/30 dark:to-gray-800/30 dark:border-gray-700';
        }
    };

    if (loading) {
        return (
            <div className="flex h-full items-center justify-center min-h-[50vh]">
                <div className="flex flex-col items-center gap-4">
                    <div className="spinner-brand" />
                    <p className="text-muted-foreground font-medium animate-pulse">
                        {t('meals:loading')}
                    </p>
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-6">
            {error ? (
                <div className="rounded-input border border-danger/30 bg-danger/10 px-4 py-3 text-caption text-danger">
                    {error}
                </div>
            ) : null}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                    <h1 className="text-h1 mb-1">{t('meals:title')}</h1>
                    <p className="text-muted-foreground text-body">{t('meals:subtitle')}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setCurrentWeek(subWeeks(currentWeek, 1))}
                    >
                        <ChevronLeft className="w-4 h-4" />
                    </Button>
                    <Button variant="secondary" size="sm" onClick={() => setCurrentWeek(new Date())}>
                        {t('meals:thisWeek')}
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setCurrentWeek(addWeeks(currentWeek, 1))}
                    >
                        <ChevronRight className="w-4 h-4" />
                    </Button>
                    <div
                        role="radiogroup"
                        aria-label={t('meals:weeksShown')}
                        className="flex items-center rounded-input border border-border bg-card p-0.5"
                    >
                        <span className="whitespace-nowrap px-2 text-micro text-muted-foreground">{t('meals:weeksShown')}</span>
                        {WEEK_COUNTS.map((n) => (
                            <button
                                key={n}
                                type="button"
                                role="radio"
                                aria-checked={weekCount === n}
                                onClick={() => setWeekCount(n)}
                                className={`h-8 min-w-8 rounded-[calc(var(--radius-input)-2px)] px-2 text-body-sm font-medium ${
                                    weekCount === n ? 'bg-primary text-primary-foreground' : 'text-foreground hover:bg-surface-2'
                                }`}
                            >
                                {n}
                            </button>
                        ))}
                    </div>
                    <Button
                        size="sm"
                        variant="secondary"
                        className="hidden md:inline-flex"
                        aria-pressed={recipeBookOpen}
                        onClick={() => setRecipeBookOpen((open) => !open)}
                    >
                        <BookOpen className="w-4 h-4 mr-2" />
                        {t('meals:recipeBook.button')}
                    </Button>
                    <Button size="sm" onClick={openShoppingDialog}>
                        <ShoppingCart className="w-4 h-4 mr-2" />
                        {t('meals:shopping.button')}
                    </Button>
                    {canImportTandoor && (
                        <Button size="sm" variant="secondary" onClick={() => void openTandoorDialog()}>
                            <Download className="w-4 h-4 mr-2" />
                            {t('meals:tandoor.button')}
                        </Button>
                    )}
                    {aiEnabled && isModuleEnabled('ai') && (
                        <Button size="sm" variant="secondary" disabled={weekIsOver} onClick={() => void handleSuggestMeals()}>
                            <Sparkles className="w-4 h-4 mr-2 text-primary" />
                            {t('ai:meals.button')}
                        </Button>
                    )}
                </div>
            </div>

            {/* The recipe book, to drag recipes onto the planner. It stays in
                view while the weeks scroll under it. */}
            {recipeBookOpen && (
                <Card className="sticky top-20 z-20 hidden md:block">
                    <CardContent className="space-y-3 p-4">
                        <div className="flex flex-wrap items-center gap-3">
                            <h2 className="text-body font-semibold">{t('meals:recipeBook.title')}</h2>
                            <p className="text-micro text-muted-foreground">{t('meals:recipeBook.hint')}</p>
                            <Input
                                type="search"
                                value={bookQuery}
                                onChange={(e) => setBookQuery(e.target.value)}
                                placeholder={t('meals:form.recipeSearch')}
                                aria-label={t('meals:form.recipeSearch')}
                                className="ml-auto w-56 max-w-full"
                            />
                        </div>
                        {bookTags.length > 0 && (
                            <div className="flex max-h-16 flex-wrap gap-1.5 overflow-y-auto" role="radiogroup" aria-label={t('meals:recipeBook.tags')}>
                                {[null, ...bookTags].map((tag) => (
                                    <button
                                        key={tag ?? ''}
                                        type="button"
                                        role="radio"
                                        aria-checked={bookTag === tag}
                                        onClick={() => setBookTag(tag)}
                                        className={`rounded-full border px-2.5 py-1 text-micro ${
                                            bookTag === tag
                                                ? 'border-primary bg-primary-soft text-primary'
                                                : 'border-border text-muted-foreground hover:bg-surface-2'
                                        }`}
                                    >
                                        {tag ?? t('meals:recipeBook.allTags')}
                                    </button>
                                ))}
                            </div>
                        )}
                        {bookRecipes.length === 0 ? (
                            <p className="text-micro text-muted-foreground">{t('meals:recipeBook.empty')}</p>
                        ) : (
                            <ul className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                                {bookRecipes.map((recipe) => (
                                    <li
                                        key={recipe.id}
                                        {...recipeDrag(recipe)}
                                        title={recipeCategoryLabel(recipe.category)}
                                        className="flex cursor-grab items-center gap-1 rounded-input border border-border bg-surface-2 px-2 py-1 text-body-sm active:cursor-grabbing"
                                    >
                                        <GripVertical className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
                                        {recipe.name}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </CardContent>
                </Card>
            )}

            {weeks.map((week) => (
            <Card key={week.start.toISOString()}>
                <CardContent className="p-4 sm:p-6">
                    <h2 className="text-h2 font-semibold mb-4">
                        {t('meals:weekOf', {
                            start: format(week.start, datePattern('dd MMM'), { locale: dateLocale() }),
                            end: format(week.end, datePattern('dd MMM yyyy'), { locale: dateLocale() }),
                        })}
                    </h2>

                    {/* Below 1024px the eight-column grid only fitted behind a
                        sideways scroll (two days visible on a phone): one card
                        per day instead, meals stacked. */}
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:hidden">
                        {week.days.map((day) => (
                            <div
                                key={day.toISOString()}
                                className={`rounded-card border p-3 ${isToday(day) ? 'border-primary' : 'border-border'}`}
                            >
                                <p className="mb-2 text-body-sm font-semibold first-letter:uppercase">
                                    {format(day, datePattern('EEEE d MMMM'), { locale: dateLocale() })}
                                </p>
                                <div className="space-y-1.5">
                                    {MEAL_TYPES.map((mealType) => {
                                        const meal = getMealForSlot(day, mealType);
                                        return (
                                            <div
                                                key={mealType}
                                                role="button"
                                                tabIndex={0}
                                                {...slotDrag(day, mealType, meal)}
                                                className={`flex min-h-[44px] cursor-pointer items-center gap-3 rounded-lg border bg-gradient-to-br px-3 py-1.5 ${getMealTypeColor(mealType)} ${dropRing(day, mealType)}`}
                                                onClick={() => (meal ? handleEdit(meal) : handleAddMeal(day, mealType))}
                                                onKeyDown={(e) => {
                                                    if (e.key === 'Enter') meal ? handleEdit(meal) : handleAddMeal(day, mealType);
                                                }}
                                            >
                                                <span className="w-24 flex-shrink-0 text-micro font-medium text-muted-foreground">
                                                    {mealTypeLabel(mealType)}
                                                </span>
                                                {meal ? (
                                                    <>
                                                        <span className="min-w-0 flex-1 break-words text-body-sm font-medium">
                                                            {meal.recipe?.name || meal.custom_meal}
                                                        </span>
                                                        <button
                                                            type="button"
                                                            title={t('common:actions.delete')}
                                                            aria-label={t('common:actions.delete')}
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                handleDelete(meal.id);
                                                            }}
                                                            className="-mr-1.5 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded hover:bg-card/70"
                                                        >
                                                            <Trash2 className="h-3.5 w-3.5 text-red-500" />
                                                        </button>
                                                    </>
                                                ) : (
                                                    <Plus className="ml-auto h-4 w-4 opacity-40" />
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        ))}
                    </div>

                    {/* Weekly Grid */}
                    <div className="hidden overflow-x-auto xl:block">
                        <div className="min-w-[800px]">
                            {/* Header */}
                            <div className="grid grid-cols-8 gap-2 mb-2">
                                <div className="font-semibold text-body-sm text-muted-foreground"></div>
                                {week.days.map((day) => (
                                    <div key={day.toISOString()} className="text-center">
                                        <div className={`font-semibold text-body-sm capitalize ${isToday(day) ? 'text-primary' : ''}`}>
                                            {format(day, 'EEE', { locale: dateLocale() })}
                                        </div>
                                        <div className="text-label text-muted-foreground">
                                            {format(day, datePattern('dd MMM'), { locale: dateLocale() })}
                                        </div>
                                    </div>
                                ))}
                            </div>

                            {/* Meal Rows */}
                            {MEAL_TYPES.map((mealType) => (
                                <div key={mealType} className="grid grid-cols-8 gap-2 mb-2">
                                    <div className="flex items-center font-medium text-body-sm text-muted-foreground">
                                        {mealTypeLabel(mealType)}
                                    </div>
                                    {week.days.map((day) => {
                                        const meal = getMealForSlot(day, mealType);
                                        return (
                                            <div
                                                key={`${day.toISOString()}-${mealType}`}
                                                {...slotDrag(day, mealType, meal)}
                                                className={`min-h-[80px] p-2 rounded-lg border bg-gradient-to-br ${getMealTypeColor(
                                                    mealType
                                                )} ${meal ? 'cursor-grab hover:shadow-md active:cursor-grabbing' : 'cursor-pointer hover:bg-opacity-80'
                                                    } ${dropRing(day, mealType)} transition-all`}
                                                onClick={() =>
                                                    meal ? handleEdit(meal) : handleAddMeal(day, mealType)
                                                }
                                            >
                                                {meal ? (
                                                    <div className="space-y-1">
                                                        <div className="font-medium text-body-sm line-clamp-2">
                                                            {meal.recipe?.name || meal.custom_meal}
                                                        </div>
                                                        {meal.notes && (
                                                            <div className="text-[10px] text-muted-foreground line-clamp-1">
                                                                {meal.notes}
                                                            </div>
                                                        )}
                                                        <div className="flex gap-1 mt-2">
                                                            <button
                                                                onClick={(e) => {
                                                                    e.stopPropagation();
                                                                    handleEdit(meal);
                                                                }}
                                                                className="p-1 hover:bg-card/70 rounded"
                                                            >
                                                                <Edit2 className="h-3 w-3" />
                                                            </button>
                                                            <button
                                                                onClick={(e) => {
                                                                    e.stopPropagation();
                                                                    handleDelete(meal.id);
                                                                }}
                                                                className="p-1 hover:bg-card/70 rounded"
                                                            >
                                                                <Trash2 className="h-3 w-3 text-red-500" />
                                                            </button>
                                                        </div>
                                                    </div>
                                                ) : (
                                                    <div className="flex items-center justify-center h-full opacity-40">
                                                        <Plus className="h-5 w-5" />
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            ))}
                        </div>
                    </div>
                </CardContent>
            </Card>
            ))}

            {/* Dialog */}
            <Dialog
                open={dialogOpen}
                onOpenChange={setDialogOpen}
                title={editingMeal ? t('meals:dialog.editTitle') : t('meals:dialog.addTitle')}
                description={
                    selectedDate
                        ? t('meals:dialog.descriptionFmt', {
                            type: mealTypeLabel(selectedMealType),
                            date: format(selectedDate, datePattern('dd MMMM yyyy'), { locale: dateLocale() }),
                        })
                        : ''
                }
            >
                <form onSubmit={handleSubmit} className="space-y-4">
                    {/* Another day moves the meal there; a meal already there
                        takes this one's place. */}
                    <Input
                        type="date"
                        label={t('meals:form.date')}
                        value={formData.date}
                        required
                        onChange={(e) => setFormData({ ...formData, date: e.target.value })}
                    />
                    <div>
                        <label className="block text-label font-medium text-foreground mb-1.5">
                            {t('meals:form.mealType')}
                        </label>
                        <Select
                            value={formData.meal_type}
                            onValueChange={(value) => setFormData({ ...formData, meal_type: value })}
                            options={MEAL_TYPES.map((type) => ({ value: type, label: mealTypeLabel(type) }))}
                        />
                    </div>
                    <div>
                        <label className="block text-label font-medium text-foreground mb-1.5">
                            {t('meals:form.recipe')}
                        </label>
                        {recipes.length > 8 && (
                            <Input
                                type="search"
                                value={recipeQuery}
                                onChange={(e) => setRecipeQuery(e.target.value)}
                                placeholder={t('meals:form.recipeSearch')}
                                aria-label={t('meals:form.recipeSearch')}
                                className="mb-2"
                            />
                        )}
                        <Select
                            value={formData.recipe_id}
                            onValueChange={(value) =>
                                setFormData({ ...formData, recipe_id: value, custom_meal: '' })
                            }
                            options={[
                                { value: '', label: t('meals:form.noRecipe') },
                                ...recipes
                                    // The chosen recipe stays in the menu even when the
                                    // search no longer matches it, so the field keeps its label.
                                    .filter((recipe) => recipe.id === formData.recipe_id
                                        || !recipeQuery.trim()
                                        || foldText(`${recipe.name} ${recipeCategoryLabel(recipe.category)}`).includes(foldText(recipeQuery)))
                                    .sort((a, b) => a.name.localeCompare(b.name))
                                    .map((recipe) => ({
                                        value: recipe.id,
                                        label: `${recipe.name} (${recipeCategoryLabel(recipe.category)})`,
                                    })),
                            ]}
                        />
                    </div>
                    {!formData.recipe_id && (
                        <Input
                            label={t('meals:form.customMeal')}
                            value={formData.custom_meal}
                            onChange={(e) => setFormData({ ...formData, custom_meal: e.target.value })}
                            placeholder={t('meals:form.customMealPlaceholder')}
                        />
                    )}
                    <Textarea
                        label={t('meals:form.notes')}
                        value={formData.notes}
                        onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                        placeholder={t('meals:form.notesPlaceholder')}
                        rows={2}
                    />
                    <div className="flex justify-end gap-3 pt-4">
                        <Button type="button" variant="secondary" onClick={() => setDialogOpen(false)}>
                            {t('common:actions.cancel')}
                        </Button>
                        <Button type="submit">{editingMeal ? t('common:actions.save') : t('common:actions.add')}</Button>
                    </div>
                </form>
            </Dialog>

            {/* Add ingredients to shopping list dialog */}
            <Dialog
                open={shoppingDialogOpen}
                onOpenChange={setShoppingDialogOpen}
                title={t('meals:shopping.dialogTitle')}
                description={t('meals:shopping.dialogDescription', {
                    start: format(weekStart, datePattern('dd MMM'), { locale: dateLocale() }),
                    end: format(rangeEnd, datePattern('dd MMM'), { locale: dateLocale() }),
                })}
            >
                {ingredientLines.length === 0 ? (
                    <div className="py-8 text-center">
                        <ShoppingCart className="mx-auto mb-3 h-10 w-10 text-muted-foreground/30" />
                        <p className="text-body-sm text-muted-foreground">{t('meals:shopping.empty')}</p>
                    </div>
                ) : (
                    <div className="space-y-4">
                        <div className="text-label font-medium text-foreground">
                            {t('meals:shopping.selectedCount', {
                                selected: selectedIngredients.size,
                                total: ingredientLines.length,
                            })}
                        </div>
                        <div className="max-h-72 space-y-1 overflow-y-auto rounded-input border border-border p-3">
                            {ingredientLines.map((line) => (
                                <label
                                    key={line.key}
                                    className="flex cursor-pointer items-start gap-2 rounded px-1 py-1 hover:bg-nexus-background"
                                >
                                    <input
                                        type="checkbox"
                                        checked={selectedIngredients.has(line.key)}
                                        onChange={() => toggleIngredient(line.key)}
                                        className="mt-0.5 h-4 w-4 rounded border-border text-primary focus:ring-primary"
                                    />
                                    <span className="min-w-0 flex-1">
                                        <span className="text-body-sm text-foreground">
                                            {line.label}
                                            {line.quantity !== null ? (
                                                <span className="ml-1.5 font-semibold text-primary">
                                                    {formatNumber(line.quantity)}{line.unit ? ` ${line.unit}` : ''}
                                                </span>
                                            ) : line.count > 1 && (
                                                <span className="ml-1.5 font-semibold text-primary">×{line.count}</span>
                                            )}
                                        </span>
                                        <span className="block text-micro text-muted-foreground">
                                            {line.recipeNames.join(', ')}
                                            {line.alreadyOnList && (
                                                <span className="italic"> · {t('meals:shopping.alreadyOnList')}</span>
                                            )}
                                        </span>
                                    </span>
                                </label>
                            ))}
                        </div>
                    </div>
                )}
                <div className="flex justify-end gap-3 pt-4">
                    <Button type="button" variant="secondary" onClick={() => setShoppingDialogOpen(false)}>
                        {t('common:actions.cancel')}
                    </Button>
                    {ingredientLines.length > 0 && (
                        <Button
                            type="button"
                            onClick={handleConfirmAddToShopping}
                            disabled={addingIngredients || selectedIngredients.size === 0}
                        >
                            <ShoppingCart className="w-4 h-4 mr-2" />
                            {t('meals:shopping.confirm', { count: selectedIngredients.size })}
                        </Button>
                    )}
                </div>
            </Dialog>
            {/* AI meal suggestions dialog */}
            <Dialog
                open={aiDialogOpen}
                onOpenChange={setAiDialogOpen}
                title={t('ai:meals.dialogTitle')}
                description={t('ai:meals.dialogDescription', {
                    start: format(suggestStart, datePattern('dd MMM'), { locale: dateLocale() }),
                    end: format(weekEnd, datePattern('dd MMM'), { locale: dateLocale() }),
                })}
            >
                <div className="flex flex-wrap gap-2 pb-3">
                    {SUGGEST_CHOICES.map((choice) => (
                        <Button
                            key={choice.join()}
                            type="button"
                            size="sm"
                            variant={choice.join() === aiMealTypes.join() ? 'primary' : 'secondary'}
                            aria-pressed={choice.join() === aiMealTypes.join()}
                            disabled={aiLoading || creatingMeals}
                            onClick={() => void handleSuggestMeals(choice)}
                        >
                            {choice.length > 1 ? t('ai:meals.both') : mealTypeLabel(choice[0])}
                        </Button>
                    ))}
                </div>
                {aiLoading ? (
                    <div className="flex items-center justify-center gap-3 py-10 text-muted-foreground">
                        <Loader2 className="h-5 w-5 animate-spin" />
                        <span className="text-caption">{t('ai:meals.loading')}</span>
                    </div>
                ) : aiError ? (
                    <div className="rounded-input border border-danger/30 bg-danger/10 px-4 py-3 text-caption text-danger">
                        {aiError}
                    </div>
                ) : aiProposals.length === 0 ? (
                    <div className="py-8 text-center">
                        <UtensilsCrossed className="mx-auto mb-3 h-10 w-10 text-muted-foreground/30" />
                        <p className="text-body-sm text-muted-foreground">{t('ai:meals.empty')}</p>
                    </div>
                ) : (
                    <div className="max-h-72 space-y-1 overflow-y-auto rounded-input border border-border p-3">
                        {aiProposals.map((proposal) => (
                            <label
                                key={proposalKey(proposal)}
                                className="flex cursor-pointer items-start gap-2 rounded px-1 py-1.5 hover:bg-surface-2"
                            >
                                <input
                                    type="checkbox"
                                    checked={selectedProposals.has(proposalKey(proposal))}
                                    onChange={() => toggleProposal(proposalKey(proposal))}
                                    className="mt-0.5 h-4 w-4 rounded border-border text-primary focus:ring-primary"
                                />
                                <span className="min-w-0 flex-1">
                                    <span className="block text-body-sm font-medium capitalize text-foreground">
                                        {format(new Date(`${proposal.date}T12:00:00`), datePattern('EEEE dd MMM'), { locale: dateLocale() })}
                                    </span>
                                    <span className="block text-micro text-muted-foreground">
                                        {mealTypeLabel(proposal.meal_type)} · {proposal.recipe_name}
                                    </span>
                                </span>
                            </label>
                        ))}
                    </div>
                )}
                {/* Wraps rather than runs off the left edge: "Zum Plan hinzufügen (11)"
                    and "Abbrechen" do not fit side by side at 360 px. */}
                <div className="flex flex-wrap justify-end gap-3 pt-4">
                    <Button type="button" variant="secondary" onClick={() => setAiDialogOpen(false)}>
                        {t('common:actions.cancel')}
                    </Button>
                    {!aiLoading && !aiError && aiProposals.length > 0 && (
                        <Button
                            type="button"
                            onClick={() => void handleConfirmProposals()}
                            disabled={creatingMeals || selectedProposals.size === 0}
                        >
                            {creatingMeals ? (
                                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                            ) : (
                                <Sparkles className="w-4 h-4 mr-2" />
                            )}
                            {t('ai:meals.confirm', { count: selectedProposals.size })}
                        </Button>
                    )}
                </div>
            </Dialog>
            {/* Tandoor meal plan import dialog */}
            <Dialog
                open={tandoorDialogOpen}
                onOpenChange={setTandoorDialogOpen}
                title={t('meals:tandoor.dialogTitle')}
                description={t('meals:tandoor.dialogDescription', {
                    start: format(weekStart, datePattern('dd MMM'), { locale: dateLocale() }),
                    end: format(weekEnd, datePattern('dd MMM'), { locale: dateLocale() }),
                })}
            >
                {tandoorLoading ? (
                    <div className="flex items-center justify-center gap-3 py-10 text-muted-foreground">
                        <Loader2 className="h-5 w-5 animate-spin" />
                        <span className="text-caption">{t('meals:tandoor.loading')}</span>
                    </div>
                ) : tandoorError ? (
                    <div className="rounded-input border border-danger/30 bg-danger/10 px-4 py-3 text-caption text-danger">
                        {tandoorError}
                    </div>
                ) : tandoorEntries.length === 0 ? (
                    <div className="py-8 text-center">
                        <UtensilsCrossed className="mx-auto mb-3 h-10 w-10 text-muted-foreground/30" />
                        <p className="text-body-sm text-muted-foreground">{t('meals:tandoor.empty')}</p>
                    </div>
                ) : (
                    <div className="space-y-4">
                        <div className="space-y-2">
                            <p className="text-label font-medium text-foreground">{t('meals:tandoor.mappingTitle')}</p>
                            <p className="text-micro text-muted-foreground">{t('meals:tandoor.mappingHelp')}</p>
                            {Object.keys(tandoorMapping).map((tandoorType) => (
                                <div key={tandoorType} className="flex items-center gap-3">
                                    <span className="w-1/3 min-w-0 truncate text-body-sm font-medium text-foreground" title={tandoorType}>
                                        {tandoorType}
                                    </span>
                                    <span className="text-muted-foreground">→</span>
                                    <Select
                                        className="flex-1"
                                        value={tandoorMapping[tandoorType]}
                                        onValueChange={(value) => setTandoorMapping({ ...tandoorMapping, [tandoorType]: value })}
                                        options={[
                                            ...MEAL_TYPES.map((type) => ({ value: type, label: mealTypeLabel(type) })),
                                            { value: '', label: t('meals:tandoor.skipType') },
                                        ]}
                                    />
                                </div>
                            ))}
                        </div>
                        <div>
                            <p className="mb-2 text-label font-medium text-foreground">{t('meals:tandoor.previewTitle')}</p>
                            <div className="max-h-64 space-y-1 overflow-y-auto rounded-input border border-border p-3">
                                {tandoorPreview.list.map((slot) => (
                                    <div key={`${slot.date}|${slot.mealType}`} className="rounded px-1 py-1">
                                        <span className="block text-body-sm font-medium capitalize text-foreground">
                                            {format(new Date(`${slot.date}T12:00:00`), datePattern('EEEE dd MMM'), { locale: dateLocale() })}
                                            <span className="font-normal normal-case text-muted-foreground"> · {mealTypeLabel(slot.mealType)}</span>
                                        </span>
                                        <span className="block text-micro text-muted-foreground">
                                            {slot.names.join(' + ')}
                                            {slot.existing && (
                                                <span className="italic">
                                                    {' · '}
                                                    {tandoorOverwrite
                                                        ? t('meals:tandoor.replaces', { name: slot.existing.recipe?.name || slot.existing.custom_meal || '' })
                                                        : t('meals:tandoor.keeps', { name: slot.existing.recipe?.name || slot.existing.custom_meal || '' })}
                                                </span>
                                            )}
                                        </span>
                                    </div>
                                ))}
                                {tandoorPreview.skipped.length > 0 && (
                                    <p className="px-1 pt-1 text-micro italic text-muted-foreground">
                                        {t('meals:tandoor.notImported', { count: tandoorPreview.skipped.length })}
                                    </p>
                                )}
                            </div>
                        </div>
                        {tandoorPreview.list.some((slot) => slot.existing) && (
                            <label className="flex cursor-pointer items-center gap-2 text-body-sm text-foreground">
                                <input
                                    type="checkbox"
                                    checked={tandoorOverwrite}
                                    onChange={(e) => setTandoorOverwrite(e.target.checked)}
                                    className="h-4 w-4 rounded border-border text-primary focus:ring-primary"
                                />
                                {t('meals:tandoor.overwrite')}
                            </label>
                        )}
                    </div>
                )}
                <div className="flex justify-end gap-3 pt-4">
                    <Button type="button" variant="secondary" onClick={() => setTandoorDialogOpen(false)}>
                        {t('common:actions.cancel')}
                    </Button>
                    {!tandoorLoading && !tandoorError && tandoorEntries.length > 0 && (
                        <Button
                            type="button"
                            onClick={() => void handleConfirmTandoorImport()}
                            disabled={tandoorImporting || tandoorPreview.toWrite === 0}
                        >
                            {tandoorImporting ? (
                                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                            ) : (
                                <Download className="w-4 h-4 mr-2" />
                            )}
                            {t('meals:tandoor.confirm', { count: tandoorPreview.toWrite })}
                        </Button>
                    )}
                </div>
            </Dialog>
        </div>
    );
};

export default MealPlanning;
