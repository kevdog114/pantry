import prisma from '../lib/prisma';
import { convertKitchen, PIECES, unitOf } from '../lib/kitchenUnits';

/**
 * The same amount said the other way, to go beside an ingredient: "2 cups" of
 * flour is 240 g, and 360 g of milk is 1½ cups + 1 tbsp. Looked up once per
 * ingredient and then kept; "" means there is nothing useful to add.
 */

interface Ingredient { name: string; amount: number | null; unit: string | null; notes?: string | null; }

const WORTH_WEIGHING = ['cup', 'tbsp', 'pint', 'quart', 'stick'];
/** Brands' own powders, far from what the USDA has under that name */
const OWN_KIND = /\b(pb|pb2|protein)\b/i;
const HAS_BOTH = /\d\s*(g|grams?|kg|ml|oz|ounces?|lbs?|pounds?|cups?|tbsp|tsp|sticks?)\b/i;

/** null when it could not be looked up just now. */
export async function equivalentOf({ name, amount, unit, notes }: Ingredient): Promise<string | null> {
    // Some units were saved with stray text run on to them, or a remark: "cup筋", "grams (approx 1.5 cups)"
    const [, plain, remark] = (unit || '').replace(/\p{Script=Han}/gu, '').replace(/([a-z])[A-Z].*$/, '$1').trim().match(/^([^(]*)(.*)$/s)!;
    // "flour (cups)" and "garlic cloves", saved without a unit
    const inName = unitOf(plain) === 'piece' ? name.match(/\((cups?|tbsp)\)/i)?.[1] ?? name.match(/\b(cloves?|stalks?)\b/i)?.[1] : undefined;
    const from = unitOf(inName ?? plain);
    if (!amount || amount <= 0 || !from || OWN_KIND.test(name.replace(/pb ?fit/i, 'pb')) || HAS_BOTH.test(`${name} ${notes || ''} ${remark}`)) return '';
    const food = name.replace(/\p{Script=Han}/gu, '').trim();

    if (WORTH_WEIGHING.includes(from)) {
        const found = await convertKitchen(amount, from, 'g', food);
        if (found.failed) return null;
        if (!(found.amount >= 5)) return '';
        return `${found.basedOn && found.amount > 50 ? Math.round(found.amount / 5) * 5 : Math.round(found.amount)} g`;
    }
    if (PIECES.includes(from) || from === 'piece') {
        // Three carrots, but not three bagels: those come as big as they come
        // How it gets cut afterwards doesn't change what a whole one weighs
        const whole = food.replace(/\([^)]*\)|,.*$/g, '').replace(/\b(cloves?|stalks?)\b/gi, '').trim();
        const egg = whole.match(/^(?:(?:extra )?(?:large|fresh|whole) )*eggs?( yolks?| whites?)?$/i);
        if (egg) return `${Math.round(amount * (!egg[1] ? 50 : /yolk/i.test(egg[1]) ? 17 : 33))} g`;
        const found = await convertKitchen(amount, from, 'g', whole);
        if (found.failed) return null;
        return found.produce && found.amount >= 5 ? `${found.amount > 50 ? Math.round(found.amount / 5) * 5 : Math.round(found.amount)} g` : '';
    }
    if (from === 'g' || from === 'kg') {
        const found = await convertKitchen(amount, from, 'tsp', food, true);
        return found.amount ? spoons(found.amount) : '';
    }
    return from === 'ml' || from === 'l' ? spoons((await convertKitchen(amount, from, 'tsp')).amount) : '';
}

const PARTS: Array<[number, string]> = [[0, ''], [1 / 4, '¼'], [1 / 3, '⅓'], [1 / 2, '½'], [2 / 3, '⅔'], [3 / 4, '¾']];

/** Teaspoons as somebody would measure them out. */
export function spoons(tsp: number): string {
    if (tsp < 0.2) return '';
    if (tsp < 2.9) return part(tsp, 'tsp', [0, 1, 3, 5]);
    if (tsp < 11.5) return part(tsp / 3, 'tbsp', [0, 3]);
    const cups = tsp / 48;
    // One measure when that is close enough, otherwise the biggest that fits and tablespoons
    const near = [0, 1].flatMap(w => PARTS.map(([p, s]) => [Math.floor(cups) + w + p, `${Math.floor(cups) + w || ''}${s}`] as const))
        .reduce((a, b) => Math.abs(b[0] - cups) < Math.abs(a[0] - cups) ? b : a);
    if (Math.abs(near[0] - cups) / cups < 0.03) return `${near[1]} cup${near[0] > 1 ? 's' : ''}`;
    const whole = Math.floor(cups + 0.02);
    const [size, sign] = [...PARTS].reverse().find(([p]) => whole + p <= cups + 0.02)!;
    const rest = Math.round((cups - whole - size) * 16);
    return `${whole || ''}${sign} cup${whole + size > 1 ? 's' : ''}${rest > 0 ? ` + ${rest} tbsp` : ''}`;
}

function part(n: number, unit: string, allowed: number[]): string {
    const options = [Math.floor(n), Math.floor(n) + 1].flatMap(w => allowed.map(i => [w + PARTS[i][0], `${w || ''}${PARTS[i][1]}`] as const)).filter(([v]) => v > 0);
    const [, text] = options.reduce((a, b) => Math.abs(b[0] - n) < Math.abs(a[0] - n) ? b : a);
    return `${text} ${unit}`;
}

const working = new Map<number, Promise<void>>();

/** Look up the ingredients of a recipe that don't have theirs yet. Never fails. */
export function fillEquivalents(recipeId: number): Promise<void> {
    const under = working.get(recipeId);
    if (under) return under;
    const work = (async () => {
        const todo = await prisma.recipeProduct.findMany({ where: { recipeId, equivalent: null } });
        await Promise.all([0, 1, 2].map(async () => {
            for (let i = todo.shift(); i; i = todo.shift()) {
                const equivalent = await equivalentOf(i);
                // The row is gone when somebody saved the recipe meanwhile
                if (equivalent !== null) await prisma.recipeProduct.updateMany({ where: { id: i.id }, data: { equivalent } });
            }
        }));
    })().catch(e => console.warn(`[Equivalents] Recipe ${recipeId}:`, e.message)).finally(() => working.delete(recipeId));
    working.set(recipeId, work);
    return work;
}
