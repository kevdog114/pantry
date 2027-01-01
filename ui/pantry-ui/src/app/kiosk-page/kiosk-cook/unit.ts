const SHORT: [RegExp, string][] = [
    [/^tablespoons?$/i, 'tbsp'], [/^teaspoons?$/i, 'tsp'], [/^grams?$/i, 'g'], [/^kilograms?$/i, 'kg'],
    [/^ounces?$/i, 'oz'], [/^fluid ounces?$/i, 'fl oz'], [/^(pounds?|lbs)$/i, 'lb'],
    [/^milliliters?$/i, 'ml'], [/^liters?$/i, 'l'], [/^packages?$/i, 'pkg']
];

/**
 * A recipe's unit, short enough for the column beside the ingredients, and
 * whatever else was saved with it: "grams (approx 1/2 cup)" is g, with the
 * rest as a note for after the name.
 */
export function shortUnit(saved?: string | null): { unit: string, note: string } {
    // Some were saved with stray text run on to them: "cup筋", "gramsMatched from ..."
    const clean = (saved || '').replace(/\p{Script=Han}/gu, '').replace(/([a-z])[A-Z].*$/, '$1').trim();
    const [, unit, note] = clean.match(/^([^(]*?)\s*(\(.*\))?$/) || ['', clean, ''];
    return { unit: SHORT.find(([long]) => long.test(unit))?.[1] ?? unit, note: note || '' };
}
