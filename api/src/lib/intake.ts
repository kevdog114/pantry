import { Prisma, Product, StockItem } from '@prisma/client';
import prisma from './prisma';
import { calendarDateFromToday, getTimezone, parseCalendarDate, storedDate } from './dates';

/**
 * Putting groceries away: what the kiosk scans is added at once, with the best
 * guess of where it goes and how long it keeps, and then corrected or undone.
 *
 * Counted things with the same date and place share one stock entry, so a
 * change here only ever moves the amount that was added, never the whole entry.
 * Weighed packages have an entry each, which keeps its id: it is on the label.
 */

export type Place = 'fridge' | 'freezer' | 'pantry';
const PLACES: Place[] = ['fridge', 'freezer', 'pantry'];
export const asPlace = (value: unknown): Place | undefined => PLACES.find(p => p === value);

/** An amount that was put away, as the kiosk keeps track of it. */
export interface Entry {
    productId: number;
    title: string;
    stockItemId: number;
    quantity: number;
    weighed: boolean;
    place: Place;
    expirationDate: string | null;
    /** The estimated date for each place, so the screen can show a move at once. */
    dates: Record<Place, string>;
    /** How long it keeps isn't known yet; ask for details. */
    needsDetails: boolean;
    hasPhoto: boolean;
    /** What this checked off on the shopping list. */
    shoppingItemId: number | null;
}

/** The amount isn't there any more, for example because someone used it up. */
export class GoneError extends Error { }

type Db = Prisma.TransactionClient;

// SQLite has one writer; two scans at once would make one of them fail.
let queue: Promise<unknown> = Promise.resolve();
function write<T>(work: (db: Db) => Promise<T>): Promise<T> {
    const run = queue.then(() => prisma.$transaction(work));
    queue = run.catch(() => undefined);
    return run;
}

const knownDays = (product: Product, place: Place): number | null => ({
    fridge: product.refrigeratorLifespanDays, freezer: product.freezerLifespanDays, pantry: product.pantryLifespanDays
})[place];

export function daysIn(product: Product, place: Place): number {
    switch (place) {
        case 'freezer': return product.freezerLifespanDays || 180;
        case 'fridge': return product.refrigeratorLifespanDays || product.pantryLifespanDays || 14;
        case 'pantry': return product.pantryLifespanDays || product.refrigeratorLifespanDays || 365;
    }
}

async function estimates(product: Product): Promise<Record<Place, string>> {
    const date = async (place: Place) => storedDate(await calendarDateFromToday(daysIn(product, place)));
    return { fridge: await date('fridge'), freezer: await date('freezer'), pantry: await date('pantry') };
}

/** Whether it is known where this goes and how long it keeps there. */
export const hasDetails = (product: Product, place = asPlace(product.storage)) => !!product.storage && !!place && !!knownDays(product, place);

/** Where it went last time; `known` is false when that is only a guess from how long it keeps. */
export async function usualPlace(product: Product): Promise<{ place: Place, known: boolean }> {
    const last = asPlace(product.storage);
    if (last) return { place: last, known: true };
    const item = await prisma.stockItem.findFirst({
        where: { productId: product.id }, orderBy: { id: 'desc' }, include: { location: true }
    });
    if (item?.frozen) return { place: 'freezer', known: true };
    const named = item?.location && PLACES.find(p => PLACE_NAMES[p].test(item.location!.name));
    if (named) return { place: named, known: true };
    const { pantryLifespanDays: pantry, refrigeratorLifespanDays: fridge } = product;
    return { place: fridge && !(pantry && pantry >= fridge) ? 'fridge' : 'pantry', known: false };
}

const PLACE_NAMES: Record<Place, RegExp> = { fridge: /fridge|refrigerator/i, freezer: /freezer/i, pantry: /pantry|cupboard/i };

async function locationFor(db: Db, productId: number, place: Place): Promise<number | null> {
    const named = (await db.location.findMany()).filter(l => PLACE_NAMES[place].test(l.name));
    if (named.length <= 1) return named[0]?.id ?? null;
    // Two freezers: the one this is already in, or else it isn't known which.
    const there = await db.stockItem.findFirst({
        where: { productId, locationId: { in: named.map(l => l.id) } }, orderBy: { id: 'desc' }
    });
    return there?.locationId ?? null;
}

interface Spot { frozen: boolean; locationId: number | null; expirationDate: Date | null; }

async function put(db: Db, product: Product, quantity: number, spot: Spot): Promise<StockItem> {
    const weighed = product.trackCountBy === 'weight';
    const same = weighed ? null : await db.stockItem.findFirst({
        where: { productId: product.id, opened: false, ...spot }
    });
    if (same) return db.stockItem.update({ where: { id: same.id }, data: { quantity: { increment: quantity } } });
    return db.stockItem.create({
        data: {
            productId: product.id, quantity, ...spot, canPartialUse: weighed, unit: weighed ? 'g' : 'unit',
            frozenDate: spot.frozen ? new Date() : null
        }
    });
}

/** Take back an amount that was put away. */
async function take(db: Db, stockItemId: number, quantity: number): Promise<void> {
    const item = await db.stockItem.findUnique({ where: { id: stockItemId } });
    if (!item || item.quantity < quantity) throw new GoneError();
    if (item.quantity === quantity) await db.stockItem.delete({ where: { id: item.id } });
    else await db.stockItem.update({ where: { id: item.id }, data: { quantity: item.quantity - quantity } });
}

