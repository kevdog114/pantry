import { weightsOf } from '../services/FoodWeights';

/**
 * Kitchen conversions, including volume to weight for common ingredients.
 *
 * Models recall these roughly and vary between askings (brown sugar came back
 * as 200 g a cup; packed is 213), which matters in baking.
 */

const ML: Record<string, number> = {
    ml: 1, l: 1000, tsp: 4.92892, tbsp: 14.7868, 'fl oz': 29.5735,
    cup: 236.588, pint: 473.176, quart: 946.353, gallon: 3785.41,
};
const GRAMS: Record<string, number> = { mg: 0.001, g: 1, kg: 1000, oz: 28.3495, lb: 453.592 };

/** Whole ones, as people count them. 'piece' is one of no particular size. */
export const PIECES = ['clove', 'slice', 'stalk', 'leaf', 'ear', 'head', 'bunch', 'sprig', 'strip', 'spear', 'small', 'medium', 'large', 'extra large', 'jumbo'];

const UNIT_NAMES: Record<string, string> = {
    milliliter: 'ml', millilitre: 'ml', liter: 'l', litre: 'l',
    teaspoon: 'tsp', tablespoon: 'tbsp', tbs: 'tbsp', 'fluid ounce': 'fl oz', floz: 'fl oz',
    c: 'cup', pt: 'pint', qt: 'quart', gal: 'gallon',
    milligram: 'mg', gram: 'g', gm: 'g', kilogram: 'kg', kilo: 'kg', ounce: 'oz', pound: 'lb',
    stick: 'stick',
};

/** Grams in one US cup, spooned and levelled where that matters. */
const GRAMS_PER_CUP: Array<[number, string[], string?]> = [
    [120, ['flour', 'bread flour', 'cake flour', 'pastry flour'], 'Spooned and levelled. Scooped straight from the bag is nearer 140 g a cup.'],
    [113, ['whole wheat flour', 'self rising flour']],
    [96, ['almond flour', 'almond meal']],
    [128, ['coconut flour']],
    [106, ['rye flour']],
    [112, ['cornstarch', 'corn starch']],
    [138, ['cornmeal', 'corn meal']],
    [198, ['sugar', 'white sugar', 'cane sugar', 'caster sugar', 'superfine sugar']],
    [213, ['brown sugar', 'light brown sugar', 'dark brown sugar'], 'Packed.'],
    [113, ['powdered sugar', 'confectioner sugar', 'confectioners sugar', 'icing sugar'], 'Unsifted.'],
    [227, ['butter', 'margarine']],
    [184, ['shortening', 'vegetable shortening', 'crisco']],
    [336, ['honey']],
    [312, ['maple syrup', 'corn syrup']],
    [340, ['molasses']],
    [237, ['water']],
    [240, ['broth', 'stock', 'chicken broth', 'chicken stock', 'beef broth', 'cream', 'heavy cream', 'whipping cream', 'heavy whipping cream', 'half and half']],
    [244, ['milk', 'buttermilk', 'yogurt', 'greek yogurt']],
    [231, ['sour cream', 'cream cheese']],
    [217, ['oil', 'vegetable oil', 'canola oil', 'olive oil', 'avocado oil', 'grapeseed oil', 'cooking oil']],
    [84, ['cocoa', 'cocoa powder', 'dutch process cocoa powder']],
    [89, ['oat', 'rolled oat', 'old fashioned oat', 'quick oat', 'oatmeal']],
    [170, ['chocolate chip', 'mini chocolate chip', 'semisweet chocolate chip', 'milk chocolate chip']],
    [270, ['peanut butter', 'almond butter']],
    [288, ['salt', 'table salt'], 'Table salt. Kosher salt is much lighter.'],
    [288, ['baking soda']],
    [192, ['baking powder']],
    [149, ['yeast', 'instant yeast', 'active dry yeast']],
    [113, ['cheddar', 'cheddar cheese', 'mozzarella', 'mozzarella cheese', 'cheese'], 'Shredded.'],
    [100, ['parmesan', 'parmesan cheese'], 'Grated.'],
    [50, ['panko', 'panko breadcrumb', 'panko bread crumb']],
    [112, ['breadcrumb', 'bread crumb'], 'Dry breadcrumbs.'],
    [198, ['rice', 'white rice', 'long grain rice', 'long grain white rice'], 'Uncooked.'],
    [113, ['walnut', 'pecan'], 'Chopped.'],
    [149, ['raisin']],
    [255, ['applesauce']],
    [227, ['pumpkin', 'pumpkin puree']],
];

const DENSITY = new Map(GRAMS_PER_CUP.flatMap(([grams, names, note]) => names.map(n => [n, { grams, note }] as const)));

/** Words that do not change the weight. Anything else unknown is not guessed at. */
const DESCRIPTORS = new Set([
    'all', 'purpose', 'ap', 'plain', 'unbleached', 'bleached', 'organic', 'fresh', 'granulated', 'pure', 'raw',
    'unsalted', 'salted', 'softened', 'melted', 'cold', 'warm', 'packed', 'unsweetened', 'whole', 'skim', 'nonfat',
    'shredded', 'grated', 'chopped', 'uncooked', 'dry', 'fine', 'of', 'the', 'some', 'extra', 'virgin', 'smooth', 'creamy', 'irish', 'cooled', 'slightly', 'dairy', 'neutral', 'light', 'high', 'heat',
]);

