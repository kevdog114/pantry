import { NextFunction, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { showRecipe } from '../services/KioskLink';
import * as Imports from '../services/RecipeImport';

class Refused extends Error {
    constructor(message: string, readonly status = 400) { super(message); }
}

const userOf = (req: Request): number => (req.user as any)?.id;

const handle = (work: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        res.json(await work(req));
    } catch (e) {
        if (e instanceof Refused) res.status(e.status).json({ message: e.message });
        else next(e);
    }
};

function wanted(req: Request): Imports.RecipeImport {
    const job = Imports.find(req.params.id, userOf(req));
    if (!job) throw new Refused('That was too long ago. Share the recipe again.', 409);
    return job;
}

/** Look for recipes in a text. The answer comes at once; the phone looks with `show` until they are found. */
export const create = handle(async req => {
    const text = String(req.body.text ?? '').trim();
    if (text.length < 40) throw new Refused('There is no recipe in that.');
    if (text.length > Imports.MAX_TEXT) throw new Refused('That is too much text. Select just the recipe and share it again.');
    const source = /^https?:\/\/\S+$/.test(req.body.url ?? '') ? String(req.body.url).slice(0, 500) : 'Shared from a phone';
    return Imports.view(Imports.start(userOf(req), text, source));
});

export const show = handle(async req => Imports.view(wanted(req)));

/** Someone looked at it and said it is right, perhaps after changing something. */
export const save = handle(async req => {
    const job = wanted(req);
    const index = Number(req.body.index);
    if (!job.recipes[index]) throw new Refused('There is nothing to save.', 409);
    const draft = Imports.asDraft(req.body.recipe);
    if (!draft.title) throw new Refused('Give the recipe a name.');
    if (!draft.ingredients.length || !draft.steps.length) throw new Refused('A recipe needs ingredients and steps.');
    return { id: await Imports.save(job, index, draft) };
});

/** What of it is at home, and what to buy. */
export const needs = handle(async req => {
    const found = await Imports.needs(Number(req.params.id) || 0);
    if (!found) throw new Refused('That recipe isn’t there any more.', 409);
    return found;
});

/** Open it on the kitchen's screen. */
export const showInKitchen = handle(async req => {
    const id = Number(req.params.id) || 0;
    if (!await prisma.recipe.findUnique({ where: { id }, select: { id: true } })) throw new Refused('That recipe isn’t there any more.', 409);
    const answer = await showRecipe(req.app.get('io'), userOf(req), id);
    if (answer.error) throw new Refused('The kitchen screen didn’t answer. Open the recipe there from its Cook screen.', 409);
    return {};
});
