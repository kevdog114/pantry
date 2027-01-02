import { fitWords, labelWords } from './fit-words';

describe('words on a label', () => {
    // Every letter half as wide as it is tall
    const measure = (text: string, size: number) => text.length * size / 2;

    it('makes short words as large as they fit', () => {
        expect(fitWords('Spicy', true, false, measure)).toEqual({ size: 76, lines: ['Spicy'] });
        expect(fitWords('A', true, false, measure).size).toBe(84);
    });
    it('breaks between words, never inside one', () => {
        expect(fitWords('Do Not Eat', true, false, measure).lines).toEqual(['Do Not', 'Eat']);
    });
    it('leaves room for the date', () => {
        const words = 'Please Save Some Of This Soup For Dad';
        expect(fitWords(words, true, true, measure).size).toBeLessThan(fitWords(words, true, false, measure).size);
    });
    it('shows what is cut off', () => {
        const long = fitWords('x'.repeat(400), true, false, measure);
        expect(long.size).toBe(16);
        expect(long.lines[long.lines.length - 1]).toMatch(/…$/);
    });
    it('takes the words out of what was said', () => {
        expect(labelWords('Spicy.')).toBe('Spicy');
        expect(labelWords(' do not eat! ')).toBe('Do not eat');
        expect(labelWords('Print a label that says spicy')).toBe('Spicy');
        expect(labelWords("Grandma's chili")).toBe("Grandma's chili");
    });
});
