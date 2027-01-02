import { foodWords } from '../lib/reference';
import { askForJson } from './askForJson';

/**
 * Safe minimum internal temperatures, from the USDA's chart. The language model
 * says what kind of food an ingredient is; the temperatures are fixed here.
 */

export interface SafeTemp { item: string; temperature: string; }

const WHOLE_CUT = '145 F, rest 3 min';
const KINDS: Record<string, { temperature: string, means: string }> = {
    poultry: { temperature: '165 F', means: 'raw chicken, turkey, duck or other bird: whole, parts, ground, or sausage made of it' },
    ground_meat: { temperature: '160 F', means: 'raw ground or minced beef, pork, veal or lamb, and raw sausage made of them' },
    whole_cut: { temperature: WHOLE_CUT, means: 'raw steaks, chops, roasts, ribs or cubes of beef, pork, veal or lamb' },
    raw_ham: { temperature: WHOLE_CUT, means: 'raw ham, fresh or smoked, that says to cook it' },
    cooked_ham: { temperature: '140 F', means: 'fully cooked ham, to be reheated' },
    game: { temperature: '160 F', means: 'raw venison, rabbit or other wild game' },
    fish: { temperature: '145 F', means: 'raw fish with fins' },
    shellfish: { temperature: 'until opaque', means: 'raw shrimp, scallops, lobster or crab' },
    clams: { temperature: 'until they open', means: 'raw clams, mussels or oysters in the shell' },
    egg: { temperature: '160 F', means: 'eggs, only when they are what the dish is made of (scrambled, omelet, quiche, egg cups) or for a custard, gelato or sauce; never in dough, batter, cake, egg wash or breading' },
    reheated: { temperature: '165 F', means: 'leftovers of a cooked meal, cooked or rotisserie chicken or turkey, or cooked meatballs, to be heated again' },
};

const BIRD = /^(chicken|turkey|duck|goose|hen|poultry|quail|pheasant)$/;
const LIQUID = /^(broth|stock|bouillon|gravy|powder|jus|drippings?|fat|seasoning|flavor|flavored|base)$/;
const COOKED = /\b(rotisserie|pre-?cooked|fully cooked|cooked|leftovers?)\b/i;

/** Where the words of an ingredient settle it, they win over the model. */
function corrected(name: string, kind: string): string {
    const words = foodWords(name);
    if (words.some(w => LIQUID.test(w)) || /\bcanned\b/i.test(name)) return 'none';
    const raw = ['poultry', 'ground_meat', 'whole_cut', 'game'].includes(kind);
    const bird = words.some(w => BIRD.test(w));
    if (COOKED.test(name) && !/\b(uncooked|not cooked)\b/i.test(name)) return bird || kind === 'ground_meat' ? 'reheated' : raw ? 'none' : kind;
    if (raw && bird) return 'poultry';
    // A roast that was cooked before is not a leftover stew: it stays at what it was cooked to
    if (kind === 'reheated' && !bird && words.some(w => /^(roast|steak|loin|chop|brisket|shoulder|tenderloin)$/.test(w))) return 'whole_cut';
    if (kind === 'whole_cut' && words.some(w => /^(ground|minced|mince|sausage|burger|chorizo|meatball|meatloaf)$/.test(w))) return 'ground_meat';
    return kind;
}

export async function safeTempsFor(names: string[]): Promise<SafeTemp[]> {
    names = [...new Set(names.map(n => n.trim()).filter(Boolean))];
    if (!names.length) return [];
    const { kinds } = await askForJson('gemini_chat_model', `Ingredients of a recipe:
${names.map((n, i) => `${i + 1}. ${n}`).join('\n')}

Which of them are raw meat, poultry, fish, shellfish or eggs, or cooked food to be reheated? For each of those give the kind:
${Object.entries(KINDS).map(([key, k]) => `- ${key}: ${k.means}`).join('\n')}
Leave out everything else: broth, bacon, cured or deli meat, a roast or steak that is already cooked, anything canned, and all that isn't meat.
Answer with one JSON object, for example {"kinds": {"2": "poultry", "5": "ground_meat"}}, or {"kinds": {}} when there are none.`);
    return names.flatMap((item, i) => {
        const kind = corrected(item, String(kinds?.[i + 1] ?? 'none'));
        return KINDS[kind] ? [{ item, temperature: KINDS[kind].temperature }] : [];
    });
}
