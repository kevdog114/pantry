import * as crypto from 'crypto';
import * as path from 'path';
import * as fs from 'fs';
import sharp from 'sharp';
import prisma from '../lib/prisma';
import { storeFile, UPLOAD_DIR } from '../lib/FileStorage';

/**
 * Asking someone's phone for a photo: of a product, of the instructions on a
 * package, or of whatever the assistant is being asked about.
 *
 * The family's phones are behind the HomeBase server, which waits here (`wait`)
 * for requests to pass on and says whose phones it can reach. That way the two
 * servers need one password between them, and only one of them is called.
 *
 * Kept in memory: a request is only good for the few minutes someone is
 * standing there with the package in their hand.
 */
export type PhotoKind = 'product' | 'instructions' | 'question';

/** Instructions read off a package, before someone has said they are right. */
export interface Method {
    method: string;
    steps: string[];
    minutes: number | null;
    /** Numbers that are in the steps, but that the phone did not read on the package. */
    unsure: string[];
}

/**
 * asked: nobody has taken the photo yet. working: it is being read or answered.
 * review: the instructions need an OK. ready: a photo to ask about.
 */
export type PhotoState = 'asked' | 'working' | 'review' | 'ready' | 'done' | 'failed';

export interface PhotoRequest {
    id: string;
    userId: number;
    kind: PhotoKind;
    state: PhotoState;
    title: string;
    productId?: number;
    /** What the assistant should answer about the photo, and in which chat. */
    question?: string;
    sessionId?: number;
    /** The assistant asked for it by voice, so the kiosk reads the answer out. */
    spoken?: boolean;
    to?: Person;
    /** Why the phone could not be told, or why it did not work. */
    problem?: string;
    fileId?: number;
    /** Another picture is the main one. */
    hasOthers?: boolean;
    /** The photo of a question, in the upload folder. */
    photo?: string;
    /** What the phone read in it. */
    text?: string;
    /** The photo went with a question. */
    used?: boolean;
    methods?: Method[];
    answer?: string;
    at: number;
}

export interface Person { id: number; name: string; }

const LIFETIME_MS = 30 * 60_000;
/** The HomeBase server asks again at least this often. */
const AWAY_MS = 60_000;
/** How long a photo that was asked about by voice is what "it" means. */
const RECENT_MS = 5 * 60_000;

const requests = new Map<string, PhotoRequest>();
const phones = new Map<number, { people: Person[], at: number, queue: string[], wake?: () => void }>();
const lastPerson = new Map<number, number>();
/** What was read in the photos of a chat: by photo until a chat is known, then by chat. */
const photoText = new Map<string | number, { text: string, at: number }>();
const recentSession = new Map<number, { sessionId: number, at: number }>();

function tidy(): void {
    for (const [key, t] of photoText) if (Date.now() - t.at > LIFETIME_MS) photoText.delete(key);
    for (const [id, r] of requests) if (Date.now() - r.at > LIFETIME_MS) requests.delete(id);
}

export function create(given: Pick<PhotoRequest, 'userId' | 'kind' | 'title'> & Partial<PhotoRequest>): PhotoRequest {
    tidy();
    const request: PhotoRequest = { ...given, id: crypto.randomBytes(12).toString('hex'), state: 'asked', at: Date.now() };
    requests.set(request.id, request);
    return request;
}

export function find(id: unknown, userId?: number): PhotoRequest | undefined {
    tidy();
    const request = typeof id === 'string' ? requests.get(id) : undefined;
    return request && request.userId === userId ? request : undefined;
}

export const close = (request: PhotoRequest) => requests.delete(request.id);

/** What the kiosk and the phone get to see. */
export const view = (r: PhotoRequest) => ({
    id: r.id, kind: r.kind, state: r.state, title: r.title, productId: r.productId, question: r.question, to: r.to, spoken: r.spoken,
    problem: r.problem, fileId: r.fileId, photo: r.photo, hasOthers: r.hasOthers, methods: r.methods, answer: r.answer, sessionId: r.sessionId
});

// THE PHONES

/** Whose phones can be asked right now, the last one used first. */
export function people(userId?: number): Person[] {
    const there = phones.get(userId ?? -1);
    if (!there || Date.now() - there.at > AWAY_MS) return [];
    const last = lastPerson.get(userId ?? -1);
    return [...there.people].sort((a, b) => Number(b.id === last) - Number(a.id === last));
}

