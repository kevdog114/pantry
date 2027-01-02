import { fillEquivalents } from '../services/Equivalents';
import { NextFunction, Response, Request } from "express";
import prisma from '../lib/prisma';
import { Server } from 'socket.io';
import { randomUUID } from 'crypto';
import { dateInZone, getTimezone, storedDate, today } from '../lib/dates';
import { isComplete, verbatimStep } from '../lib/receiptSteps';
import { generateReceiptSteps, determineSafeCookingTemps } from '../services/RecipeAIService';

// Helper to fetch all abbreviations
const getAbbreviations = async () => {
    try {
        const abbrs = await prisma.wordAbbreviation.findMany();
        return abbrs.map(a => ({ words: a.words, short: a.short }));
    } catch (e) {
        console.warn('[LabelPrinter] Failed to fetch abbreviations', e);
        return [];
    }
};

export const printLabel = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    // Legacy endpoint
    res.status(501).json({ message: "Legacy endpoint not supported in new system yet." });
}

// Helper to send print command and wait for result
const sendPrintCommandAndWait = async (targetSocket: any, payload: any): Promise<{ success: boolean, message: string }> => {
    const socketId = targetSocket.id || 'unknown';
    const printType = payload.type || 'UNKNOWN';
    const startTime = Date.now();

    return new Promise((resolve, reject) => {
        const requestId = randomUUID();
        payload.requestId = requestId;

        console.log(`[Print] Sending ${printType} print job (id=${requestId.slice(0, 8)}) to socket ${socketId}, queue depth: ${printJobQueue.length}`);

        const timeout = setTimeout(() => {
            cleanup();
            const elapsed = Date.now() - startTime;
            console.error(`[Print] TIMEOUT after ${elapsed}ms for ${printType} (id=${requestId.slice(0, 8)}), socket=${socketId}, queue depth: ${printJobQueue.length}`);
            resolve({ success: false, message: "Print command timed out (no response from device)." });
        }, 32000 + 3000 * (Number(payload.data?.copies) || 1)); // Just longer than the bridge gives the job

        const listener = (data: any) => {
            if (data && data.requestId === requestId) {
                cleanup();
                const elapsed = Date.now() - startTime;
                if (data.success) {
                    console.log(`[Print] SUCCESS ${printType} (id=${requestId.slice(0, 8)}) in ${elapsed}ms`);
                } else {
                    console.error(`[Print] FAILED ${printType} (id=${requestId.slice(0, 8)}) in ${elapsed}ms: ${data.message}`);
                }
                resolve({
                    success: data.success,
                    message: data.message
                });
            }
        };

        const cleanup = () => {
            clearTimeout(timeout);
            targetSocket.off('print_complete', listener);
        };

        targetSocket.on('print_complete', listener);
        targetSocket.emit('print_label', payload);
    });
};

// Server-side print queue to serialize concurrent requests
// Prevents multiple sendPrintCommandAndWait from running simultaneously
// which can cause timeouts when the bridge queues them internally
const printJobQueue: Array<() => Promise<void>> = [];
let isProcessingPrintQueue = false;

const processPrintJobQueue = async () => {
    if (isProcessingPrintQueue) return;
    isProcessingPrintQueue = true;

    while (printJobQueue.length > 0) {
        const job = printJobQueue.shift()!;
        try {
            await job();
        } catch (e) {
            console.error('[PrintQueue] Job failed:', e);
        }
    }

    isProcessingPrintQueue = false;
    if (printJobQueue.length > 0) {
        console.log(`[PrintQueue] Still processing, remaining jobs: ${printJobQueue.length}`);
    }
};

const enqueuePrint = (job: () => Promise<void>) => {
    printJobQueue.push(job);
    processPrintJobQueue();
};

