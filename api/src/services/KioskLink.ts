import prisma from '../lib/prisma';

/**
 * What the assistant can see and do on the kitchen kiosk: which recipe is on
 * the screen, opening another one, and the scale.
 *
 * The kiosk page reports its screen over its socket ('kiosk_screen'). Kept in
 * memory, because it is only true while that socket is connected; the page
 * reports again whenever it reconnects.
 */
interface Screen {
    kioskId: number;
    userId: number;
    socketId: string;
    recipeId: number | null;
    /** The step it shows, from 1. */
    step: number | null;
    at: number;
}

const screens = new Map<number, Screen>();
const waiting = new Map<string, (data: any) => void>();
let seq = 0;

export function setScreen(kioskId: number, userId: number, socketId: string, recipeId: unknown, step?: unknown): void {
    const id = Number(recipeId);
    screens.set(kioskId, {
        kioskId, userId, socketId,
        recipeId: Number.isInteger(id) && id > 0 ? id : null,
        step: Number.isInteger(step) ? step as number : null,
        at: Date.now(),
    });
}

/** Forget a screen when its socket goes, unless a newer socket has replaced it. */
export function dropScreen(socketId: string): void {
    for (const [id, s] of screens) if (s.socketId === socketId) screens.delete(id);
}

/** The user's kiosk; with several, the one whose screen changed last. */
function findScreen(userId?: number): Screen | undefined {
    return [...screens.values()]
        .filter(s => s.userId === userId)
        .sort((a, b) => b.at - a.at)[0];
}

const MAX_RECIPE_CHARS = 5000;

const NO_RECIPE = 'No recipe is open on the kitchen screen. If a question only makes sense for a particular recipe ("how much butter do I need?"), ask which one.';

/** Describes what is on the kiosk's screen, for the system prompt. */
export async function describeScreen(userId?: number): Promise<string> {
    const screen = findScreen(userId);
    const recipeId = screen?.recipeId;
    if (!recipeId) return NO_RECIPE;
    const recipe = await prisma.recipe.findUnique({
        where: { id: recipeId },
        include: { ingredients: true, steps: { orderBy: { stepNumber: 'asc' } }, safeTemps: true },
    });
    if (!recipe) return NO_RECIPE;

    const ingredients = recipe.ingredients.length
        ? recipe.ingredients.map(i => `- ${[i.amount, i.unit, i.name].filter(v => v !== null && v !== '').join(' ')}${i.equivalent ? ` = ${i.equivalent}` : ''}${i.notes ? ` (${i.notes})` : ''}`).join('\n')
        : recipe.ingredientText || 'none listed';
    const text = [
        `Recipe: ${recipe.name} (ID ${recipe.id})`,
        recipe.yield && `Yield: ${recipe.yield}`,
        `Ingredients:\n${ingredients}`,
        `Steps:\n${recipe.steps.map(s => `${s.stepNumber}. ${s.instruction}`).join('\n') || 'none listed'}`,
        recipe.safeTemps.length > 0 && `Safe temperatures: ${JSON.stringify(recipe.safeTemps.map(({ id, recipeId: _r, ...t }: any) => t))}`,
    ].filter(Boolean).join('\n').slice(0, MAX_RECIPE_CHARS);

    const current = recipe.steps[(screen.step || 0) - 1];
    // Quoted, as the conversation so far may be about an earlier step.
    const onStep = current ? `The user is now on step ${screen.step}: "${current.instruction}" That is what "this step" means.` : '';
    return `The kitchen screen is showing the recipe below. Unless the user names another dish, questions about ingredients, amounts, steps, times or temperatures are about it; answer from it without searching. ${onStep}\n${text}`;
}

/** Without this the model makes up for a failure with something nobody asked for, like printing. */
const JUST_SAY_SO = 'Tell the user that. Do not print it or do anything else instead.';

