import { toDateString } from '../../services/calendar-date';

export type Place = 'fridge' | 'freezer' | 'pantry';

/** What someone said while putting groceries away. */
export type Spoken =
    | { kind: 'place', place: Place }
    | { kind: 'all', place: Place }
    | { kind: 'count', count: number }
    | { kind: 'more', count: number }
    | { kind: 'date', date: string }
    | { kind: 'undo' }
    | { kind: 'done' }
    | { kind: 'name', name: string }
    | { kind: 'add', name: string, count: number, grams?: number, place?: Place };

const PLACE = '(fridge|refrigerator|freezer|freezers|pantry|cupboard)';
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH = `(${MONTHS.map(m => `${m}|${m.slice(0, 3)}`).join('|')}|sept)`;
const SMALL = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
    'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50 };
const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3, fifth: 5, eighth: 8, ninth: 9, twelfth: 12, twentieth: 20, thirtieth: 30 };
const GRAMS: [RegExp, number][] = [[/^(pounds?|lbs?)$/, 453.592], [/^(ounces?|oz)$/, 28.3495], [/^(kilos?|kilograms?|kg)$/, 1000], [/^(grams?|g)$/, 1]];

const placeOf = (word: string): Place => word.startsWith('fr') && word !== 'fridge' ? 'freezer' : /fridge|refrigerator/.test(word) ? 'fridge' : 'pantry';

/** "Twenty-third" to "23", so the rest only has to know digits. */
function digits(text: string): string {
    const value = (w: string): number | undefined => {
        if (SMALL.includes(w)) return SMALL.indexOf(w);
        if (w in ORDINALS) return ORDINALS[w];
        return /th$/.test(w) && SMALL.includes(w.slice(0, -2)) ? SMALL.indexOf(w.slice(0, -2)) : undefined;
    };
    const out: string[] = [];
    const words = text.split(' ');
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const next = words[i + 1] === undefined ? undefined : value(words[i + 1]);
        if (w in TENS) {
            if (next && next < 10) { out.push(String(TENS[w] + next)); i++; } else out.push(String(TENS[w]));
        } else {
            out.push(String(value(w) ?? w.replace(/^(\d+)(st|nd|rd|th)$/, '$1')));
        }
    }
    return out.join(' ');
}

/** Take a date off the front of `text`. */
function takeDate(text: string, today: Date): { date: Date, rest: string } | null {
    const from = (days: number, months = 0) => {
        const last = new Date(today.getFullYear(), today.getMonth() + months + 1, 0).getDate();
        return new Date(today.getFullYear(), today.getMonth() + months, Math.min(today.getDate(), months ? last : 31) + days);
    };
    const rest = (m: RegExpMatchArray) => text.slice(m[0].length).trim();
    let m = text.match(/^(today|tomorrow)\b/);
    if (m) return { date: from(m[1] === 'today' ? 0 : 1), rest: rest(m) };
    m = text.match(/^(?:in )?(?:a|(\d+)) (day|week|month|year)s?\b/);
    if (m) {
        const n = Number(m[1] || 1);
        return n > 0 && n < 100 ? { date: m[2] === 'day' ? from(n) : m[2] === 'week' ? from(7 * n) : from(0, m[2] === 'month' ? n : 12 * n), rest: rest(m) } : null;
    }
    const named = text.match(new RegExp(`^(?:the )?${MONTH} (?:the )?(\\d{1,2})(?: (20\\d\\d))?\\b`));
    const slashed = named ? null : text.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](20\d\d|\d\d))?\b/);
    m = named || slashed;
    if (!m) return null;
    const month = named ? MONTHS.findIndex(name => name.startsWith(m![1].slice(0, 3))) : Number(m[1]) - 1;
    const day = Number(m[2]);
    const year = m[3] ? Number(m[3].length === 2 ? '20' + m[3] : m[3]) : today.getFullYear();
    let date = new Date(year, month, day);
    if (date.getMonth() !== month || date.getDate() !== day) return null;
    if (!m[3] && date < from(0)) date = new Date(year + 1, month, day);
    return { date, rest: rest(m) };
}

/**
 * Everything that was asked for, or null when any of it isn't a command.
 *
 * The microphone hears the whole kitchen, so this only accepts a sentence it
 * understands completely: "the kids left it in the freezer" changes nothing.
 */
