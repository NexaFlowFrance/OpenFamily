export interface CleanedIngredient {
    name: string;
    original: string;
}

// Multi-language culinary & packaging measurement terms (PT, EN, FR).
// Longer words MUST come before shorter abbreviations!
const MEASURE_TERMS = [
    // Spoons & Cups
    'colheres?\\s+de\\s+(?:sopa|chá|sobremesa|café)',
    'colheres?', 'colher(?:es)?', 'colh\\.?', 'c\\.?\\s*à\\.?\\s*(?:soupe|café|[sc]\\.?)',
    'tablespoons?', 'teaspoons?', 'dessertspoons?', 'tbsp', 'tsp', 'tbs',
    'cuillères?\\s+à\\s+(?:soupe|café)', 'cuillères?',
    'xícaras?', 'xic\\.?', 'copos?', 'canecas?', 'taças?',
    'cups?', 'glasses?', 'mugs?', 'tasses?', 'verres?', 'bols?',
    // Packs, Boxes, Cans, Tablets, Scoops, Sticks
    'tabletes?', 'barras?', 'scoops?', 'medidas?', 'dosadores?',
    'caixas?', 'caixinhas?', 'latas?', 'latinhas?', 'pacotes?', 'pcts?',
    'envelopes?', 'saches?', 'potes?', 'potinhos?', 'garrafas?', 'vidros?',
    'sticks?', 'bars?', 'cans?', 'boxes?', 'packs?', 'packages?', 'packets?', 'sachets?', 'bottles?', 'jars?',
    'plaquettes?', 'tablettes?', 'boîtes?', 'paquets?', 'bouteilles?',
    // Portions, Slices, Cloves, Sprigs, Pinches, Units
    'pitadas?', 'dentes?', 'fatias?', 'ramos?', 'folhas?', 'rodelas?', 'cubos?',
    'pedaços?', 'unidades?', 'und\\.?', 'un\\.?', 'cabeças?', 'gomos?', 'filés?', 'postas?',
    'pinches?', 'cloves?', 'slices?', 'sprigs?', 'leaves?', 'heads?', 'pieces?', 'units?', 'fillets?',
    'pincées?', 'gousses?', 'tranches?', 'brins?', 'feuilles?', 'têtes?', 'morceaux?', 'unités?',
    // Weight & Volume
    'kilogrammes?', 'grammes?', 'gramas?', 'quilos?', 'kilos?', 'litros?', 'litres?',
    'kg', 'gr?', 'ml', 'cl', 'dl', 'l', 'oz', 'lbs?', 'pounds?',
].join('|');

/**
 * Sanitizes raw recipe ingredient lines into clean grocery store product names
 * across Portuguese (pt), English (en), and French (fr).
 *
 * Examples:
 * - "2 colheres (sopa) de margarina (300g)" -> { name: "Margarina", original: "2 colheres (sopa) de margarina" }
 * - "1 stick of butter" -> { name: "Butter", original: "1 stick of butter" }
 * - "1,5 tasse de farine" -> { name: "Farine", original: "1,5 tasse de farine" }
 */
export function cleanIngredientForShopping(raw: string): CleanedIngredient {
    if (!raw) return { name: '', original: '' };

    // 1. Strip section markers [Massa], [Cobertura], ## Subseção
    let clean = raw.replace(/^\[[^\]]+\]\s*/, '').replace(/^(?:##|###)\s*/, '').trim();
    const original = clean;

    // 2. Remove parenthetical notes like (300g), (opcional) EXCEPT (sopa|chá|sobremesa|café)
    clean = clean.replace(/\((?!(?:sopa|chá|sobremesa|café)\b)[^)]*\)/gi, '').trim();

    // 3. Multi-language culinary & packaging measurement terms (MEASURE_TERMS)
    const measureTerms = MEASURE_TERMS;

    // Matches optional numeric quantity + measurement term + preposition (de/da/do/des/d'/of).
    // Both have to be whole words, or "garlic" loses its "g" and "dates" its "da".
    const unitRegex = new RegExp(
        `^(?:(?:\\d+[\\s\\/\\.,\\d]*|\\d+\\/\\d+|\\d+\\s+(?:e|and|et)\\s+\\d+\\/\\d+)?\\s*(?:${measureTerms})(?=[\\s.,(]|$)\\s*(?:\\(?\\s*(?:sopa|chá|sobremesa|café)\\s*\\)?)?\\s*(?:(?:de|da|do|des|of)\\s+|d')?)`,
        'i'
    );

    clean = clean.replace(unitRegex, '').trim();

    // 4. Secondary cleanup: remove leftover leading "de ", "da ", "do ", "des ", "d'", "of "
    clean = clean.replace(/^(?:de|da|do|des|d'|of)\s+/i, '').trim();

    // 5. Remove any remaining parenthetical notes
    clean = clean.replace(/\([^)]*\)/g, '').trim();

    if (clean.length > 0) {
        clean = clean.charAt(0).toUpperCase() + clean.slice(1);
    }

    return {
        name: clean || original,
        original,
    };
}

export interface ShoppingIngredient {
    name: string;
    quantity: number | null;
    unit: string | null;
    original: string;
}

const UNICODE_FRACTIONS: Record<string, number> = { '½': 0.5, '⅓': 1 / 3, '⅔': 2 / 3, '¼': 0.25, '¾': 0.75, '⅛': 0.125 };

/** "1,5" 1.5, "1/2" 0.5, "1 1/2" 1.5, "½" 0.5, "1½" 1.5. */
function readQuantity(text: string): number | null {
    const value = text.trim().replace(',', '.');
    let total = 0;
    for (const part of value.split(/\s+/)) {
        const fraction = /^(\d+)?([½⅓⅔¼¾⅛])$/.exec(part);
        if (fraction) {
            total += Number(fraction[1] ?? 0) + UNICODE_FRACTIONS[fraction[2]];
            continue;
        }
        const ratio = /^(\d+)\/(\d+)$/.exec(part);
        if (ratio) {
            if (Number(ratio[2]) === 0) return null;
            total += Number(ratio[1]) / Number(ratio[2]);
            continue;
        }
        const number = Number(part);
        if (!Number.isFinite(number)) return null;
        total += number;
    }
    return total > 0 ? Math.round(total * 100) / 100 : null;
}

const QUANTITY = '(\\d+\\/\\d+|\\d+(?:[.,]\\d+)?(?:\\s+\\d+\\/\\d+)?[½⅓⅔¼¾⅛]?|[½⅓⅔¼¾⅛])';

/**
 * A recipe line as a shopping item: the product's name, and the amount and
 * unit when the line starts with them ("500 g de farine", "2 cups pasta",
 * "3 eggs"), so the list says how much to buy (issue #177).
 */
export function parseIngredientForShopping(raw: string): ShoppingIngredient {
    const cleaned = cleanIngredientForShopping(raw);
    const text = cleaned.original.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    const match = new RegExp(`^${QUANTITY}\\s*(?:(${MEASURE_TERMS})(?=[\\s.]|$))?`, 'i').exec(text);
    let quantity: number | null = null;
    let unit: string | null = null;
    let name = cleaned.name;
    if (match) {
        quantity = readQuantity(match[1]);
        unit = match[2] ? match[2].trim() : null;
        // The name is what follows the amount and unit ("3 eggs", "1½ cup milk").
        if (quantity !== null) {
            const rest = text.slice(match[0].length).trim().replace(/^(?:(?:de|da|do|des|of|x)\s+|d')/i, '').trim();
            if (rest) name = rest.charAt(0).toUpperCase() + rest.slice(1);
        }
    }
    return { name, quantity, unit, original: cleaned.original };
}