/** What makes it weigh something else than the food it is named after. */
const NOT_PLAIN = new Set(['cooked', 'whipped', 'frozen', 'powdered', 'dried', 'substitute', 'cauliflower', 'free', 'or', 'and', 'with']);

function findDensity(ingredient: string): { grams: number, note?: string } | undefined {
    // "pecans or walnuts": fine when it makes no difference
    const either = ingredient.replace(/\([^)]*\)/g, ' ').split(/ or /i);
    if (either.length > 1) {
        const all = either.map(findDensity);
        return all.every(d => d && d.grams === all[0]?.grams) ? all[0] : undefined;
    }
    // "(for Tangzhong)" is a remark
    const words = ingredient.toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/['’]/g, '').split(/[^a-z]+/).filter(Boolean)
        .map(w => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && w !== 'molasses' ? w.slice(0, -1) : w));
    // Whole name first: "whole wheat flour" is not "whole" + "wheat flour".
    if (words.includes('panko') || /panko/i.test(ingredient)) return DENSITY.get('panko');
    const known = DENSITY.get(words.join(' ')) ?? DENSITY.get(words.filter(w => !DESCRIPTORS.has(w)).join(' '));
    if (known || words.some(w => NOT_PLAIN.has(w))) return known;
    // After a brand: "King Arthur whole wheat flour". One word is too little to go by: "condensed milk" isn't milk.
    return words.slice(1, -1).map((_, n) => DENSITY.get(words.slice(n + 1).join(' '))).find(Boolean);
}

export function unitOf(raw: string): string | null {
    const unit = String(raw || '').toLowerCase().replace(/\./g, '').trim();
    for (const u of [unit, unit.replace(/s$/, '')]) {
        const known = UNIT_NAMES[u] ?? u;
        if (known in ML || known in GRAMS || known === 'stick' || PIECES.includes(known)) return known;
    }
    return /^(|each|whole|pieces?|items?|units?|ones?|counts?|pcs?|average|fruits?)$/.test(unit) ? 'piece' : unit === 'leaves' ? 'leaf' : null;
}

const round = (n: number) => (n >= 100 ? Math.round(n) : n >= 10 ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100);

export async function convertKitchen(amount: number, fromUnit: string, toUnit: string, ingredient?: string, tableOnly = false): Promise<any> {
    let value = Number(amount);
    let from = unitOf(fromUnit);
    const to = unitOf(toUnit);
    if (!Number.isFinite(value)) return { error: 'The amount must be a number, such as 1.5.' };
    if (!from || !to || to === 'stick') return { error: `Cannot convert ${fromUnit} to ${toUnit}. Use tsp, tbsp, fl oz, cup, pint, quart, ml, l, g, kg, oz, lb, or for whole ones piece, small, medium, large, clove, slice, stalk.` };
    if (from === 'stick') { value *= 0.5; from = 'cup'; ingredient = ingredient || 'butter'; }

    const isPiece = (unit: string) => !(unit in ML) && !(unit in GRAMS);
    if (from === to && isPiece(from)) return { amount: value, unit: to };
    if (isPiece(from) || isPiece(to)) return fromUsda(value, from, to, ingredient);

    const fromVolume = from in ML;
    if (fromVolume === (to in ML)) {
        const table = fromVolume ? ML : GRAMS;
        return { amount: round((value * table[from]) / table[to]), unit: to };
    }

    const density = ingredient ? findDensity(ingredient) : undefined;
    if (!density && tableOnly) return { unknown: true };
    if (!density) return fromUsda(value, from, to, ingredient);
    const gramsPerMl = density.grams / ML.cup;
    const result = fromVolume
        ? (value * ML[from] * gramsPerMl) / GRAMS[to]
        : (value * GRAMS[from]) / gramsPerMl / ML[to];
    return { amount: round(result), unit: to, ...(density.note && { note: density.note }) };
}

/** By way of grams, for what the table above doesn't have and for whole ones. */
async function fromUsda(value: number, from: string, to: string, ingredient = ''): Promise<any> {
    const asked = [from, to].filter(unit => !(unit in GRAMS));
    let failed = false;
    let found: Awaited<ReturnType<typeof weightsOf>> = [];
    try {
        // Any volume goes by the cup
        found = await weightsOf(asked.map(unit => unit in ML ? 'cup' : unit), ingredient);
    } catch (e) {
        failed = true;
        console.warn('[Convert] No USDA weight for', ingredient, (e as Error).message);
    }
    const grams = (unit: string): number | undefined => {
        if (unit in GRAMS) return GRAMS[unit];
        const one = found[asked.indexOf(unit)]?.grams;
        return one && unit in ML ? one / ML.cup * ML[unit] : one;
    };
    const [a, b] = [grams(from), grams(to)];
    if (!a || !b) return { unknown: true, ...(failed && { failed }), message: `There is no measured weight for ${ingredient ? `"${ingredient}"` : 'this; the ingredient is needed'}. If you give a figure from general knowledge, start with "I don't have a measured weight for that, but my guess is".` };
    return { amount: round(value * a / b), unit: to, basedOn: found.map(f => f!.source).join('; '), produce: found.every(f => f!.produce) };
}
