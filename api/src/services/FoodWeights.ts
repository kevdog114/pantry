import { closest, foodWords, reference } from '../lib/reference';
import { askForJson } from './askForJson';

/**
 * What a cup, a clove or a medium one weighs, from USDA FoodData Central. The
 * language model only picks which food is meant; the weights are the USDA's.
 */

interface Weighed { name: string; produce?: boolean; weights: Array<[unit: string, detail: string, grams: number]>; }
export interface Weight { grams: number; source: string; produce: boolean; }

const foods = reference<Weighed>('food-weights');
/** "An onion", with no size said, is a medium one. */
const ONE = ['medium', 'whole', 'fruit', 'item', 'each', 'piece', 'potato', 'pepper', 'breast', 'thigh', 'fillet', 'large', 'small'];
const ML: Record<string, number> = { cup: 236.588, tbsp: 14.7868, tsp: 4.92892 };
/** The USDA's words for what a kitchen calls something else. */
const ALSO: Record<string, string> = {
    ketchup: 'catsup', scallion: 'spring onion', cilantro: 'coriander leaf', garbanzo: 'chickpea', zucchini: 'summer squash', macaroni: 'pasta',
    spaghetti: 'pasta', penne: 'pasta', jalapeno: 'pepper', bell: 'sweet pepper', breadcrumb: 'bread crumb', shrimp: 'crustacean', oatmeal: 'oat', cornstarch: 'corn starch'
};

const answers = new Map<string, Promise<Weighed | null>>();

/** One `unit` of each, or null for those the USDA doesn't have for this ingredient. */
export async function weightsOf(units: string[], ingredient: string): Promise<Array<Weight | null>> {
    const key = ingredient.trim().toLowerCase();
    if (!key) return units.map(() => null);
    const usable = (f: Weighed) => units.every(u => pick(f, u, key));
    const id = `${units.join()}|${key}`;
    if (!answers.has(id)) {
        answers.set(id, choose(key, foods().filter(usable)).catch(e => { answers.delete(id); throw e; }));
    }
    const food = await answers.get(id)!;
    return units.map(u => food && pick(food, u, key));
}

async function choose(ingredient: string, usable: Weighed[]): Promise<Weighed | null> {
    const more = foodWords(ingredient).map(w => ALSO[w]).filter(Boolean).join(' ');
    const found = closest(usable, f => f.name, `${ingredient} ${more}`, 40);
    if (!found.length) return null;
    const { id } = await askForJson('gemini_product_match', `An ingredient in a recipe: "${ingredient}"

Foods, as id: name
${found.map((f, i) => `${i + 1}: ${f.name}`).join('\n')}

Which one is this ingredient, as a home cook in the US means it? Unless it says otherwise that is the ordinary kind, raw and uncooked (canned or bottled for things sold that way), not a reduced-fat, imitation or meatless version.
Another variety of the same food is fine. Another food is not: sesame butter is not sesame seeds, and kosher salt is not table salt.
Answer with one JSON object: {"id": the id, or null if none of them is this ingredient}`);
    const food = found[Number(id) - 1];
    if (!food) return null;
    // Asked to choose, the model takes the nearest one even when none is right
    const { same } = await askForJson('gemini_product_match', `A recipe asks for "${ingredient}". Is "${food.name}" that food in that form, so that a cup of each weighs about the same?
A variety, brand or flavor of it is the same. Another food, or fresh for dried, whole for ground, cooked for raw, is not. How it gets cut (chopped, shredded, sliced, minced) doesn't matter: raw carrots are shredded carrots.
Answer with one JSON object: {"same": true or false}`);
    return same === true ? food : null;
}

function pick(food: Weighed, unit: string, said: string): Weight | null {
    // Recipes and the USDA have different words for the same cut
    const words = foodWords(said).flatMap(w => w === 'shredded' ? [w, 'grated'] : w === 'diced' || w === 'minced' ? [w, 'chopped'] : [w]);
    const cut = (detail: string) => foodWords(detail).some(w => words.includes(w)) ? 0 : detail ? /chopped|diced|sliced|whole|shredded/.test(detail) ? 1 : 2 : 0.5;
    const first = (units: string[]) => food.weights.filter(([u]) => units.includes(u))
        .sort((a, b) => units.indexOf(a[0]) - units.indexOf(b[0]) || cut(a[1]) - cut(b[1]))[0];
    const found = unit in ML ? first([unit, 'cup', 'tbsp', 'tsp']) : first(unit === 'piece' ? ONE : [unit]);
    if (!found) return null;
    const [measure, detail, grams] = found;
    return {
        produce: !!food.produce,
        grams: unit in ML ? grams * ML[unit] / ML[measure] : grams,
        source: `${food.name}: 1 ${[measure, detail].filter(Boolean).join(', ')} is ${grams} g`
    };
}