// Helper to find target socket
const findTargetSocket = async (io: any, deviceType: string = 'PRINTER'): Promise<any> => {
    const connectedSockets = await io.fetchSockets();

    for (const socket of connectedSockets) {
        const pat = (socket as any).pat;
        const clientType = (socket as any).clientType;

        if (!pat) continue;

        // Only target bridge connections, not frontend browser sessions
        if (clientType !== 'bridge') continue;

        if (pat.description && pat.description.startsWith('Kiosk Login - ')) {
            const kioskName = pat.description.substring('Kiosk Login - '.length);
            const kiosk = await prisma.kiosk.findFirst({
                where: { userId: pat.userId, name: kioskName },
                include: { devices: true }
            });

            if (kiosk) {
                const printer = kiosk.devices.find(d => d.type === deviceType && (d.status === 'ONLINE' || d.status === 'READY'));
                if (printer) {
                    return socket;
                }
            }
        }
    }
    return null;
}


/** A dated label ("Prepared, Jan 1"), somebody's own words, or both. Nothing to scan, nothing saved. */
export const printPlainLabel = async (
    io: any,
    label: { type?: string; date?: string; words?: string; size?: string; copies?: number }
): Promise<LabelPrintResult> => {
    // The printer's font has no emoji; they would come out as empty boxes.
    const words = (label.words || '').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (label.words && !words) return { success: false, message: "There are no words to print.", status: 400 };

    const targetSocket = await findTargetSocket(io);
    if (!targetSocket) return { success: false, message: "No online label printers found.", status: 503 };

    const dated = words ? { type: label.type, date: label.date } : { type: label.type || "Label", date: label.date || await today() };
    const result = await sendQueuedPrint(targetSocket, {
        type: 'QUICK_LABEL',
        data: { ...dated, words: words || undefined, size: label.size || await detectLabelSize(), copies: label.copies || 1 }
    });
    return result.success
        ? { success: true, message: "Print successful.", status: 200 }
        : { success: false, message: "Print failed: " + result.message, status: 500 };
}

export const printQuickLabel = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    try {
        const { type, date, words, size, copies } = req.body;
        const result = await printPlainLabel(req.app.get('io'), { type, date, words, size: size || 'continuous', copies });
        res.status(result.status).json({ success: result.success, message: result.message });
    } catch (e) {
        console.error('Error printing quick label', e);
        res.status(500).json({ message: "Failed to print the label" });
    }
}

export type LabelPrintResult = { success: boolean; message: string; status: number };

/**
 * The label size the online printer has loaded, as the UI works it out:
 * narrow die-cut is '23mm', anything 50mm+ is continuous tape. Callers that
 * don't pass a size (chat tools) use this so the layout matches the media.
 */
const detectLabelSize = async (): Promise<string> => {
    const printer = await prisma.hardwareDevice.findFirst({
        where: { type: 'PRINTER', status: { in: ['ONLINE', 'READY'] } },
        orderBy: { lastSeen: 'desc' }
    });
    try {
        const details = JSON.parse(printer?.details || '{}');
        const w = details.detected_label?.width;
        if (w > 0 && w < 30) return '23mm';
    } catch { /* fall through */ }
    return 'continuous';
};

const sendQueuedPrint = (targetSocket: any, payload: any) =>
    new Promise<{ success: boolean, message: string }>((resolve) => {
        enqueuePrint(async () => {
            resolve(await sendPrintCommandAndWait(targetSocket, payload));
        });
    });