export function understand(said: string, today = new Date()): Spoken[] | null {
    let text = digits(said.toLowerCase().replace(/[’']/g, '').replace(/(\d),(\d)/g, '$1$2').replace(/[^a-z0-9/.\- ]/g, ' ')
        .replace(/\.(?!\d)/g, ' ').replace(/([a-z])-([a-z])/g, '$1 $2').replace(/\s+/g, ' ').trim())
        .replace(/^(okay|ok|um|uh|oh|so|and|please|actually) /, '').replace(/ please$/, '');
    if (!text) return null;

    const named = text.match(/^(?:no |nope )?(?:thats|that is|its) (?:wrong|not right|not it|not what it is) (?:its|it is|thats|this is|that is) (?:(?:a|an|some|the) )?([a-z].{1,60})$/);
    if (named) return [{ kind: 'name', name: named[1] }];

    const added = understandAdd(text);
    if (added) return [added];

    const result: Spoken[] = [];
    while (text) {
        const take = (pattern: RegExp): RegExpMatchArray | null => {
            const m = text.match(pattern);
            if (m) text = text.slice(m[0].length).trim();
            return m;
        };
        let m: RegExpMatchArray | null;
        if (take(/^(undo( that| it)?|take (it|that|them) (back )?out|remove (it|that|them)|cancel (it|that)|never ?mind)\b/)) result.push({ kind: 'undo' });
        else if (take(/^((im|i am|were|we are|all)( all)? )?(done|finished)\b|^thats (all|everything|it)\b/)) result.push({ kind: 'done' });
        else if (m = take(new RegExp(`^(?:put |move )?(?:everything|all of (?:it|this|these|them)|the rest|all)(?: else)?(?: goes| go)?(?: in| into| to)?(?: the)? ${PLACE}\\b`))) result.push({ kind: 'all', place: placeOf(m[1]) });
        else if (take(/^(it |that |this |they )?(expires?|expiring|expiration( date)?( is)?|is good until|good until|good for|use by|best by|until)( on| by)?\b/)) {
            const found = takeDate(text, today);
            if (!found) return null;
            result.push({ kind: 'date', date: toDateString(found.date) });
            text = found.rest;
        }
        else if (m = take(/^(?:(?:there are|theres|i have|i got|we have|we got|make (?:it|that)|its|that is|thats|add) )?(\d{1,3})( more)?( of (?:them|those|these|it))?( more)?(?= |$)(?! ?(?:pounds?|lbs?|ounces?|oz|grams?|days?|weeks?|months?|years?)\b)/)) {
            const count = Number(m[1]);
            if (!count) return null;
            result.push({ kind: m[2] || m[4] ? 'more' : 'count', count });
        }
        else if (m = take(new RegExp(`^(?:(?:put|move) (?:it|that|this|them|those|these) |(?:it|that|this|they|these|those)(?: goes| go)? |goes |its |thats )?(?:in |into |to )?(?:the )?${PLACE}\\b`))) result.push({ kind: 'place', place: placeOf(m[1]) });
        else if (!(result.length && take(/^(and|then|please|it|its)\b/))) return null;
    }
    return result.length ? result : null;
}

/** "Add bananas", "two pounds of chicken thighs in the freezer". */
function understandAdd(text: string): Spoken | null {
    const m = text.match(/^(add |i have |i got |we got )?(?:(\d+(?:\.\d+)?|an?|half an?)(?: and a (half))? )?(?:(pounds?|lbs?|ounces?|oz|kilos?|kilograms?|kg|grams?|g)( and a half)? (?:of )?)?(.+)$/);
    if (!m) return null;
    const [, verb, amount, half, unit, unitHalf, rest] = m;
    if (!(verb === 'add ' || (unit && amount))) return null;
    const ending = rest.match(new RegExp(`^(.*?)(?: (?:in|into|to) the ${PLACE})?$`))!;
    const name = ending[1].replace(/^(of|some|the|a|an) /, '').trim();
    if (!/[a-z]{2}/.test(name) || /^(more|of them|another|it|that|them|this|one)\b/.test(name) || new RegExp(`^(to |in |into )?(the )?${PLACE}$`).test(name) || name.split(' ').length > 6) return null;
    const number = (!amount || /^an?$/.test(amount) ? 1 : /^half/.test(amount) ? 0.5 : Number(amount)) + (half || unitHalf ? 0.5 : 0);
    const grams = unit && GRAMS.find(([pattern]) => pattern.test(unit))![1] * number;
    return {
        kind: 'add', name, count: grams ? 1 : Math.max(1, Math.round(number)),
        ...(grams ? { grams: Math.round(grams) } : {}), ...(ending[2] ? { place: placeOf(ending[2]) } : {})
    };
}
