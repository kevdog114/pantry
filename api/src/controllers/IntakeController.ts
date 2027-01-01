import { NextFunction, Request, Response } from 'express';
import { Prisma, Product } from '@prisma/client';
import prisma from '../lib/prisma';
import {
    addToStock, asPlace, changeEntry, Entry, findByName, GoneError, hasDetails, mergeProducts, Place, undoEntry, usualPlace, Wanted
} from '../lib/intake';
import { cleanJson, executeWithFallback } from './GeminiController';

/**
 * What adding something came to: an entry, or a product that has to be weighed
 * before it can be added, or a barcode nobody knows.
 */
type Outcome =
    | { entry: Entry }
    | { weigh: { productId: number, title: string, place: Place, needsDetails: boolean } }
    | { unknown: true };

const handle = (work: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        res.json(await work(req));
    } catch (e) {
        if (e instanceof GoneError) res.status(409).json({ message: 'That changed in the meantime.' });
        else if (e instanceof BadRequest) res.status(400).json({ message: e.message });
        else next(e);
    }
};

class BadRequest extends Error { }

async function productFor(barcode: string): Promise<Product | null> {
    const label = barcode.match(/^s[k2]-(\d+)$/i);
    if (label) {
        const item = await prisma.stockItem.findUnique({ where: { id: parseInt(label[1]) }, include: { product: true } });
        return item?.product ?? null;
    }
    const found = await prisma.productBarcode.findUnique({ where: { barcode }, include: { product: true } });
    return found?.product ?? null;
}

async function addProduct(product: Product, wanted: Wanted, weighed = false): Promise<Outcome> {
    if (product.trackCountBy === 'weight' && !weighed) {
        return { weigh: { productId: product.id, title: product.title, place: wanted.place || (await usualPlace(product)).place, needsDetails: !hasDetails(product) } };
    }
    return { entry: await addToStock(product, wanted) };
}