export const printStockLabelById = async (
    io: any,
    stockId: number,
    opts: { size?: string; copies?: number } = {}
): Promise<LabelPrintResult> => {
    const stockItem = await prisma.stockItem.findUnique({
        where: { id: stockId },
        include: { product: true }
    });
    if (!stockItem) return { success: false, message: "Stock item not found", status: 404 };

    const targetSocket = await findTargetSocket(io);
    if (!targetSocket) return { success: false, message: "No online label printers found.", status: 503 };

    const abbreviations = await getAbbreviations();
    const tz = await getTimezone();
    const payload = {
        type: 'STOCK_LABEL',
        data: {
            title: stockItem.product.title,
            expirationDate: stockItem.expirationDate ? storedDate(stockItem.expirationDate) : 'N/A',
            quantity: stockItem.quantity,
            stockId: stockItem.id,
            qrData: `S2-${stockItem.id}`,
            size: opts.size || await detectLabelSize(),
            copies: opts.copies || 1,
            frozen: stockItem.frozen,
            opened: stockItem.opened,
            leftover: stockItem.product.isLeftover, // Kept as opened, but nobody opened it: it was made
            openedDate: stockItem.openedDate ? dateInZone(stockItem.openedDate, tz) : null,
            frozenDate: stockItem.frozenDate ? dateInZone(stockItem.frozenDate, tz) : null,
            createdDate: stockItem.createdAt ? dateInZone(stockItem.createdAt, tz) : null,
            abbreviations
        }
    };

    const result = await sendQueuedPrint(targetSocket, payload);
    return result.success
        ? { success: true, message: "Label printed successfully.", status: 200 }
        : { success: false, message: "Print failed: " + result.message, status: 500 };
}

export const printStockLabel = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    try {
        const { size, copies } = req.body;
        const result = await printStockLabelById(req.app.get('io'), parseInt(req.params.id), {
            // The UI has always sent a size; keep its old fallback for anything that doesn't.
            size: size || 'standard',
            copies
        });
        res.status(result.status).json({ success: result.success, message: result.message });
    } catch (e) {
        console.error('Error printing label', e);
        res.status(500).json({ message: "Failed to print label" });
    }
}
export const printModifierLabel = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    try {
        const { action, date, expiration, copies, size } = req.body;
        const io = req.app.get('io');

        const targetSocket = await findTargetSocket(io);

        if (!targetSocket) {
            res.status(503).json({ message: "No online label printers found." });
            return;
        }

        const payload = {
            type: 'MODIFIER_LABEL',
            data: {
                action: action || "Modified",
                date: date || await today(),
                expiration: expiration || "N/A",
                copies: copies || 1,
                size: size || 'continuous'
            }
        };

        const resultPromise = new Promise<{ success: boolean, message: string }>((resolve) => {
            enqueuePrint(async () => {
                const result = await sendPrintCommandAndWait(targetSocket, payload);
                resolve(result);
            });
        });

        const result = await resultPromise;

        if (result.success) {
            res.json({ success: true, message: "Modifier label printed." });
        } else {
            res.status(500).json({ success: false, message: "Print failed: " + result.message });
        }

    } catch (e) {
        console.error('Error printing modifier label', e);
        res.status(500).json({ message: "Failed to print modifier label" });
    }
}

export const printRecipeLabelById = async (
    io: any,
    recipeId: number,
    opts: { size?: string; copies?: number } = {}
): Promise<LabelPrintResult> => {
    const recipe = await prisma.recipe.findUnique({ where: { id: recipeId } });
    if (!recipe) return { success: false, message: "Recipe not found", status: 404 };

    const targetSocket = await findTargetSocket(io);
    if (!targetSocket) return { success: false, message: "No online label printers found.", status: 503 };

    const abbreviations = await getAbbreviations();
    const payload = {
        type: 'RECIPE_LABEL',
        data: {
            title: recipe.name,
            preparedDate: await today(),
            qrData: `R-${recipe.id}`,
            size: opts.size || await detectLabelSize(),
            copies: opts.copies || 1,
            abbreviations
        }
    };

    const result = await sendQueuedPrint(targetSocket, payload);
    return result.success
        ? { success: true, message: "Label printed successfully.", status: 200 }
        : { success: false, message: "Print failed: " + result.message, status: 500 };
}