export const usedLast = (userId: number, person: unknown) => { if (Number.isInteger(person)) lastPerson.set(userId, person as number); };
export const lastUsed = (userId?: number) => people(userId).find(p => p.id === lastPerson.get(userId ?? -1));

/** Tell someone's phone. False when it can't be reached. */
export function send(request: PhotoRequest, personId: unknown): boolean {
    const person = people(request.userId).find(p => p.id === personId);
    const there = phones.get(request.userId);
    if (!person || !there) return false;
    request.to = person;
    request.problem = undefined;
    usedLast(request.userId, person.id);
    if (!there.queue.includes(request.id)) there.queue.push(request.id);
    there.wake?.();
    return true;
}

/** The HomeBase server waiting for something to pass on. */
export async function wait(userId: number, who: Person[], failed: { id: string, problem: string }[], ms: number, gone: AbortSignal): Promise<PhotoRequest[]> {
    for (const { id, problem } of failed) {
        const request = find(id, userId);
        if (request && request.state === 'asked') request.problem = problem;
    }
    const there = phones.get(userId) || { people: who, at: 0, queue: [] as string[], wake: undefined as (() => void) | undefined };
    phones.set(userId, there);
    there.wake?.(); // A wait before this one that never heard it was over
    there.people = who;
    there.at = Date.now();
    if (!there.queue.length) {
        await new Promise<void>(resolve => {
            const done = () => { clearTimeout(timer); if (there.wake === done) there.wake = undefined; resolve(); };
            const timer = setTimeout(done, ms);
            there.wake = done;
            gone.addEventListener('abort', done);
        });
        there.at = Date.now();
    }
    if (gone.aborted) return []; // Leave it for the next one
    return there.queue.splice(0).map(id => find(id, userId)).filter((r): r is PhotoRequest => r?.state === 'asked');
}

// THE PHOTO

/** Upright, a sensible size, and really a picture. */
async function prepared(tempPath: string): Promise<string> {
    const out = tempPath + '.jpg';
    await sharp(tempPath).rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 86 }).toFile(out);
    fs.unlinkSync(tempPath);
    return out;
}

/** Keep the photo as a file of the product, or for the chat when it is about a question. */
export async function keep(request: PhotoRequest, tempPath: string): Promise<void> {
    const jpeg = await prepared(tempPath);
    if (request.kind === 'question') {
        request.photo = `chat_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.jpg`;
        storeFile(jpeg, request.photo);
        if (request.text) photoText.set(request.photo, { text: request.text, at: Date.now() });
        return;
    }
    if (request.fileId) { // One that could not be used
        await prisma.file.deleteMany({ where: { id: request.fileId } });
        fs.rmSync(path.join(UPLOAD_DIR, String(request.fileId)), { force: true });
    }
    const file = await prisma.file.create({ data: { path: `${request.kind}-photo.jpg`, mimeType: 'image/jpeg' } });
    storeFile(jpeg, file.id.toString());
    request.fileId = file.id;
}

export const photoPath = (request: PhotoRequest) => path.join(UPLOAD_DIR, request.photo || String(request.fileId));

// TALKING ABOUT A PHOTO

/** The photo for the next question: the one named, or the one that was just taken in the kitchen for it. */
export function takePhoto(userId: number | undefined, id?: unknown): string | undefined {
    const request = id ? find(id, userId)
        : [...requests.values()].filter(r => r.userId === userId && r.state === 'ready' && !r.used && Date.now() - r.at < RECENT_MS).pop();
    if (!request?.photo || request.kind !== 'question') return undefined;
    request.used = true;
    return request.photo;
}

/**
 * The model gets a smaller picture, in which 35 minutes can look like 30. What
 * the phone read at full size goes with every question about the photo.
 */
export function textInPhotos(sessionId: number, photo?: string): string {
    tidy();
    if (photo) {
        const read = photoText.get(photo);
        if (read) photoText.set(sessionId, read); else photoText.delete(sessionId);
    }
    const text = photoText.get(sessionId)?.text;
    return text ? `A text reader found these words in the user's photo. Take numbers, times and temperatures from here; the order of its lines may be wrong: """${text}"""` : '';
}

/** A voice speaker starts a new conversation after a pause; "what about the other one?" is still about the photo. */
export const remember = (userId: number, sessionId: number) => recentSession.set(userId, { sessionId, at: Date.now() });
export function photoSession(userId?: number): number | undefined {
    const recent = recentSession.get(userId ?? -1);
    return recent && Date.now() - recent.at < RECENT_MS ? recent.sessionId : undefined;
}
