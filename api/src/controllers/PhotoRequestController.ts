import { NextFunction, Request, Response } from 'express';
import { UploadedFile } from 'express-fileupload';
import prisma from '../lib/prisma';
import { numbersIn } from '../lib/receiptSteps';
import { determineQuickActions } from '../services/RecipeAIService';
import * as Photos from '../services/PhotoRequests';
import { Method, Person, PhotoKind, PhotoRequest, view } from '../services/PhotoRequests';
import { lookAtPhoto, runChatTurn } from './GeminiController';
import { spokenReply } from './VoiceAgentController';

class Refused extends Error {
    constructor(message: string, readonly status = 400) { super(message); }
}

const userOf = (req: Request): number => (req.user as any)?.id;

const handle = (work: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const answer = await work(req, res);
        if (!res.headersSent) res.json(answer);
    } catch (e) {
        if (e instanceof Refused) res.status(e.status).json({ message: e.message });
        else next(e);
    }
};

function wanted(req: Request): PhotoRequest {
    const request = Photos.find(req.params.id, userOf(req));
    if (!request) throw new Refused('That photo isn’t wanted any more. Ask for it again.', 409);
    return request;
}

const KINDS: PhotoKind[] = ['product', 'instructions', 'question'];

/** Want a photo. It goes to someone's phone with `send`, or a phone asked for it itself and already has its camera open. */
export const create = handle(async req => {
    const kind = KINDS.find(k => k === req.body.kind);
    if (!kind) throw new Refused('What is the photo of?');
    if (kind === 'question') {
        const sessionId = Number(req.body.sessionId);
        return view(Photos.create({ userId: userOf(req), kind, title: 'Your question', sessionId: sessionId > 0 ? sessionId : undefined }));
    }
    const product = await prisma.product.findUnique({ where: { id: Number(req.body.productId) || 0 }, include: { _count: { select: { files: true } } } });
    if (!product) throw new Refused('That product isn’t in the pantry any more.', 409);
    return view(Photos.create({ userId: userOf(req), kind, title: product.title, productId: product.id, hasOthers: kind === 'product' && product._count.files > 0 }));
});

export const show = handle(async req => view(wanted(req)));
export const people = handle(async req => Photos.people(userOf(req)));

export const send = handle(async req => {
    const request = wanted(req);
    if (!Photos.send(request, Number(req.body.to))) throw new Refused('The phones can’t be reached right now. Scan the code instead.', 409);
    return view(request);
});

export const close = handle(async req => {
    const request = Photos.find(req.params.id, userOf(req));
    if (request) Photos.close(request);
    return {};
});

/** Products at home that have no picture yet. */
export const missing = handle(async () => prisma.product.findMany({
    where: { files: { none: {} }, isLeftover: false, isPrep: false, stockItems: { some: { quantity: { gt: 0 } } } },
    select: { id: true, title: true }, orderBy: { title: 'asc' }
}));

/** For the HomeBase server: says whose phones it has, and waits for a request to pass on. */
export const wait = handle(async (req, res) => {
    const list = (value: unknown): any[] => Array.isArray(value) ? value : [];
    const who: Person[] = list(req.body.people).filter(p => Number.isInteger(p?.id) && typeof p?.name === 'string').map(p => ({ id: p.id, name: p.name.slice(0, 40) }));
    const failed = list(req.body.failed).map(f => ({ id: String(f?.id), problem: String(f?.problem).slice(0, 200) }));
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const found = await Photos.wait(userOf(req), who, failed, 25_000, gone.signal);
    return found.map(view);
});

