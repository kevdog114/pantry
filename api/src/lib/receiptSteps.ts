/**
 * Checks that a recipe step shortened for the receipt still says everything
 * the cook needs. The receipt is often the only copy in the kitchen, and the
 * model that shortens steps does lose details: "bake at 120-125F (medium-rare)
 * or 135-138F (medium)" came back as "120-138F".
 */

export interface ReceiptStep {
    action: string;
    text: string;
    note?: string;
}

const UNICODE_FRACTIONS = /[¼-¾⅐-⅞]/g;

/** Every number in the text as a value, so "1½", "1 1/2" and "1.5" match. */
export function numbersIn(text: string): number[] {
    const plain = text
        // "½".normalize('NFKD') is "1⁄2", with a fraction slash.
        .replace(UNICODE_FRACTIONS, f => ` ${f.normalize('NFKD').replace('⁄', '/')}`)
        // Fahrenheit is enough on the receipt: ignore "(220°C)".
        .replace(/\(\s*(?:about\s*)?\d+(?:\s*[-–]\s*\d+)?\s*°?\s*C\s*\)/gi, ' ');
    const found: number[] = [];
    for (const m of plain.matchAll(/(\d+)\s+(\d+)\/(\d+)|(\d+)\/(\d+)|\d+(?:\.\d+)?/g)) {
        if (m[1]) found.push(+m[1] + +m[2] / +m[3]);
        else if (m[4]) found.push(+m[4] / +m[5]);
        else found.push(+m[0]);
    }
    return found;
}

/** If the step says the first, the receipt has to say the second. */
const CUES: [string, RegExp, RegExp][] = [
    ['a "do not"', /\b(do not|don['’]t|never|avoid|without)\b/i, /\b(do not|don['’]t|not|never|avoid|without|no|omit)\b/i],
    ['an "until"', /\buntil\b/i, /\b(until|till|'til)\b/i],
    ['a condition', /\b(optional(ly)?|if)\b/i, /\b(optional(ly)?|opt|if|to)\b/i],
    ['overnight', /\bovernight\b/i, /\bovernight\b/i],
    ['covering', /\b(un)?cover(ed)?\b/i, /\b(un)?cover(ed)?\b/i],
];

/** "**Step 3: Knead:** ..." -> "Knead: ...". The printer has no use for markdown. */
const stripStepNumber = (text: string) =>
    text.replace(/\*\*|__/g, '').replace(/^\s*(?:step\s*)?\d+\s*[:.)](?!\d)\s*/i, '');

/** Also drops the number from a label like "Prep Step 1 (Freezer Pack):". It is not a detail. */
const withoutStepLabel = (text: string) =>
    stripStepNumber(text).replace(/^([^:.\d]{0,40})\bstep\s*\d+/i, '$1');

/** What `source` says that `printed` does not. Empty when nothing is missing. */
export function missingDetails(source: string, printed: string): string[] {
    const missing: string[] = [];
    const remaining = numbersIn(printed);
    for (const n of numbersIn(withoutStepLabel(source))) {
        const at = remaining.findIndex(p => Math.abs(p - n) < 0.01);
        if (at === -1) missing.push(String(n));
        else remaining.splice(at, 1);
    }
    for (const [name, inSource, inPrinted] of CUES) {
        if (inSource.test(source) && !inPrinted.test(printed)) missing.push(name);
    }
    return missing;
}

/** The original step, untouched apart from moving a leading "ROAST:" into the bold part. */
export function verbatimStep(instruction: string): ReceiptStep {
    const text = stripStepNumber(instruction).trim();
    const heading = text.match(/^([A-Za-z][^:.\d]{1,30}):\s+(\S[\s\S]*)$/);
    return heading ? { action: heading[1], text: heading[2] } : { action: '', text };
}

export const stepText = (s: any): string =>
    typeof s === 'string' ? s : [s?.action, s?.text, s?.note].filter(Boolean).join(' ');

/** True when saved receipt steps line up one to one with the recipe and lose nothing. */
export function isComplete(instructions: string[], printed: any[]): boolean {
    return Array.isArray(printed)
        && printed.length === instructions.length
        && instructions.every((source, i) => missingDetails(source, stepText(printed[i])).length === 0);
}
