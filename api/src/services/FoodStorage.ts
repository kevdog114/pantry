import { closest, reference } from '../lib/reference';
import { askForJson } from './askForJson';

/**
 * How long food keeps, from USDA FoodKeeper instead of a guess. The language
 * model only picks which of its foods this is; the days are the USDA's.
 */

interface Kept { id: number; name: string; category: string; keywords: string; pantry: number | null; fridge: number | null; freezer: number | null; opened: number | null; }

export interface Lifespans {
    pantryLifespanDays?: number | null;
    refrigeratorLifespanDays?: number | null;
    freezerLifespanDays?: number | null;
    openedLifespanDays?: number | null;
}

const foods = reference<Kept>('foodkeeper');
const MOST = 30;
/** What the guide calls some things. */
const ALSO: Array<[RegExp, string]> = [
    [/marinara|pasta sauce|(jarred|canned) tomato sauce/i, 'spaghetti sauce in jars'], [/\bcanned\b/i, 'canned goods high acid low acid'],
    [/mozzarella|cheddar|monterey|colby/i, 'cheese shredded hard'], [/\bjelly|preserve|jam\b/i, 'jams jellies preserves'], [/parmesan/i, 'cheese parmesan grated'],
];

/** The FoodKeeper food this is, or null. `kind` says plainly what it is and in which form: "canned pumpkin". */
export async function findFood(name: string, kind = '', guess: Lifespans = {}): Promise<Kept | null> {
    const baby = /baby|infant|toddler/i.test(`${name} ${kind}`);
    const also = ALSO.filter(([said]) => said.test(`${name} ${kind}`)).map(([, words]) => words).join(' ');
    // Leftovers and the meals of the deli counter say nothing about what came in a package
    const usable = foods().filter(f => (baby || f.category !== 'Baby Food') && !/^Leftovers|vacuum-packed dinners/.test(f.name) && (/quark/i.test(name) || !f.name.startsWith('Quark')) && sameForm(f, guess));
    const found = closest(usable, f => `${f.name} ${f.keywords} ${f.category}`, `${name} ${kind} ${also}`, MOST);
    if (!found.length) return null;
    const { id } = await askForJson('gemini_product_match', `Grocery item: "${name}"${kind ? `, which is ${kind}` : ''}

Foods in a storage guide, as id: name (category)
${found.map(f => `${f.id}: ${f.name} (${f.category})`).join('\n')}

Which one tells how long this item keeps? It has to be the same kind of food in the same form:
- Fresh, canned, dried, smoked, cooked, sold frozen, and a dry mix for making it are different forms.
- Another cut of the same raw meat is fine (pork loin for pork chops), but ground meat and stew are not cuts.
- "Canned goods" covers anything sold in a can. Fruit, tomatoes and pickles are the high acid ones.
- Flavor, brand and size don't matter.
- A food made of several things (a meal, a kit, a dip) is not one of its ingredients, and a dip is not the chips.
Answer with one JSON object: {"id": the id, or null if none fits}`);
    const food = found.find(f => f.id === Number(id));
    return food && await fits(food, name, kind) ? food : null;
}

/** Asked to choose, the model takes the nearest one even when none is right. Asked about one, it says so. */
async function fits(food: Kept, name: string, kind: string): Promise<boolean> {
    const { same } = await askForJson('gemini_product_match', `A storage guide says how long "${food.name}" (${food.category}) keeps.
Does that hold for "${name}"${kind ? `, which is ${kind}` : ''}?

Yes when it is that food, a variety, flavor or brand of it, another cut of the same raw meat, or belongs to the group of foods it names.
No when it is a different food (pesto for marinara, cranberry sauce for pumpkin, fresh cheese for mozzarella), a different form (fresh, canned, dried, frozen, breaded, cooked, dough, baked), or one ingredient of it.
Answer with one JSON object: {"same": true or false}`);
    return same === true;
}

/** What keeps for half a year in a cupboard isn't the fresh food of that name, and the other way round. */
function sameForm(food: Kept, guess: Lifespans): boolean {
    const { pantryLifespanDays: pantry, refrigeratorLifespanDays: fridge, freezerLifespanDays: freezer } = guess;
    if (pantry && pantry >= 180) return !!food.pantry && food.pantry >= 90 && !food.category.startsWith('Produce');
    if (!pantry && (fridge || freezer)) return !!(food.fridge || food.freezer) && !(food.pantry && food.pantry >= 180);
    return true;
}

/** Four times longer or shorter than expected means the wrong food was picked. Freezer times are about quality and vary. */
const agrees = (times: Lifespans, guess: Lifespans): boolean =>
    (['pantryLifespanDays', 'refrigeratorLifespanDays', 'openedLifespanDays'] as const).every(k => {
        const [a, b] = [times[k], guess[k]];
        return !a || !b || Math.max(a, b) / Math.min(a, b) <= 4;
    });

/** These lifespans with the USDA's in place of the ones it has. */
export async function withUsdaTimes<T extends Lifespans>(details: T, name: string, kind?: string): Promise<T> {
    try {
        const food = await findFood(name, kind, details);
        if (!food) return details;
        const times = usdaTimes(food);
        if (agrees(times, details)) return { ...details, ...times };
        console.warn(`[FoodStorage] ${food.name} is too far from the guess for ${name}, so it is probably not that.`);
        return details;
    } catch (e) {
        console.warn(`[FoodStorage] No USDA times for ${name}:`, (e as Error).message);
        return details;
    }
}

export function usdaTimes(food: Kept): Lifespans {
    return {
        ...(food.pantry && { pantryLifespanDays: food.pantry }),
        ...(food.fridge && { refrigeratorLifespanDays: food.fridge }),
        ...(food.freezer && { freezerLifespanDays: food.freezer }),
        ...(food.opened && { openedLifespanDays: food.opened })
    };
}