/** The date asked for, or the estimate for the place when none was. */
async function dateFor(product: Product, place: Place, wanted: string | null | undefined): Promise<Date | null> {
    if (wanted === undefined) return calendarDateFromToday(daysIn(product, place));
    return wanted === null ? null : parseCalendarDate(wanted, await getTimezone());
}

async function entry(product: Product, item: StockItem, quantity: number, place: Place, shoppingItemId: number | null): Promise<Entry> {
    return {
        productId: product.id, title: product.title, stockItemId: item.id, quantity, place,
        weighed: product.trackCountBy === 'weight',
        expirationDate: item.expirationDate ? storedDate(item.expirationDate) : null,
        dates: await estimates(product), needsDetails: !hasDetails(product, place), shoppingItemId,
        hasPhoto: await prisma.file.count({ where: { products: { some: { id: product.id } } } }) > 0
    };
}

export interface Wanted {
    quantity: number;
    place?: Place;
    /** YYYY-MM-DD, null for never; left out for the estimate. */
    expirationDate?: string | null;
}

export async function addToStock(product: Product, wanted: Wanted): Promise<Entry> {
    const { place, known } = wanted.place ? { place: wanted.place, known: true } : await usualPlace(product);
    const expirationDate = await dateFor(product, place, wanted.expirationDate);
    const { item, shopping } = await write(async db => {
        const locationId = await locationFor(db, product.id, place);
        const item = await put(db, product, wanted.quantity, { frozen: place === 'freezer', locationId, expirationDate });
        if (known && product.storage !== place) await db.product.update({ where: { id: product.id }, data: { storage: place } });

        const open = await db.shoppingListItem.findMany({ where: { checked: false } });
        const shopping = open.find(i => i.productId === product.id) || open.find(i => sameName(i.name, product.title));
        if (shopping) await db.shoppingListItem.update({ where: { id: shopping.id }, data: { checked: true } });
        return { item, shopping };
    });
    return entry(product, item, wanted.quantity, place, shopping?.id ?? null);
}

/** Change how many, where or until when, for the amount that was added. */
export async function changeEntry(was: Entry, wanted: Wanted): Promise<Entry> {
    const product = await prisma.product.findUnique({ where: { id: was.productId } });
    if (!product) throw new GoneError();
    const place = wanted.place || was.place;
    const expirationDate = await dateFor(product, place, wanted.expirationDate);
    const item = await write(async db => {
        if (place !== was.place) await db.product.update({ where: { id: product.id }, data: { storage: place } });
        const locationId = await locationFor(db, product.id, place);
        const spot = { frozen: place === 'freezer', locationId, expirationDate };
        if (product.trackCountBy === 'weight') {
            const current = await db.stockItem.findUnique({ where: { id: was.stockItemId } });
            if (!current) throw new GoneError();
            return db.stockItem.update({
                where: { id: current.id },
                data: { ...spot, quantity: wanted.quantity, frozenDate: spot.frozen ? current.frozenDate || new Date() : null }
            });
        }
        await take(db, was.stockItemId, was.quantity);
        return put(db, product, wanted.quantity, spot);
    });
    return entry(product, item, wanted.quantity, place, was.shoppingItemId);
}

export async function undoEntry(was: Entry): Promise<void> {
    await write(async db => {
        await take(db, was.stockItemId, was.quantity);
        if (was.shoppingItemId) {
            await db.shoppingListItem.updateMany({ where: { id: was.shoppingItemId }, data: { checked: false } });
        }
    });
}

/** "Bananas" and "banana" are the same thing. */
export function sameName(a: string, b: string): boolean {
    const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(Boolean)
        .map(w => w.length > 3 ? w.replace(/(ches|shes|xes|oes)$/, m => m.slice(0, -2)).replace(/ies$/, 'y').replace(/([^s])s$/, '$1') : w).join(' ');
    return !!plain(a) && plain(a) === plain(b);
}

export async function findByName(title: string): Promise<Product | undefined> {
    const products = await prisma.product.findMany({ where: { isLeftover: false, isPrep: false } });
    return products.find(p => p.title.toLowerCase() === title.toLowerCase()) || products.find(p => sameName(p.title, title));
}

/** Everything that was `fromId` is `intoId` from now on, its barcodes too. */
export async function mergeProducts(fromId: number, intoId: number): Promise<void> {
    await write(async db => {
        const move = { where: { productId: fromId }, data: { productId: intoId } };
        await db.stockItem.updateMany(move);
        await db.productBarcode.updateMany(move);
        await db.shoppingListItem.updateMany(move);
        await db.recipeProduct.updateMany(move);
        await db.mealPlan.updateMany(move);
        await db.recipe.updateMany({ where: { instructionForProductId: fromId }, data: { instructionForProductId: intoId } });
        // Its pictures too, or a photo of the new one would be lost.
        const { files } = await db.product.findUniqueOrThrow({ where: { id: fromId }, select: { files: { select: { id: true } } } });
        await db.product.update({ where: { id: intoId }, data: { files: { connect: files } } });
        await db.product.delete({ where: { id: fromId } });
    });
}