export const printRecipeLabel = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    try {
        const { size, copies } = req.body;
        const result = await printRecipeLabelById(req.app.get('io'), parseInt(req.params.id), {
            size: size || 'continuous',
            copies
        });
        res.status(result.status).json({ success: result.success, message: result.message });
    } catch (e) {
        console.error('Error printing recipe label', e);
        res.status(500).json({ message: "Failed to print recipe label" });
    }
}
export const printAssetLabel = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    try {
        const id = parseInt(req.params.id);
        const item = await prisma.equipment.findUnique({
            where: { id }
        });

        if (!item) {
            res.status(404).json({ message: "Equipment not found" });
            return;
        }

        const io = req.app.get('io');
        const targetSocket = await findTargetSocket(io);

        if (!targetSocket) {
            res.status(503).json({ message: "No online label printers found." });
            return;
        }

        const payload = {
            type: 'ASSET_LABEL',
            data: {
                name: item.name,
                purchaseDate: item.purchaseDate ? item.purchaseDate.toISOString().split('T')[0] : '',
                qrData: `E-${item.id}`
            }
        };

        const resultPromise = new Promise<{ success: boolean, message: string }>((resolve) => {
            enqueuePrint(async () => {
                const result = await sendPrintCommandAndWait(targetSocket, payload);
                resolve(result);
            });
        });

        const result = await resultPromise;

        if (result.success) {
            res.json({ success: true, message: "Label printed." });
        } else {
            res.status(500).json({ success: false, message: "Print failed: " + result.message });
        }
    } catch (e) {
        console.error('Error printing asset label', e);
        res.status(500).json({ message: "Failed to print asset label" });
    }
}

export const printShoppingList = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    try {
        const io = req.app.get('io');
        const targetSocket = await findTargetSocket(io, 'RECEIPT_PRINTER');

        if (!targetSocket) {
            res.status(503).json({ message: "No online receipt printers found." });
            return;
        }

        // Fetch shopping list
        let list = await prisma.shoppingList.findFirst({
            include: {
                items: {
                    include: { product: true },
                    orderBy: { checked: 'asc' }
                }
            }
        });

        if (!list || !list.items || list.items.length === 0) {
            res.status(404).json({ message: "Shopping list is empty." });
            return;
        }

        const toBuy = list.items.filter(i => !i.checked);
        if (toBuy.length === 0) {
            res.status(404).json({ message: "Everything on the shopping list is checked off." });
            return;
        }

        // Sent as a RECEIPT: the kiosk never had a handler for a separate
        // shopping list type, so those jobs timed out without printing.
        const payload = {
            type: 'RECEIPT',
            data: {
                title: 'Shopping List',
                date: await receiptTimestamp(),
                itemsHeading: `${toBuy.length} TO BUY:`,
                items: toBuy.map(i => ({
                    name: `[ ] ${i.name || i.product?.title || 'Unknown'}`,
                    quantity: [i.quantity || 1, i.unit].filter(Boolean).join(' ')
                }))
            }
        };

        const resultPromise = new Promise<{ success: boolean, message: string }>((resolve) => {
            enqueuePrint(async () => {
                const result = await sendPrintCommandAndWait(targetSocket, payload);
                resolve(result);
            });
        });

        const result = await resultPromise;

        if (result.success) {
            res.json({ success: true, message: "Shopping list sent to printer." });
        } else {
            res.status(500).json({ success: false, message: "Print failed: " + result.message });
        }

    } catch (e) {
        console.error('Error printing shopping list', e);
        res.status(500).json({ message: "Failed to print shopping list" });
    }
};