function readWanted(body: any): Wanted {
    const quantity = Math.round(Number(body.quantity ?? 1));
    if (!(quantity >= 1 && quantity <= 99999)) throw new BadRequest('That is not an amount.');
    const date = body.expirationDate;
    if (date !== undefined && date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequest('That is not a date.');
    return { quantity, place: asPlace(body.place), expirationDate: date };
}

/** Add what was scanned, if the pantry knows it. Quick: no lookups. */
export const scan = handle(async (req): Promise<Outcome> => {
    const barcode = String(req.body.barcode || '').trim();
    if (!barcode) throw new BadRequest('No barcode.');
    const product = await productFor(barcode);
    return product ? addProduct(product, readWanted(req.body)) : { unknown: true };
});

/** Add by name or product, or a weighed amount of one, or a barcode once someone said what it is. */
export const add = handle(async (req): Promise<Outcome> => {
    const wanted = readWanted(req.body);
    const title = String(req.body.title || '').trim().slice(0, 100);
    const barcode = String(req.body.barcode || '').trim();
    let product = req.body.productId
        ? await prisma.product.findUnique({ where: { id: Number(req.body.productId) } })
        : title ? await findByName(title) ?? null : null;
    if (!product && !title) throw new BadRequest('Nothing to add.');
    product ??= await prisma.product.create({ data: { title: title[0].toUpperCase() + title.slice(1), trackCountBy: req.body.grams ? 'weight' : 'quantity' } });
    if (barcode) await prisma.productBarcode.upsert({ where: { barcode }, create: { barcode, productId: product.id }, update: { productId: product.id } });
    if (req.body.grams) {
        // "Two pounds of rice" of something kept by the bag is one more bag.
        return addProduct(product, product.trackCountBy === 'weight' ? wanted : { ...wanted, quantity: 1 }, true);
    }
    return addProduct(product, wanted);
});

/** Look up a barcode the pantry hasn't seen, and add it under its own name. Slow. */
export const identify = handle(async (req): Promise<Outcome & { created?: boolean, same?: { id: number, title: string } }> => {
    const barcode = String(req.body.barcode || '').trim();
    const wanted = readWanted(req.body);
    const found = await lookUp(barcode);
    if (!found) return { unknown: true };

    const [details, match] = await Promise.all([
        describe(found).catch(e => { console.warn('[Intake] No details for', found.name, e?.message); return {} as Details; }),
        similar(found).catch(e => { console.warn('[Intake] No match for', found.name, e?.message); return null; })
    ]);
    const title = details.title || found.name;
    const link = { barcode, brand: details.brand || found.brand || null, description: details.description || null };

    let product = await productFor(barcode) ?? await findByName(title) ?? null;
    let same: { id: number, title: string } | undefined;
    let created = false;
    if (product) {
        await prisma.productBarcode.upsert({ where: { barcode }, create: { ...link, productId: product.id }, update: {} });
    } else {
        try {
            product = await prisma.product.create({
                data: {
                    title, ...lifespans(details), storage: details.storage, trackCountBy: details.trackCountBy || 'quantity',
                    barcodes: { create: [link] },
                    tags: { connectOrCreate: (details.tags || []).map(name => ({ where: { name }, create: { name, group: 'General' } })) }
                }
            });
            created = true;
        } catch (e) {
            // The same barcode was added while this was being looked up.
            if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
            product = await productFor(barcode);
            if (!product) throw e;
        }
        // Counting and weighing don't mix, so there is no question to ask then.
        if (match && match.id !== product.id && match.trackCountBy === product.trackCountBy) same = { id: match.id, title: match.title };
    }
    return { ...await addProduct(product, wanted), created, same };
});

/** Find out how long a product keeps and where, if that isn't known. Never overwrites what is. */
export const details = handle(async (req): Promise<{ place: Place }> => {
    const product = await prisma.product.findUnique({ where: { id: Number(req.body.productId) } });
    if (!product) throw new GoneError();
    const wanted = asPlace(req.body.place);
    if (!hasDetails(product, wanted)) {
        const d = await describe({ name: product.title });
        const missing = Object.fromEntries(Object.entries(lifespans(d)).filter(([key]) => product[key as keyof Product] == null));
        const storage = product.storage || d.storage;
        return { place: (await usualPlace(await prisma.product.update({ where: { id: product.id }, data: { ...missing, storage } }))).place };
    }
    return { place: (await usualPlace(product)).place };
});

export const change = handle(async (req): Promise<{ entry: Entry }> => ({ entry: await changeEntry(req.body.entry, readWanted(req.body)) }));

export const undo = handle(async (req) => {
    await undoEntry(req.body.entry);
    return {};
});

/** A product that was just added is really another one, or has another name. */
export const correct = handle(async (req): Promise<{ productId: number, title: string }> => {
    const id = Number(req.body.productId);
    const title = String(req.body.title || '').trim().slice(0, 100);
    const [product, other] = await Promise.all([
        prisma.product.findUnique({ where: { id } }),
        req.body.intoId ? prisma.product.findUnique({ where: { id: Number(req.body.intoId) } }) : title ? findByName(title) : null
    ]);
    if (!product) throw new GoneError();
    if (other && other.id !== id) {
        if (other.trackCountBy !== product.trackCountBy) throw new BadRequest(`${other.title} is ${other.trackCountBy === 'weight' ? 'weighed' : 'counted'}, so these can't be put together.`);
        await mergeProducts(id, other.id);
        return { productId: other.id, title: other.title };
    }
    if (!title) throw new BadRequest('No name.');
    const renamed = await prisma.product.update({ where: { id }, data: { title: title[0].toUpperCase() + title.slice(1) } });
    return { productId: id, title: renamed.title };
});

// LOOKING THINGS UP

interface Found { name: string; brand?: string; categories?: string; }

interface Details {
    title?: string;
    brand?: string;
    description?: string;
    tags?: string[];
    storage?: Place;
    trackCountBy?: 'quantity' | 'weight';
    pantryLifespanDays?: number | null;
    refrigeratorLifespanDays?: number | null;
    freezerLifespanDays?: number | null;
    openedLifespanDays?: number | null;
}

/** The product's name from Open Food Facts; null when it has none or can't be reached. */
async function lookUp(barcode: string): Promise<Found | null> {
    if (!/^\d{6,14}$/.test(barcode)) return null;
    try {
        const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${barcode}?fields=product_name,brands,categories`, {
            headers: { 'User-Agent': 'PantryKiosk/1.0' }, signal: AbortSignal.timeout(8000)
        });
        const product = (await res.json() as any)?.product;
        const name = String(product?.product_name || '').trim();
        return name ? { name, brand: product.brands || undefined, categories: String(product.categories || '').slice(0, 300) || undefined } : null;
    } catch (e) {
        console.warn('[Intake] Open Food Facts did not answer', (e as Error).message);
        return null;
    }
}

async function askForJson(feature: string, prompt: string): Promise<any> {
    const { result } = await executeWithFallback(feature, async model => await model.generateContent({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
    }));
    return JSON.parse(cleanJson(result.response.text()));
}

const quoted = (found: Found) => `"${found.name}"${found.brand ? `, brand "${found.brand}"` : ''}${found.categories ? `, categories "${found.categories}"` : ''}`;

async function describe(found: Found): Promise<Details> {
    const d = await askForJson('gemini_barcode_details', `A household in the US just bought this grocery item, unopened: ${quoted(found)}.

Answer with one JSON object with these keys:
- title: a short, plain name in English without brand, size, or packaging words. "Kellogg's Frosted Flakes 15oz" is "Frosted Flakes". Keep a flavor or variety that tells it apart.
- brand: the brand, or "".
- description: a few words about this version, such as "15 oz can", or "".
- tags: one to three general food categories, such as "Snack".
- storage: where people keep it unopened after bringing it home: "fridge", "freezer" or "pantry". Things sold frozen go in the "freezer". Cans, dry goods and unopened jars go in the "pantry". Fresh meat, dairy and most cut produce go in the "fridge".
- pantryLifespanDays, refrigeratorLifespanDays, freezerLifespanDays: for each place, how many days it usually stays good there, unopened, counted from the day it was bought. Use null where it can't be kept.
- openedLifespanDays: how many days it stays good after opening, or null.
- trackCountBy: "weight" only for fresh meat, fish or deli food sold by weight; otherwise "quantity".`);

    const text = (v: unknown, max: number) => typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
    const days = (v: unknown) => Number(v) >= 1 && Number(v) <= 4000 ? Math.round(Number(v)) : null;
    return {
        title: text(d.title, 100), brand: text(d.brand, 100), description: text(d.description, 200),
        tags: [...new Set<string>((Array.isArray(d.tags) ? d.tags : []).map((t: unknown) => text(t, 40)).filter(Boolean))].slice(0, 3),
        storage: asPlace(String(d.storage || '').toLowerCase()),
        trackCountBy: d.trackCountBy === 'weight' ? 'weight' : 'quantity',
        pantryLifespanDays: days(d.pantryLifespanDays), refrigeratorLifespanDays: days(d.refrigeratorLifespanDays),
        freezerLifespanDays: days(d.freezerLifespanDays), openedLifespanDays: days(d.openedLifespanDays)
    };
}

const lifespans = ({ pantryLifespanDays, refrigeratorLifespanDays, freezerLifespanDays, openedLifespanDays }: Details) =>
    ({ pantryLifespanDays, refrigeratorLifespanDays, freezerLifespanDays, openedLifespanDays });

/** Something in the pantry that this may be another brand or size of. */
async function similar(found: Found): Promise<Product | null> {
    const products = await prisma.product.findMany({ where: { isLeftover: false, isPrep: false } });
    if (!products.length) return null;
    const { matchId } = await askForJson('gemini_product_match', `Scanned grocery item: ${quoted(found)}.

Products already in the pantry, as id: name
${products.map(p => `${p.id}: ${p.title}`).join('\n')}

Is the scanned item just another brand or size of one of these, so that in a recipe either would do? A different flavor, cut or kind of food is not the same.
Answer with one JSON object: {"matchId": the id, or null if there is none}`);
    return products.find(p => p.id === Number(matchId)) ?? null;
}