/** The photo itself. What takes longer goes on after the answer; the phone and the kiosk look with `show`. */
export const photo = handle(async req => {
    const request = wanted(req);
    const upload = req.files?.file as UploadedFile | undefined;
    if (!upload) throw new Refused('No photo arrived.');
    if (request.state !== 'asked' && request.state !== 'failed') throw new Refused('There is a photo for this already.', 409);
    request.state = 'working';
    request.problem = undefined;
    const text = request.text = String(req.body.text || '').slice(0, 8000);
    try {
        await Photos.keep(request, upload.tempFilePath);
    } catch (e) {
        console.warn('[Photo] Not readable:', (e as Error).message);
        request.state = 'asked';
        throw new Refused('That photo could not be read. Take it again.');
    }
    Photos.usedLast(request.userId, Number(req.body.by));

    if (request.kind === 'product') {
        await prisma.product.update({ where: { id: request.productId }, data: { files: { connect: { id: request.fileId } } } });
        request.state = 'done';
    } else if (request.kind === 'instructions') {
        void after(request, () => readInstructions(request, text));
    } else if (request.question) {
        void after(request, () => answer(request, req.app.get('io')));
    } else {
        request.state = 'ready';
    }
    return view(request);
});

async function after(request: PhotoRequest, work: () => Promise<void>): Promise<void> {
    try {
        await work();
    } catch (e) {
        console.error(`[Photo] ${request.kind} failed:`, e);
        request.state = 'failed';
        request.problem = e instanceof Refused ? e.message : 'That didn’t work. Try another photo.';
    }
}

/** Show this picture first. */
export const makeMain = handle(async req => {
    const productId = Number(req.params.id);
    const fileId = Number(req.body.fileId);
    const { count } = await prisma.product.updateMany({ where: { id: productId, files: { some: { id: fileId } } }, data: { mainFileId: fileId } });
    if (!count) throw new Refused('That picture isn’t there any more.', 409);
    return {};
});

// INSTRUCTIONS

const clean = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function asMethods(value: unknown): Omit<Method, 'unsure'>[] {
    const methods = (Array.isArray(value) ? value : []).slice(0, 8).map(m => ({
        method: clean(m?.method, 60).replace(/^./, c => c.toUpperCase()),
        steps: (Array.isArray(m?.steps) ? m.steps : []).map((s: unknown) => clean(s, 600)).filter(Boolean).slice(0, 30),
        minutes: Number(m?.minutes) > 0 && Number(m.minutes) < 10000 ? Math.round(Number(m.minutes)) : null
    })).filter(m => m.method && m.steps.length);
    // They are saved by name, so two for the oven would leave one.
    const names = new Map<string, number>();
    for (const m of methods) {
        const n = (names.get(m.method.toLowerCase()) || 0) + 1;
        names.set(m.method.toLowerCase(), n);
        if (n > 1) m.method += ` ${n}`;
    }
    return methods;
}

/** What the phone's own reading of the small print doesn't have: a 7 that became a 1, or a made-up time. */
export function notOnPackage(steps: string[], text: string): string[] {
    const printed = numbersIn(text);
    const wrong = numbersIn(steps.join('\n')).filter(n => !printed.some(p => Math.abs(p - n) < 0.01));
    return [...new Set(wrong)].map(String);
}

async function readInstructions(request: PhotoRequest, text: string): Promise<void> {
    const data = await lookAtPhoto(Photos.photoPath(request), `This photo is of the package of "${request.title}". Copy its preparation or cooking instructions.
${text ? `
A text reader found these words on the package. It reads small print better than you can see it, so take every number, time, temperature and amount from here. The order of its lines may be wrong; the photo shows what belongs together.
"""
${text}
"""
` : ''}
Answer with one JSON object: {"methods": [{"method": "Microwave", "minutes": 4, "steps": ["Remove film.", "Microwave on HIGH 3 to 4 minutes, until 165°F."]}]}
- One entry for each way of preparing it that is printed, such as Microwave, Oven, Air fryer or Stovetop: a short name like those, not in capitals, without the wattage or "preferred". Use "Instructions" if there is only one without a name.
- steps: what is printed, in order, one action each, in English. Keep every time, temperature, amount, power level and warning. Keep alternatives, such as times for two sizes, apart. Leave out serving suggestions, nutrition and advertising.
- minutes: the longest cooking time printed for it, or null.
- Write only what is printed. Never add a step, time or temperature from what you know about such food.
- If there are no instructions in the photo, answer {"methods": []}.`);
    const methods = asMethods(data?.methods);
    if (!methods.length) throw new Refused('There are no instructions in that photo, or they are too small to read. Try again a little closer.');
    request.methods = methods.map(m => ({ ...m, unsure: text ? notOnPackage(m.steps, text) : [] }));
    request.state = 'review';
}

