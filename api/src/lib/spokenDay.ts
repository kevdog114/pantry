/**
 * The calendar date (YYYY-MM-DD) someone means by "yesterday", "next Friday" or
 * "March 3rd". The language model passes on the words: working out the date
 * itself, it got the year or the weekday wrong.
 */

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const NUMBERS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `today` is YYYY-MM-DD. `ahead` says which way a day without a year or a week
 * points: ahead for a best by date, back for the day something was made.
 * null when it isn't a day.
 */
export function spokenDay(said: string, today: string, ahead: boolean): string | null {
    const now = new Date(`${today}T12:00:00Z`);
    const text = said.toLowerCase().replace(/[,.]/g, ' ').replace(/\b(on|the|of|by)\b/g, ' ').replace(/(\d)(st|nd|rd|th)\b/g, '$1').replace(/\s+/g, ' ').trim();
    const iso = (d: Date) => d.toISOString().split('T')[0];
    const plus = (days: number) => iso(new Date(now.getTime() + days * DAY_MS));
    const date = (y: number, m: number, d: number) => {
        const made = new Date(Date.UTC(y, m, d, 12));
        return made.getUTCMonth() === m && made.getUTCDate() === d ? made : null;
    };
    /** That day this year, or the year before or after when that is what is meant. */
    const nearest = (m: number, d: number) => {
        const y = now.getUTCFullYear();
        const days = [y - 1, y, y + 1, y + 2, y + 3, y + 4].map(year => date(year, m, d)).filter((x): x is Date => !!x);
        if (ahead) return days.find(x => x >= now) || null;
        return days.sort((a, b) => Math.abs(a.getTime() - now.getTime()) - Math.abs(b.getTime() - now.getTime()))[0] || null;
    };
    const result = (d: Date | null) => d && iso(d);
    let m: RegExpMatchArray | null;

    if ((m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) return result(date(+m[1], +m[2] - 1, +m[3]));
    if ((m = text.match(/^(\d{1,2})[\/-](\d{1,2})(?:[\/-](\d{2}|\d{4}))?$/))) {
        return result(m[3] ? date(+m[3] % 100 + 2000, +m[1] - 1, +m[2]) : nearest(+m[1] - 1, +m[2]));
    }
    if (/^(today|now|tonight|this (morning|afternoon|evening))$/.test(text)) return today;
    if (/^(yesterday( (morning|afternoon|evening))?|last night)$/.test(text)) return plus(-1);
    if (text === 'day before yesterday') return plus(-2);
    if (/^tomorrow( (morning|afternoon|evening|night))?$/.test(text)) return plus(1);
    if (text === 'day after tomorrow') return plus(2);

    if ((m = text.match(/^(?:(in|within) )?(\d+|an?|couple|a couple|[a-z]+) (day|week|month|year)s?( ago| from (?:now|today))?$/))) {
        const count = /^\d+$/.test(m[2]) ? +m[2] : /^an?$/.test(m[2]) ? 1 : /couple/.test(m[2]) ? 2 : NUMBERS.indexOf(m[2]);
        if (count >= 0 && count <= 3650 && !(m[1] && m[4] === ' ago')) {
            const step = count * (m[4] === ' ago' || (!m[1] && !m[4] && !ahead) ? -1 : 1);
            if (m[3] === 'day') return plus(step);
            if (m[3] === 'week') return plus(step * 7);
            const months = now.getUTCMonth() + step * (m[3] === 'year' ? 12 : 1);
            const last = new Date(Date.UTC(now.getUTCFullYear(), months + 1, 0)).getUTCDate();
            return iso(new Date(Date.UTC(now.getUTCFullYear(), months, Math.min(now.getUTCDate(), last), 12)));
        }
    }
    if (text === 'next week') return plus(7);
    if (text === 'last week') return plus(-7);

    if ((m = text.match(/^(?:(last|this|this past|this coming|next) )?(sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:day)?(?: (?:morning|afternoon|evening|night))?$/))) {
        const weekday = WEEKDAYS.findIndex(w => w.startsWith(m![2].slice(0, 3)));
        const on = (weekday - now.getUTCDay() + 7) % 7; // 0 when it is that day today
        if (/last|past/.test(m[1] || '') || (!ahead && !/next|coming/.test(m[1] || ''))) return plus(on ? on - 7 : m[1] && m[1] !== 'this' ? -7 : 0);
        // "Next Friday" on a Wednesday isn't the one in two days.
        return plus(m[1] === 'next' && on < 4 ? on + 7 : on);
    }

    const month = (name: string) => MONTHS.indexOf(name.slice(0, 3));
    const year = '(?: (\\d{4}))?';
    if ((m = text.match(new RegExp(`^${MONTH} (\\d{1,2})${year}$`)))) return result(m[3] ? date(+m[3], month(m[1]), +m[2]) : nearest(month(m[1]), +m[2]));
    if ((m = text.match(new RegExp(`^(\\d{1,2}) ${MONTH}${year}$`)))) return result(m[3] ? date(+m[3], month(m[2]), +m[1]) : nearest(month(m[2]), +m[1]));
    // "Best by June 2028" is good until the end of it.
    if ((m = text.match(new RegExp(`^(?:end )?${MONTH} (\\d{4})$`)))) return iso(new Date(Date.UTC(+m[2], month(m[1]) + 1, 0, 12)));
    return null;
}

/** What a label calls its date, as the kiosk's Labels screen does. "made" is Prepared, "use by" is Best by. */
export function labelKind(said: unknown): string | undefined {
    const text = typeof said === 'string' ? said.toLowerCase() : '';
    if (/best|use|sell|expir|good|eat|before|until/.test(text)) return 'Best by';
    if (/open/.test(text)) return 'Opened';
    if (/thaw|defrost/.test(text)) return 'Thawed';
    if (/froze|freez/.test(text)) return 'Frozen';
    if (/prepar|prep|made|make|cook|bake/.test(text)) return 'Prepared';
    return undefined;
}
