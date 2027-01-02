import fs from 'fs';
import path from 'path';

/** Food facts that don't change, made by scripts/build-reference.py and read the first time they are needed. */
export function reference<T>(name: string): () => T[] {
    let rows: T[] | null = null;
    return () => rows ??= JSON.parse(fs.readFileSync(path.join(__dirname, '../../reference', `${name}.json`), 'utf8'));
}

/** "Tomatoes, cherry" to tomato, cherry: lower case, no plurals, no accents. */
export const foodWords = (text: string): string[] => text.toLowerCase().normalize('NFD').replace(/[̀-ͯ'’]/g, '')
    .split(/[^a-z]+/).filter(w => w.length > 1).map(singular);

function singular(word: string): string {
    if (word.length < 4 || /(ss|us|is)$/.test(word) || word === 'molasses') return word;
    if (/(tomato|potato|mango|avocado)es$/.test(word) || /(sh|ch|x)es$/.test(word)) return word.slice(0, -2);
    if (word.endsWith('ies') && !/(cookies|brownies|smoothies|pies)$/.test(word)) return word.slice(0, -3) + 'y';
    if (word.endsWith('leaves') || word.endsWith('halves')) return word.slice(0, -3) + 'f';
    return word.endsWith('s') ? word.slice(0, -1) : word;
}

/** The rows sharing the rarest words with this text, closest first. Short names before long ones. */
export function closest<T>(rows: T[], textOf: (row: T) => string, text: string, most: number): T[] {
    const wanted = new Set(foodWords(text));
    const all = rows.map(row => ({ row, words: new Set(foodWords(textOf(row))) }));
    const rarity = new Map([...wanted].map(w => [w, Math.log(1 + all.length / (1 + all.filter(r => r.words.has(w)).length))]));
    return all.map(({ row, words }) => ({
        row, score: [...wanted].reduce((sum, w) => sum + (words.has(w) ? rarity.get(w)! : 0), 0), length: words.size
    })).filter(r => r.score > 0).sort((a, b) => b.score - a.score || a.length - b.length).slice(0, most).map(r => r.row);
}