/** Someone looked at them and said they are right, perhaps after changing something. */
export const save = handle(async req => {
    const request = wanted(req);
    if (request.kind !== 'instructions' || request.state !== 'review') throw new Refused('There is nothing to save.', 409);
    const methods = asMethods(req.body.methods);
    if (!methods.length) throw new Refused('There are no steps.');
    const saved = await prisma.$transaction(async db => {
        const ids: number[] = [];
        for (const { method, steps, minutes } of methods) {
            const name = `${request.title} - ${method}`;
            const data = {
                cookTime: minutes, totalTime: minutes, receiptSteps: null,
                files: { connect: { id: request.fileId } },
                steps: { create: steps.map((instruction, i) => ({ stepNumber: i + 1, instruction })) }
            };
            // A newer photo of the same method takes the place of the older one.
            const old = await db.recipe.findFirst({ where: { type: 'instruction', instructionForProductId: request.productId, name } });
            const recipe = old
                ? await db.recipe.update({ where: { id: old.id }, data: { ...data, steps: { deleteMany: {}, ...data.steps }, quickActions: { deleteMany: {} } } })
                : await db.recipe.create({ data: { ...data, name, type: 'instruction', instructionForProductId: request.productId, source: 'Package photo', description: `From the package of ${request.title}` } });
            ids.push(recipe.id);
        }
        return ids;
    });
    request.state = 'done';
    void addTimers(saved);
    return view(request);
});

/** The timer buttons on the Cook screen. They can come a little later than the steps. */
async function addTimers(ids: number[]): Promise<void> {
    for (const id of ids) {
        try {
            const recipe = await prisma.recipe.findUnique({ where: { id }, include: { steps: { orderBy: { stepNumber: 'asc' } } } });
            if (!recipe) continue;
            const actions = await determineQuickActions(recipe.name, [], recipe.steps);
            if (actions.length) {
                await prisma.recipe.update({ where: { id }, data: { quickActions: { deleteMany: {}, create: actions.map(({ name, type, value }) => ({ name, type, value })) } } });
            }
        } catch (e) {
            console.warn(`[Photo] No timers for recipe ${id}:`, (e as Error).message);
        }
    }
}

// QUESTIONS

/** The assistant asked for this photo to answer something; now it can. */
async function answer(request: PhotoRequest, io: any): Promise<void> {
    const photo = request.photo!;
    const prompt = `Here is the photo you asked for. ${request.question}`;
    const context = 'The user just took this photo with their phone. Answer what they asked about it now, and do not ask for another photo unless it cannot be seen. A photo cannot show that food is safe or cooked through: say what you see, and point to a thermometer or the date for that.';
    if (request.sessionId && !await prisma.chatSession.findUnique({ where: { id: request.sessionId } })) request.sessionId = undefined;
    // The turn that asked for the photo may still be talking.
    for (let tries = 0; ; tries++) {
        let reply = '', failure = '';
        await runChatTurn({
            prompt, photo, sessionId: request.sessionId, additionalContext: context, responseMode: 'spoken', inKitchen: true, userId: request.userId, io
        }, (event, data) => {
            if (event === 'session') request.sessionId = data.sessionId;
            else if (event === 'done') reply = spokenReply(data.data);
            else if (event === 'error') failure = data.message || 'unknown error';
        });
        if (reply) {
            request.answer = reply;
            request.state = 'done';
            if (request.sessionId) Photos.remember(request.userId, request.sessionId);
            return;
        }
        if (!failure.startsWith('Still working') || tries >= 20) throw new Error(failure || 'no answer');
        await new Promise(resolve => setTimeout(resolve, 1500));
    }
}
