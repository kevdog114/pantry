import { NextFunction, Request, Response } from "express";
import prisma from '../lib/prisma';
import { calendarDateFromToday, getTimezone, parseCalendarDate } from '../lib/dates';

/**
 * Food to use within a week, for the kiosk's home screen. Frozen food keeps,
 * and dates already past are mostly things nobody removed, so neither counts.
 */
export const getUseSoon = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    try {
        const today = await calendarDateFromToday(0);
        const items = await prisma.stockItem.findMany({
            where: {
                frozen: false,
                quantity: { gt: 0 },
                expirationDate: { gte: today, lte: await calendarDateFromToday(7) }
            },
            include: { product: { select: { title: true } } },
            orderBy: { expirationDate: 'asc' }
        });
        const soonest = new Map<number, { name: string, days: number }>();
        for (const item of items) {
            if (soonest.has(item.productId)) continue;
            const days = Math.round((item.expirationDate!.getTime() - today.getTime()) / 86400000);
            soonest.set(item.productId, { name: item.product.title, days });
        }
        res.json([...soonest.values()]);
    } catch (error) {
        next(error);
    }
}

export const deleteById = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    const id = parseInt(req.params.id);
    // Determine if we need to cleanup product
    const item = await prisma.stockItem.findUnique({
        where: { id },
        include: { product: true }
    });

    if (item) {
        await prisma.stockItem.delete({
            where: { id }
        });

        // Cleanup leftover product if empty
        if (item.product.isLeftover) {
            const count = await prisma.stockItem.count({
                where: { productId: item.productId }
            });
            if (count === 0) {
                await prisma.product.delete({
                    where: { id: item.productId }
                });
            }
        }
    }
    res.send({});
}

export const getById = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    const stockItem = await prisma.stockItem.findUnique({
        where: {
            id: parseInt(req.params.id)
        }
    });
    res.send(stockItem);
}

export const update = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    const id = parseInt(req.params.id);

    // Check if we are updating quantity to 0
    if (req.body.quantity !== undefined && req.body.quantity <= 0) {
        const item = await prisma.stockItem.findUnique({
            where: { id },
            include: { product: true }
        });

        if (item) {
            await prisma.stockItem.delete({
                where: { id }
            });

            // Cleanup leftover product if empty
            if (item.product.isLeftover) {
                const count = await prisma.stockItem.count({
                    where: { productId: item.productId }
                });
                if (count === 0) {
                    await prisma.product.delete({
                        where: { id: item.productId }
                    });
                }
            }
        }
        res.send({});
        return;
    }

    // Check for frozen toggle to set date
    let frozenDateOperation = {};
    if (req.body.frozen !== undefined) {
        if (req.body.frozen) {
            // Check if already frozen to avoid overwriting date?
            // Expensive to fetch just for this? Let's fetch.
            const current = await prisma.stockItem.findUnique({ where: { id }, select: { frozen: true, frozenDate: true } });
            if (current && !current.frozen) {
                // Was not frozen, now is -> set date
                frozenDateOperation = { frozenDate: new Date() };
            }
        } else {
            // Unfreezing -> clear date
            frozenDateOperation = { frozenDate: null };
        }
    }

    const stockItem = await prisma.stockItem.update({
        where: {
            id
        },
        data: {
            // null clears the date ("no expiration"); a missing field leaves it alone.
            expirationDate: req.body.expirationDate
                ? parseCalendarDate(req.body.expirationDate, await getTimezone()) ?? undefined
                : req.body.expirationDate === null ? null : undefined,
            quantity: req.body.quantity,
            canPartialUse: req.body.canPartialUse,
            frozen: req.body.frozen,
            opened: req.body.opened,
            openedDate: req.body.openedDate ? new Date(req.body.openedDate) : undefined,
            ...frozenDateOperation,
            unit: req.body.unit,
            locationId: req.body.locationId
        }
    });
    res.send(stockItem);
}

export const create = async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    try {
        const productId = req.body.productId;
        const expirationDate = req.body.expirationDate ? parseCalendarDate(req.body.expirationDate, await getTimezone()) : null;
        const frozen = !!req.body.frozen;
        const opened = !!req.body.opened;
        const unit = req.body.unit || null;
        const locationId = req.body.locationId || null;
        const quantityToAdd = req.body.quantity || 1;

        // Counted items with identical properties collapse into one entry
        // (three cans, same date -> quantity 3). Weighed items never do: each
        // package is its own entry with its own weight and its own label QR,
        // and merging summed the weights and handed package two package one's
        // label.
        const product = await prisma.product.findUnique({
            where: { id: productId },
            select: { trackCountBy: true }
        });
        const existingItem = product?.trackCountBy === 'weight' ? null : await prisma.stockItem.findFirst({
            where: {
                productId,
                expirationDate,
                frozen,
                opened,
                unit,
                locationId
            }
        });

        if (existingItem) {
            const updatedItem = await prisma.stockItem.update({
                where: { id: existingItem.id },
                data: {
                    quantity: existingItem.quantity + quantityToAdd
                }
            });
            res.send(updatedItem);
            return;
        }

        const stockItem = await prisma.stockItem.create({
            data: {
                productId,
                expirationDate: expirationDate || undefined,
                quantity: req.body.quantity,
                canPartialUse: req.body.canPartialUse !== undefined ? req.body.canPartialUse : true,
                frozen: req.body.frozen,
                opened: req.body.opened,
                unit: req.body.unit,
                locationId: req.body.locationId
            }
        });
        res.send(stockItem);
    } catch (error) {
        console.error("Error creating/updating stock item:", error);
        res.status(500).json({ message: "Failed to create or update stock item" });
    }
}