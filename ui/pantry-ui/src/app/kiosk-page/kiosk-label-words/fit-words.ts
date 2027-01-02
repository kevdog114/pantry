/** Words broken into lines, and their size in the printer's dots. */
export interface FittedWords { size: number; lines: string[]; }

/**
 * The largest size at which the words fit a label without breaking one, as
 * draw_words_label in rpi-kiosk/bridge/print_label.py does it, for the preview.
 * `measure` gives the width of a text at a size.
 */
export function fitWords(words: string, square: boolean, dated: boolean, measure: (text: string, size: number) => number): FittedWords {
    const [width, height] = square ? [190, 190 - (dated ? 26 : 0)] : [648, 152 - (dated ? 46 : 0)];
    const smallest = 16;
    for (let size = square ? 84 : 130; size >= smallest; size--) {
        const lines = wrap(words, text => measure(text, size) <= width);
        if (lines && lines.length * Math.floor(size * 1.08) <= height) return { size, lines };
    }
    // Too much for the label: the printer breaks words here, and ends with an ellipsis
    const lines = wrap(words, text => measure(text, smallest) <= width, true)!;
    const room = Math.floor(height / Math.floor(smallest * 1.08));
    return { size: smallest, lines: lines.length > room ? [...lines.slice(0, room - 1), lines[room - 1] + '…'] : lines };
}

/** null when a word is too wide for a line of its own, unless words may be broken. */
function wrap(words: string, fits: (text: string) => boolean, anywhere = false): string[] | null {
    const lines: string[] = [];
    let line = '';
    for (const part of anywhere ? [...words] : words.split(/\s+/).filter(Boolean)) {
        const longer = anywhere ? line + part : line ? `${line} ${part}` : part;
        if (fits(longer)) { line = longer; continue; }
        if (!anywhere && !fits(part)) return null;
        if (line) lines.push(line.trim());
        line = part;
    }
    if (line.trim()) lines.push(line.trim());
    return lines;
}

/** "Spicy." as the speech recognizer writes it, or "a label that says spicy": just the words, as on a label. */
export function labelWords(said: string): string {
    const words = said.trim().replace(/[.!?,\s]+$/, '')
        .replace(/^(please\s+)?((print|make)\s+(me\s+)?)?(a\s+)?(label\s+)?(that\s+)?(says|saying)\s+/i, '');
    return words.charAt(0).toUpperCase() + words.slice(1);
}