/** Print a saved recipe: ingredients, steps, safe temperatures and a QR code. */
export const printRecipeReceiptById = async (io: any, recipeId: number): Promise<LabelPrintResult> => {
    // Mostly done already. The printer doesn't wait long for the rest.
    await Promise.race([fillEquivalents(recipeId), new Promise(r => setTimeout(r, 8000))]);
    const recipe = await prisma.recipe.findUnique({
        where: { id: recipeId },
        include: {
            steps: { orderBy: { stepNumber: 'asc' } },
            ingredients: { orderBy: { id: 'asc' } },
            safeTemps: true
        }
    });
    if (!recipe) return { success: false, message: "Recipe not found", status: 404 };

    const targetSocket = await findTargetSocket(io, 'RECEIPT_PRINTER');
    if (!targetSocket) return { success: false, message: "No online receipt printers found.", status: 503 };

    const payload = {
        type: 'RECEIPT',
        data: {
            title: recipe.name,
            date: await receiptTimestamp(),
            yield: recipe.yield,
            items: recipe.ingredients.map(ing => ({
                name: ing.notes ? `${ing.name} (${ing.notes})` : ing.name,
                quantity: [ing.amount, ing.unit?.replace(/^grams?\b/i, 'g').replace(/^tablespoons?\b/i, 'tbsp').replace(/^teaspoons?\b/i, 'tsp')].filter(v => v !== null && v !== undefined && v !== '').join(' ')
                    + (ing.equivalent ? ` (${ing.equivalent})` : '')
            })),
            steps: await getReceiptSteps(recipe),
            safeTemps: await getSafeTemps(recipe),
            qrData: `R-${recipe.id}`
        }
    };

    const result = await sendQueuedPrint(targetSocket, payload);
    return result.success
        ? { success: true, message: "Receipt sent to printer.", status: 200 }
        : { success: false, message: "Print failed: " + result.message, status: 500 };
};

/** Date and time for the top of a receipt, in the household's timezone. */
const receiptTimestamp = async () => new Date().toLocaleString("en-US", {
    timeZone: await getTimezone(),
    dateStyle: 'medium',
    timeStyle: 'short'
});

/**
 * The saved shortened steps if they still carry every detail, otherwise fresh
 * ones. Steps saved before the check existed are replaced the first time the
 * recipe is printed. If the model is unavailable the original wording prints.
 */
const getReceiptSteps = async (recipe: any): Promise<any[]> => {
    const instructions: string[] = recipe.steps.map((s: any) => s.instruction).filter((t: string) => t?.trim());
    if (instructions.length === 0) return [];

    try {
        const saved = JSON.parse(recipe.receiptSteps || '{}').steps;
        if (isComplete(instructions, saved)) return saved;
    } catch {
        console.warn(`[LabelPrinter] Recipe ${recipe.id} has unreadable receipt steps, rebuilding them.`);
    }

    const generated = await generateReceiptSteps(recipe.name, recipe.ingredients, recipe.steps);
    if (!generated) return instructions.map(verbatimStep);

    await prisma.recipe.update({ where: { id: recipe.id }, data: { receiptSteps: generated } });
    return JSON.parse(generated).steps;
};

/** Safe cooking temperatures, looked up once per recipe and then kept. */
const getSafeTemps = async (recipe: any): Promise<{ item: string, temperature: string }[]> => {
    let safeTemps: { item: string, temperature: string }[] = recipe.safeTemps;

    if (safeTemps.length === 0 && !recipe.noSafeTemps && recipe.ingredients.length > 0) {
        try {
            const found = await determineSafeCookingTemps(recipe.ingredients);
            if (!found) return [];
            safeTemps = found;
            await prisma.recipe.update({
                where: { id: recipe.id },
                data: safeTemps.length > 0
                    ? { safeTemps: { create: safeTemps.map(({ item, temperature }) => ({ item, temperature })) } }
                    // Nothing here needs a safe temperature, so don't ask again.
                    : { noSafeTemps: true }
            });
        } catch (e) {
            console.warn(`[LabelPrinter] Failed to look up safe temps for recipe ${recipe.id}:`, e);
        }
    }

    return safeTemps.map(({ item, temperature }) => ({ item, temperature }));
};

export const printReceipt = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    try {
        const result = await printRecipeReceiptById(req.app.get('io'), parseInt(req.params.id));
        res.status(result.status).json({ success: result.success, message: result.message });
    } catch (e) {
        console.error('Error printing receipt', e);
        res.status(500).json({ message: "Failed to print receipt" });
    }
}
