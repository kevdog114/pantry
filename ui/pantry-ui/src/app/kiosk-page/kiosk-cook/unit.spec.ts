import { shortUnit } from './unit';

describe('shortUnit', () => {
    const cases: [string | null | undefined, string, string][] = [
        ['tablespoons', 'tbsp', ''], ['Teaspoon', 'tsp', ''], ['pounds', 'lb', ''], ['cups', 'cups', ''],
        ['grams (approx 1/2 cup)', 'g', '(approx 1/2 cup)'], ['cup筋', 'cup', ''], ['gramsMatched from 1.5 tbsp', 'g', ''],
        ['head or 12 oz bag', 'head or 12 oz bag', ''], ['(optional)', '', '(optional)'], [null, '', ''], [undefined, '', '']
    ];
    for (const [saved, unit, note] of cases) {
        it(`shortens ${saved}`, () => expect(shortUnit(saved)).toEqual({ unit, note }));
    }
});