/** Open a recipe on the kiosk, as scanning its barcode would. */
export async function showRecipe(io: any, userId: number | undefined, recipeId: number): Promise<any> {
    const recipe = await prisma.recipe.findUnique({ where: { id: recipeId }, select: { id: true, name: true } });
    if (!recipe) return { error: `Recipe ${recipeId} not found. Use searchRecipes to get the ID.` };

    const screen = findScreen(userId);
    const socket = screen && io?.sockets?.sockets?.get(screen.socketId);
    if (!socket) return { error: `The kitchen screen is not connected, so the recipe was not opened. ${JUST_SAY_SO}` };
    try {
        const reply = await socket.timeout(5000).emitWithAck('open_recipe', { recipeId: recipe.id });
        if (!reply?.success) return { error: `${reply?.message || 'The kitchen screen could not open the recipe.'} ${JUST_SAY_SO}` };
        return { message: `"${recipe.name}" is now open on the kitchen screen.` };
    } catch {
        return { error: `The kitchen screen did not answer, so the recipe may not be open. ${JUST_SAY_SO}` };
    }
}

/** Turn the recipe on the kiosk to another step. */
export async function turnStep(io: any, userId: number | undefined, args: { step?: number, move?: string }): Promise<any> {
    const screen = findScreen(userId);
    const socket = screen && io?.sockets?.sockets?.get(screen.socketId);
    if (!socket) return { error: `The kitchen screen is not connected. ${JUST_SAY_SO}` };
    try {
        const reply = await socket.timeout(5000).emitWithAck('recipe_step', { step: args.step, move: args.move });
        if (!reply?.success) return { error: reply?.message || 'The kitchen screen could not do that.' };
        return { step: reply.step, of: reply.of, text: reply.text, note: 'The screen has turned to this step. Read it out.' };
    } catch {
        return { error: `The kitchen screen did not answer. ${JUST_SAY_SO}` };
    }
}

/** Tell the kiosk page something. False when it isn't connected. */
export function tellScreen(io: any, userId: number | undefined, event: string, data: unknown): boolean {
    const screen = findScreen(userId);
    const socket = screen && io?.sockets?.sockets?.get(screen.socketId);
    if (!socket) return false;
    socket.emit(event, data);
    return true;
}

/** Hand a kiosk's answer to whoever asked. True when it was for the assistant. */
export function settleReply(data: any): boolean {
    const resolve = waiting.get(data?.requestId);
    if (!resolve) return false;
    waiting.delete(data.requestId);
    resolve(data);
    return true;
}

function ask(io: any, kioskId: number, event: string, timeoutMs: number): Promise<any> {
    const requestId = `assistant_${Date.now()}_${++seq}`;
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            waiting.delete(requestId);
            resolve({ success: false, message: 'The scale did not answer.' });
        }, timeoutMs);
        waiting.set(requestId, data => { clearTimeout(timer); resolve(data); });
        io.to(`kiosk_device_${kioskId}`).emit(event, { kioskId, requestId });
    });
}

const NO_KIOSK = { error: 'The kitchen screen is not connected, so the scale cannot be reached.' };

/** The weight on the scale, waiting a moment for it to settle. */
export async function readScale(io: any, userId?: number): Promise<any> {
    const screen = findScreen(userId);
    if (!io || !screen) return NO_KIOSK;
    const deadline = Date.now() + 3000;
    for (;;) {
        const reply = await ask(io, screen.kioskId, 'read_scale', 3000);
        if (!reply.success) return { error: reply.message || 'No reading from the scale.' };
        const { weight, stable } = reply.data;
        if (stable !== false || Date.now() > deadline) {
            return {
                grams: Math.round(weight * 10) / 10,
                ounces: Math.round(weight * 0.0352739619 * 100) / 100,
                steady: stable !== false,
                ...(stable === false && { note: 'The weight is still moving, so this is approximate.' }),
                ...(weight < -2 && { note: 'Below zero: something was removed since it was last zeroed. Offer to zero it.' }),
            };
        }
        await new Promise(r => setTimeout(r, 300));
    }
}

export async function zeroScale(io: any, userId?: number): Promise<any> {
    const screen = findScreen(userId);
    if (!io || !screen) return NO_KIOSK;
    const reply = await ask(io, screen.kioskId, 'tare_scale', 10000);
    return reply.success ? { message: 'The scale now reads zero.' } : { error: reply.message || 'The scale could not be zeroed.' };
}
