import prisma from './prisma';

/**
 * Calendar dates, kept apart from moments in time.
 *
 * "Expires Jan 3" and "prepared today" are dates, not instants, but both used
 * to be read off a UTC clock. From 6 or 7 PM Chicago time the UTC date is
 * already tomorrow, so evening labels came out a day late.
 *
 * Two rules:
 *  - "Today" is always today in the household's configured timezone.
 *  - A calendar date is stored as noon UTC on that date, which reads back as
 *    the same day in every US timezone.
 */

const NOON_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

let cachedTimezone: string | null = null;
let timezoneCacheTime = 0;

function isValidTimezone(tz: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

/** The timezone from Settings, then the TZ variable, then UTC. Cached for 60 s. */
export async function getTimezone(): Promise<string> {
    if (cachedTimezone && Date.now() - timezoneCacheTime < 60000) return cachedTimezone;

    const fallback = process.env.TZ && isValidTimezone(process.env.TZ) ? process.env.TZ : 'UTC';
    try {
        const setting = await prisma.systemSetting.findUnique({ where: { key: 'system_timezone' } });
        cachedTimezone = setting?.value && isValidTimezone(setting.value) ? setting.value : fallback;
        timezoneCacheTime = Date.now();
        return cachedTimezone;
    } catch (e) {
        console.warn('[Dates] Failed to read the timezone setting, using', fallback, e);
        return fallback;
    }
}

/** YYYY-MM-DD for a moment in time, as seen in `tz`. */
export function dateInZone(moment: Date, tz: string): string {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(moment);
    const get = (type: string) => parts.find(p => p.type === type)!.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Today's date (YYYY-MM-DD) in the household's timezone. */
export async function today(): Promise<string> {
    return dateInZone(new Date(), await getTimezone());
}

/** YYYY-MM-DD for a stored calendar date such as StockItem.expirationDate. */
export function storedDate(value: Date): string {
    return value.toISOString().split('T')[0];
}

/**
 * Turn whatever a client sent for a calendar date into noon UTC on that date.
 *
 * Accepts YYYY-MM-DD, or a full timestamp. Exactly midnight or noon UTC is a
 * bare date that something already converted, so its UTC date is the intended
 * one; any other time is local midnight (or "now") on the sender's device, so
 * it is read in the household's timezone. Returns null for anything unparseable.
 */
export function parseCalendarDate(input: string | Date, tz: string): Date | null {
    if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
        const d = new Date(`${input.trim()}T12:00:00.000Z`);
        return isNaN(d.getTime()) ? null : d;
    }
    const moment = input instanceof Date ? input : new Date(input);
    if (isNaN(moment.getTime())) return null;

    const timeOfDay = ((moment.getTime() % DAY_MS) + DAY_MS) % DAY_MS;
    const date = timeOfDay === 0 || timeOfDay === NOON_MS ? storedDate(moment) : dateInZone(moment, tz);
    return new Date(`${date}T12:00:00.000Z`);
}

/** Noon UTC on the calendar date `days` after today in the household's timezone. */
export async function calendarDateFromToday(days: number): Promise<Date> {
    const d = new Date(`${await today()}T12:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d;
}

/** "Wednesday, December 30, 2026" in the household's timezone, for AI prompts. */
export async function describeToday(): Promise<string> {
    return new Intl.DateTimeFormat('en-US', {
        timeZone: await getTimezone(), weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
    }).format(new Date());
}

/**
 * Bring expiration dates saved before the noon-UTC rule into line with it.
 *
 * They were stored as whatever moment the client sent: local midnight, UTC
 * midnight (which reads as the day before in Chicago) or the time of day the
 * item was added. Dates already at noon are left alone, so this is safe to run
 * at every start and does nothing after the first.
 */
export async function normalizeStoredDates(): Promise<void> {
    const items = await prisma.stockItem.findMany({
        where: { expirationDate: { not: null } },
        select: { id: true, expirationDate: true }
    });
    const stale = items.filter(i => i.expirationDate!.getTime() % DAY_MS !== NOON_MS);
    if (stale.length === 0) return;

    const tz = await getTimezone();
    await prisma.$transaction(stale.map(i => prisma.stockItem.update({
        where: { id: i.id },
        data: { expirationDate: parseCalendarDate(i.expirationDate!, tz) }
    })));
    console.log(`[Dates] Moved ${stale.length} expiration dates to noon UTC (read in ${tz}).`);
}
