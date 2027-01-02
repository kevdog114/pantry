/**
 * Unified tool handlers for Gemini AI.
 * This module consolidates all tool execution logic to avoid duplication
 * between streaming and non-streaming endpoints.
 */
import { fillEquivalents } from '../services/Equivalents';
import prisma from '../lib/prisma';
import { calendarDateFromToday, getTimezone, parseCalendarDate, storedDate, today } from '../lib/dates';
import { labelKind, spokenDay } from '../lib/spokenDay';
import { isAudioTool, callAudioTool } from '../ai/mcp/homeAudio';
import { readScale, showRecipe, tellScreen, turnStep, zeroScale } from '../services/KioskLink';
import * as Photos from '../services/PhotoRequests';
import { convertKitchen } from '../lib/kitchenUnits';
import { WeatherService } from '../services/WeatherService';
import { printStockLabelById, printRecipeLabelById, printRecipeReceiptById, printPlainLabel } from "../controllers/labelPrinterController";
import { sendNotificationToUser } from '../controllers/PushController';
import {
    generateReceiptSteps,
    determineSafeCookingTemps,
    determineQuickActions
} from '../services/RecipeAIService';

// Types for tool handlers
export interface ToolContext {
    userId?: number;
    io?: any; // Socket.io instance
    sessionId?: number; // Chat session ID for context retrieval tools
    /**
     * Results of write calls already made in the current chat turn, keyed by
     * tool name + args. Pass a fresh Map per turn to stop a model that keeps
     * re-issuing the same write from repeating its side effect.
     */
    turnCalls?: Map<string, any>;
}

/** The answer comes later, from PhotoRequestController, in the same chat. */
function askForPhoto(args: any, { userId, io, sessionId }: ToolContext): any {
    const question = String(args.question || '').trim().slice(0, 500);
    if (!userId || !question) return { error: 'What should the photo be for?' };
    const people = Photos.people(userId);
    const said = String(args.person || '').trim().toLowerCase();
    const named = said ? people.find(p => p.name.toLowerCase().includes(said)) : undefined;
    const person = named || (said ? undefined : Photos.lastUsed(userId) || (people.length === 1 ? people[0] : undefined));
    if (!person && people.length) return { error: `Nothing was sent yet. Ask whose phone to use: ${people.map(p => p.name).join(' or ')}.` };

    const request = Photos.create({ userId, kind: 'question', title: question, question, sessionId, spoken: true });
    const sent = !!person && Photos.send(request, person.id);
    const shown = tellScreen(io, userId, 'photo_wanted', Photos.view(request));
    if (sent) return { message: `${person!.name}'s phone was asked for the photo. Say only that, in a few words, without 'he' or 'she'. You have not seen anything yet.` };
    if (shown) return { message: 'No phone could be reached, but the kitchen screen shows a code to scan with a phone. Say that in a few words.' };
    Photos.close(request);
    return { error: 'No phone could be reached, so there will be no photo. Tell the user that.' };
}

/** Read-only tools are safe to repeat and are never deduplicated. */
const isReadOnlyTool = (name: string) => /^(get|search)/.test(name);

/** Stable JSON so `{a,b}` and `{b,a}` produce the same key. */
function stableStringify(value: any): string {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

/** Whole days from today (household timezone) to a stored calendar date. */
async function daysFromToday(date: Date): Promise<number> {
    const start = await calendarDateFromToday(0);
    return Math.round((date.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
}

/**
 * Execute a tool by name with the given arguments.
 * Returns the result to be sent back to Gemini.
 */
export async function executeToolHandler(
    name: string,
    args: any,
    context: ToolContext = {}
): Promise<any> {
    // A model that loses track of what it has done will re-issue the same
    // write over and over (one turn saved the same four cooking instructions
    // six times). Run each distinct write once per turn and answer repeats
    // with the earlier result plus an instruction to stop.
    const turnKey = context.turnCalls && !isReadOnlyTool(name)
        ? `${name}:${stableStringify(args ?? {})}`
        : undefined;
    if (turnKey && context.turnCalls!.has(turnKey)) {
        console.warn(`[ToolHandler] Skipping repeated ${name} call in this turn`);
        return {
            ...context.turnCalls!.get(turnKey),
            message: `This exact ${name} call already ran earlier in this turn, so it was not run again. Do not repeat it. If everything asked for is done, reply to the user now.`
        };
    }

    const result = await runToolHandler(name, args, context);
    if (turnKey && !result?.error) context.turnCalls!.set(turnKey, result);
    return result;
}

async function runToolHandler(
    name: string,
    args: any,
    context: ToolContext
): Promise<any> {
    console.log(`[ToolHandler] Executing tool ${name} with args:`, args);

    // Audio tools are discovered from the home-audio MCP bridge rather than
    // defined here, so they dispatch by prefix before the local switch.
    if (isAudioTool(name)) {
        return await callAudioTool(name, args);
    }

    try {
        switch (name) {
            // ========================================
            // CONTEXT TOOLS (Read-Only)
            // ========================================

            case "showRecipeOnKiosk":
                return await showRecipe(context.io, context.userId, Number(args.recipeId));

            case "turnRecipeStep":
                return await turnStep(context.io, context.userId, args);

            case "askForPhoto":
                return askForPhoto(args, context);

            case "getScaleWeight":
                return await readScale(context.io, context.userId);

            case "zeroScale":
                return await zeroScale(context.io, context.userId);

            case "convertMeasurement":
                return convertKitchen(args.amount, args.fromUnit, args.toUnit, args.ingredient);

            case "getWeatherForecast": {
                const days = args.days || 5;
                try {
                    const service = new WeatherService();
                    // DailyWeather rows sit at UTC midnight and are read back
                    // with toISOString() below, so the window has to be built in
                    // UTC as well. Passing the current instant made `days: 1` a
                    // zero-width range that matched nothing, and the model
                    // dutifully reported it had no forecast.
                    const start = new Date();
                    start.setUTCHours(0, 0, 0, 0);
                    const endDate = new Date(start);
                    endDate.setUTCDate(start.getUTCDate() + days - 1);
                    endDate.setUTCHours(23, 59, 59, 999);
                    const forecasts = await service.getForecast(start, endDate);
                    if (!forecasts || forecasts.length === 0) {
                        return { message: "No weather forecast available." };
                    }
                    return {
                        forecasts: forecasts.map(f => ({
                            date: f.date.toISOString().split('T')[0],
                            condition: f.condition,
                            highTemp: f.highTemp,
                            lowTemp: f.lowTemp,
                            precipitationChance: f.precipitationChance
                        }))
                    };
                } catch (e) {
                    console.error("Weather tool error:", e);
                    return { error: "Weather service unavailable" };
                }
            }

            case "getFamilyPreferences": {
                const members = await prisma.familyMember.findMany();
                const generalPref = await prisma.systemSetting.findUnique({
                    where: { key: 'family_general_preferences' }
                });
                return {
                    generalPreferences: generalPref?.value || null,
                    members: members.map(m => ({
                        name: m.name,
                        dateOfBirth: m.dateOfBirth ? m.dateOfBirth.toISOString().split('T')[0] : null,
                        preferences: m.preferences
                    }))
                };
            }

            case "getAvailableEquipment": {
                const equipment = await prisma.equipment.findMany();
                return {
                    equipment: equipment.map(e => ({
                        id: e.id,
                        name: e.name,
                        notes: e.notes
                    }))
                };
            }

            case "searchInventory": {
                const searchQuery = args.query?.toLowerCase() || '';
                const searchProducts = await prisma.product.findMany({
                    where: {
                        OR: [
                            { title: { contains: searchQuery } },
                            { tags: { some: { name: { contains: searchQuery } } } }
                        ]
                    },
                    include: {
                        stockItems: { include: { reservations: true } },
                        tags: { select: { name: true } }
                    }
                });
                return {
                    products: searchProducts.map(p => {
                        const totalQty = p.stockItems.reduce((sum, s) => sum + s.quantity, 0);
                        const totalReserved = p.stockItems.reduce((sum, s) =>
                            sum + s.reservations.reduce((rSum, r) => rSum + r.amount, 0), 0);
                        const earliestExp = p.stockItems
                            .filter(s => s.expirationDate)
                            .sort((a, b) => (a.expirationDate?.getTime() || 0) - (b.expirationDate?.getTime() || 0))[0]?.expirationDate;
                        return {
                            id: p.id,
                            title: p.title,
                            totalQuantity: totalQty,
                            reservedQuantity: totalReserved,
                            availableQuantity: totalQty - totalReserved,
                            trackCountBy: p.trackCountBy,
                            tags: p.tags.map(t => t.name),
                            earliestExpiration: earliestExp ? earliestExp.toISOString().split('T')[0] : null
                        };
                    })
                };
            }

            case "getAllProducts": {
                const allProducts = await prisma.product.findMany({
                    include: {
                        stockItems: { include: { reservations: true } },
                        tags: { select: { name: true } }
                    }
                });
                return {
                    products: allProducts.map(p => {
                        const totalQty = p.stockItems.reduce((sum, s) => sum + s.quantity, 0);
                        const totalReserved = p.stockItems.reduce((sum, s) =>
                            sum + s.reservations.reduce((rSum, r) => rSum + r.amount, 0), 0);
                        return {
                            id: p.id,
                            title: p.title,
                            totalQuantity: totalQty,
                            availableQuantity: totalQty - totalReserved,
                            trackCountBy: p.trackCountBy,
                            tags: p.tags.map(t => t.name)
                        };
                    })
                };
            }

            case "getStockExpiringSoon": {
                const lookAheadDays = args.days || 7;
                // Dates sit at noon UTC, so start from the beginning of today or
                // whatever expires today is left out.
                const startOfToday = await calendarDateFromToday(0);
                startOfToday.setUTCHours(0, 0, 0, 0);
                const futureDate = await calendarDateFromToday(lookAheadDays);
                const expiringStock = await prisma.stockItem.findMany({
                    where: {
                        expirationDate: {
                            gte: startOfToday,
                            lte: futureDate
                        },
                        quantity: { gt: 0 }
                    },
                    include: { product: { select: { id: true, title: true } } },
                    orderBy: { expirationDate: 'asc' }
                });
                return {
                    expiringItems: expiringStock.map(s => ({
                        productId: s.product.id,
                        productTitle: s.product.title,
                        stockId: s.id,
                        quantity: s.quantity,
                        unit: s.unit,
                        expirationDate: s.expirationDate?.toISOString().split('T')[0],
                        frozen: s.frozen,
                        opened: s.opened
                    }))
                };
            }

            // ========================================
            // STOCK MANAGEMENT TOOLS
            // ========================================

            case "getStockEntries": {
                const product = await prisma.product.findUnique({
                    where: { id: args.productId },
                    include: { stockItems: true }
                });
                if (!product) return { error: "Product not found" };
                return { stockItems: product.stockItems };
            }

            case "createStockEntry": {
                const targetProduct = await prisma.product.findUnique({ where: { id: args.productId } });
                if (!targetProduct) return { error: "Product not found." };

                const newItem = await prisma.stockItem.create({
                    data: {
                        productId: args.productId,
                        quantity: args.quantity,
                        unit: args.unit || null,
                        expirationDate: args.expirationDate
                            ? parseCalendarDate(args.expirationDate, await getTimezone())
                            : null,
                        frozen: args.frozen || false,
                        opened: args.opened || false
                    }
                });
                return { message: "Stock item created. Please confirm this action to the user.", item: newItem };
            }

            case "editStockEntry": {
                const currentItem = await prisma.stockItem.findUnique({
                    where: { id: args.stockId },
                    include: { product: true }
                });
                if (!currentItem) return { error: "Stock item not found" };

                const formattedData: any = {};
                if (args.quantity !== undefined && args.quantity !== null) formattedData.quantity = args.quantity;
                if (args.unit !== undefined && args.unit !== null) formattedData.unit = args.unit;

                // Handle explicit date set
                if (args.expirationDate) {
                    const parsed = parseCalendarDate(args.expirationDate, await getTimezone());
                    if (!parsed) return { error: "expirationDate must be YYYY-MM-DD." };
                    formattedData.expirationDate = parsed;
                }

                const isFrozen = (args.frozen !== undefined && args.frozen !== null) ? args.frozen : currentItem.frozen;

                // --- OPENED Logic ---
                if (args.opened !== undefined && args.opened !== null) {
                    formattedData.opened = args.opened;
                    if (args.opened && !currentItem.opened) {
                        if (currentItem.product.openedLifespanDays !== null) {
                            if (isFrozen) {
                                formattedData.expirationExtensionAfterThaw = currentItem.product.openedLifespanDays;
                            } else {
                                formattedData.expirationDate = await calendarDateFromToday(currentItem.product.openedLifespanDays);
                            }
                        }
                    }
                }

                // --- FROZEN Logic ---
                if (args.frozen !== undefined && args.frozen !== null) {
                    formattedData.frozen = args.frozen;

                    // Freezing
                    if (args.frozen && !currentItem.frozen) {
                        if (currentItem.product.freezerLifespanDays !== null) {
                            const currentExp = formattedData.expirationDate || currentItem.expirationDate;
                            if (currentExp) {
                                formattedData.expirationExtensionAfterThaw = await daysFromToday(currentExp);
                            }
                            formattedData.expirationDate = await calendarDateFromToday(currentItem.product.freezerLifespanDays);
                        }
                    }
                    // Thawing
                    else if (!args.frozen && currentItem.frozen) {
                        const extDays = (formattedData.expirationExtensionAfterThaw !== undefined)
                            ? formattedData.expirationExtensionAfterThaw
                            : currentItem.expirationExtensionAfterThaw;

                        if (extDays !== null && extDays !== undefined) {
                            formattedData.expirationDate = await calendarDateFromToday(extDays);
                        }
                    }
                }

                const updated = await prisma.stockItem.update({
                    where: { id: args.stockId },
                    data: formattedData
                });
                return { message: "Updated. Please confirm to the user.", item: updated };
            }

            case "deleteStockEntry": {
                await prisma.stockItem.delete({ where: { id: args.stockId } });
                return { message: "Deleted stock item " + args.stockId + ". Please confirm to the user." };
            }

            // ========================================
            // SHOPPING LIST TOOLS
            // ========================================

            case "getShoppingList": {
                const list = await prisma.shoppingList.findFirst({
                    include: {
                        items: {
                            include: { product: true },
                            orderBy: { checked: 'asc' }
                        }
                    }
                });
                if (!list) {
                    return { items: [], message: "Shopping list is empty." };
                }
                return {
                    listId: list.id,
                    name: list.name,
                    items: list.items.map(item => ({
                        id: item.id,
                        name: item.name,
                        quantity: item.quantity,
                        unit: item.unit,
                        checked: item.checked,
                        productId: item.productId,
                        productName: item.product?.title || null
                    }))
                };
            }

            case "addToShoppingList": {
                let shoppingList = await prisma.shoppingList.findFirst();
                if (!shoppingList) {
                    shoppingList = await prisma.shoppingList.create({ data: { name: "My Shopping List" } });
                }

                // Check if item already exists to update quantity instead of duplicating
                const existingItem = await prisma.shoppingListItem.findFirst({
                    where: {
                        shoppingListId: shoppingList.id,
                        name: args.item
                    }
                });

                if (existingItem) {
                    const updatedItem = await prisma.shoppingListItem.update({
                        where: { id: existingItem.id },
                        data: {
                            quantity: args.quantity || 1,
                            unit: args.unit || existingItem.unit,
                            checked: false // Bought before, needed again
                        }
                    });
                    return { message: "Updated shopping list item quantity. Please confirm this to the user.", item: updatedItem };
                }

                const newShoppingItem = await prisma.shoppingListItem.create({
                    data: {
                        shoppingListId: shoppingList.id,
                        name: args.item,
                        quantity: args.quantity || 1,
                        unit: args.unit || null
                    }
                });
                return { message: "Added to shopping list. Please confirm this to the user.", item: newShoppingItem };
            }

            case "updateShoppingListItem": {
                const itemToUpdate = await prisma.shoppingListItem.findUnique({
                    where: { id: args.itemId }
                });

                if (!itemToUpdate) {
                    return { error: `Shopping list item with ID ${args.itemId} not found.` };
                }

                const updateData: any = {};
                if (args.name !== undefined) updateData.name = args.name;
                if (args.quantity !== undefined) updateData.quantity = args.quantity;
                if (args.unit !== undefined) updateData.unit = args.unit;
                if (args.checked !== undefined) updateData.checked = args.checked;

                const updatedItem = await prisma.shoppingListItem.update({
                    where: { id: args.itemId },
                    data: updateData,
                    include: { product: true }
                });

                return {
                    message: `Updated ${updatedItem.name}. Please confirm to the user.`,
                    item: {
                        id: updatedItem.id,
                        name: updatedItem.name,
                        quantity: updatedItem.quantity,
                        unit: updatedItem.unit,
                        checked: updatedItem.checked
                    }
                };
            }

            case "removeFromShoppingList": {
                const sl = await prisma.shoppingList.findFirst();
                if (!sl) return { error: "No shopping list found" };

                const itemToDelete = await prisma.shoppingListItem.findFirst({
                    where: {
                        shoppingListId: sl.id,
                        name: { contains: args.item }
                    }
                });

                if (itemToDelete) {
                    await prisma.shoppingListItem.delete({ where: { id: itemToDelete.id } });
                    return { message: `Removed ${itemToDelete.name} from shopping list. Please confirm to the user.` };
                }
                return { error: `Item ${args.item} not found in shopping list.` };
            }

            case "removeShoppingListItemById": {
                const itemById = await prisma.shoppingListItem.findUnique({
                    where: { id: args.itemId }
                });

                if (!itemById) {
                    return { error: `Shopping list item with ID ${args.itemId} not found.` };
                }

                await prisma.shoppingListItem.delete({ where: { id: args.itemId } });
                return { message: `Removed ${itemById.name} from shopping list. Please confirm to the user.` };
            }

            // ========================================
            // RECIPE TOOLS
            // ========================================

            case "getProducts": {
                const queryProducts = await prisma.product.findMany({
                    where: { title: { contains: args.query } },
                    select: { id: true, title: true }
                });
                return queryProducts;
            }

            case "getAllRecipes": {
                const allRecipes = await prisma.recipe.findMany({
                    where: { type: { not: 'instruction' } },
                    select: { id: true, name: true, description: true, prepTime: true, cookTime: true, totalTime: true, source: true }
                });
                return { recipes: allRecipes };
            }

            case "setDuplicateOfRecipeId": {
                const duplicate = await prisma.recipe.findUnique({ where: { id: args.duplicateId } });
                if (!duplicate) return { error: `Recipe ${args.duplicateId} not found` };
                const parent = await prisma.recipe.findUnique({ where: { id: args.parentRecipeId } });
                if (!parent) return { error: `Parent recipe ${args.parentRecipeId} not found` };
                await prisma.recipe.update({
                    where: { id: args.duplicateId },
                    data: { duplicateOfRecipeId: args.parentRecipeId }
                });
                return {
                    message: `Marked "${duplicate.name}" (ID: ${args.duplicateId}) as duplicate of "${parent.name}" (ID: ${args.parentRecipeId}). The duplicate will now redirect to the parent. Please confirm this to the user.`
                };
            }

            case "getRecipes":
            case "searchRecipes": {
                // The model writes natural-language queries ("homemade bread
                // bread maker"), so matching the whole string as a single
                // substring of `name` finds nothing and burns a tool loop.
                // Match any meaningful term instead, across name and
                // description. An empty query still returns everything, which
                // is what `getRecipes` relies on.
                const NOISE = new Set([
                    'and', 'any', 'are', 'for', 'from', 'good', 'goes', 'how',
                    'make', 'recipe', 'recipes', 'some', 'that', 'the', 'this',
                    'well', 'what', 'which', 'with'
                ]);
                const terms = String(args.query || '')
                    .toLowerCase()
                    .split(/[^a-z0-9]+/)
                    .filter(t => t.length > 2 && !NOISE.has(t));

                const recipes = await prisma.recipe.findMany({
                    where: terms.length
                        ? {
                            OR: terms.flatMap(t => [
                                { name: { contains: t } },
                                { description: { contains: t } }
                            ])
                        }
                        : undefined,
                    select: { id: true, name: true, prepTime: true, cookTime: true }
                });
                return { recipes };
            }

            case "getRecipeDetails": {
                const fullRecipe = await prisma.recipe.findUnique({
                    where: { id: args.recipeId },
                    include: {
                        ingredients: true,
                        steps: { orderBy: { stepNumber: 'asc' } }
                    }
                });
                if (!fullRecipe) return { error: "Recipe not found" };
                return fullRecipe;
            }

            case "createRecipe": {
                const newRecipe = await prisma.recipe.create({
                    data: {
                        name: args.title,
                        description: args.description || '',
                        source: 'Gemini Assistant',
                        prepTime: args.prepTime,
                        cookTime: args.cookTime,
                        yield: args.yield,
                        totalTime: (args.prepTime || 0) + (args.cookTime || 0),
                        ingredientText: args.ingredients.map((i: any) => `${i.amount || ''} ${i.unit || ''} ${i.name}`).join('\n'),
                        receiptSteps: args.printSteps ? JSON.stringify({ steps: args.printSteps }) : null,
                        steps: {
                            create: (args.steps || []).map((step: string, idx: number) => ({
                                stepNumber: idx + 1,
                                instruction: step
                            }))
                        },
                        ingredients: {
                            create: (args.ingredients || []).map((ing: any) => ({
                                name: ing.name,
                                amount: ing.amount,
                                unit: ing.unit,
                                productId: ing.productId
                            }))
                        }
                    }
                });

                void fillEquivalents(newRecipe.id);
                // Trigger AI enrichment in background
                try {
                    const mappedSteps = (args.steps || []).map((s: string) => ({ instruction: s }));
                    const mappedIngs = args.ingredients || [];

                    const [receiptSteps, safeTemps, quickActions] = await Promise.all([
                        generateReceiptSteps(newRecipe.name, mappedIngs, mappedSteps),
                        determineSafeCookingTemps(mappedIngs),
                        determineQuickActions(newRecipe.name, mappedIngs, mappedSteps)
                    ]);

                    const updates: any = {};
                    if (receiptSteps) updates.receiptSteps = receiptSteps;
                    if (safeTemps?.length) {
                        updates.safeTemps = { create: safeTemps };
                    }
                    if (quickActions.length > 0) {
                        updates.quickActions = { create: quickActions };
                    }

                    if (Object.keys(updates).length > 0) {
                        await prisma.recipe.update({
                            where: { id: newRecipe.id },
                            data: updates
                        });
                    }
                } catch (err) {
                    console.error("Failed to enrich Gemini-created recipe:", err);
                }

                return {
                    message: "Recipe created successfully. ID: " + newRecipe.id + ". Please confirm creation to the user.",
                    recipeId: newRecipe.id
                };
            }

            // ========================================
            // MEAL PLAN TOOLS
            // ========================================

            case "getMealPlan": {
                const start = new Date(args.startDate);
                const end = new Date(args.endDate);
                end.setHours(23, 59, 59);

                const plans = await prisma.mealPlan.findMany({
                    where: { date: { gte: start, lte: end } },
                    include: { recipe: { select: { name: true } }, product: { select: { title: true } } }
                });
                return plans.map(p => ({
                    id: p.id,
                    date: p.date.toISOString().split('T')[0],
                    // A planned meal can be a product instead of a recipe.
                    recipeName: p.recipe?.name ?? p.product?.title,
                    recipeId: p.recipeId
                }));
            }

            case "addToMealPlan": {
                const date = parseCalendarDate(args.date, await getTimezone());
                if (!date) return { error: "date must be YYYY-MM-DD." };

                if (!args.recipeId && !args.productId) {
                    return { error: "You must provide either a recipeId or a productId." };
                }

                const newPlan = await prisma.mealPlan.create({
                    data: {
                        date,
                        recipeId: args.recipeId,
                        productId: args.productId
                    }
                });
                return { message: "Added meal plan. Please confirm this to the user.", planId: newPlan.id };
            }

            case "removeFromMealPlan": {
                await prisma.mealPlan.delete({ where: { id: args.mealPlanId } });
                return { message: "Removed meal from plan. Please confirm to the user." };
            }

            case "moveMealPlan": {
                const newDate = parseCalendarDate(args.newDate, await getTimezone());
                if (!newDate) return { error: "newDate must be YYYY-MM-DD." };
                await prisma.mealPlan.update({
                    where: { id: args.mealPlanId },
                    data: { date: newDate }
                });
                return { message: "Moved meal plan. Please confirm to the user." };
            }

            // ========================================
            // TIMER TOOLS
            // ========================================

            case "getTimers": {
                const activeTimers = await prisma.timer.findMany({
                    where: { status: "RUNNING" }
                });
                const nowTime = new Date().getTime();
                const timersWithRemaining = activeTimers.map((t: any) => {
                    const start = new Date(t.startedAt).getTime();
                    const end = start + (t.duration * 1000);
                    const remaining = Math.max(0, Math.floor((end - nowTime) / 1000));
                    return {
                        id: t.id,
                        name: t.name,
                        durationSeconds: t.duration,
                        remainingSeconds: remaining
                    };
                }).filter((t: any) => t.remainingSeconds > 0);

                return { timers: timersWithRemaining };
            }

            case "createTimer": {
                const duration = args.durationSeconds;
                if (!duration || duration <= 0) return { error: "Invalid duration" };

                const newTimer = await prisma.timer.create({
                    data: {
                        name: args.name || "Timer",
                        duration: duration,
                        startedAt: new Date(),
                        status: "RUNNING"
                    }
                });
                return { message: "Timer started. Please confirm to the user.", timer: newTimer };
            }

            case "deleteTimer": {
                await prisma.timer.delete({ where: { id: args.timerId } });
                return { message: "Timer deleted. Please confirm to the user." };
            }

            // ========================================
            // OTHER TOOLS
            // ========================================

            case "printReceipt": {
                const { io, userId } = context;
                if (!io) return { error: "Socket.io service unavailable" };

                if (args.recipeId) {
                    const result = await printRecipeReceiptById(io, args.recipeId);
                    return result.success
                        ? { message: "Printed the full recipe: ingredients, steps and QR code. Please confirm to the user. Nothing else needs printing for this recipe." }
                        : { error: result.message };
                }
                if (!args.title || !(args.text || args.items?.length)) {
                    return { error: "Nothing to print. Pass recipeId for a saved recipe, or title with text or items." };
                }

                if (!userId) {
                    console.warn("[Gemini] printReceipt called but no user ID found in context.");
                    return { error: "User context not found. Cannot identify kiosk." };
                }

                const kiosks = await prisma.kiosk.findMany({
                    where: { userId },
                    include: { devices: true }
                });

                if (!kiosks || kiosks.length === 0) return { error: "No Kiosks found for your account." };

                // Find a printer
                let selectedKioskId = null;
                let selectedPrinterId = null;

                // 1. Look for explicit RECEIPT_PRINTER
                for (const k of kiosks) {
                    const printer = k.devices.find(d => d.type === 'RECEIPT_PRINTER');
                    if (printer) {
                        selectedKioskId = k.id;
                        try {
                            const det = JSON.parse(printer.details || '{}');
                            selectedPrinterId = det.identifier;
                        } catch { }
                        break;
                    }
                }

                // 2. Fallback to any PRINTER
                if (!selectedKioskId) {
                    for (const k of kiosks) {
                        const printer = k.devices.find(d => d.type === 'PRINTER');
                        if (printer) {
                            selectedKioskId = k.id;
                            try {
                                const det = JSON.parse(printer.details || '{}');
                                if (det.identifier) selectedPrinterId = det.identifier;
                            } catch { }
                            break;
                        }
                    }
                }

                // 3. Fallback to just the Last Active Kiosk
                if (!selectedKioskId) {
                    kiosks.sort((a, b) => b.lastActive.getTime() - a.lastActive.getTime());
                    selectedKioskId = kiosks[0].id;
                }

                console.log(`[Gemini] Printing receipt to Kiosk ${selectedKioskId}, Printer ${selectedPrinterId}`);

                io.to(`kiosk_device_${selectedKioskId}`).emit('print_label', {
                    type: 'RECEIPT',
                    printerId: selectedPrinterId,
                    requestId: `gemini-${Date.now()}`,
                    data: {
                        title: args.title,
                        text: args.text || '',
                        items: args.items || [],
                        itemsHeading: '',
                        footer: args.footer || 'Pantry'
                    }
                });

                return { message: "Print command sent to Kiosk. Please confirm this action to the user." };
            }

            case "printProductLabel": {
                const { io } = context;
                if (!io) return { error: "Socket.io service unavailable" };

                let stockItem;
                if (args.stockItemId) {
                    stockItem = await prisma.stockItem.findUnique({ where: { id: args.stockItemId }, include: { product: true } });
                    if (!stockItem) return { error: `Stock entry ${args.stockItemId} not found.` };
                } else if (args.productId) {
                    // The usual ask is "print a label for the thing I just put away",
                    // so take the newest entry that still has something in it.
                    stockItem = await prisma.stockItem.findFirst({
                        where: { productId: args.productId, quantity: { gt: 0 } },
                        orderBy: { createdAt: 'desc' },
                        include: { product: true }
                    });
                    if (!stockItem) {
                        return { error: "That product has no stock entries, and labels are printed per stock entry. Add stock first (createStockEntry), then print." };
                    }
                } else {
                    return { error: "Pass productId or stockItemId." };
                }

                const copies = Math.min(Math.max(parseInt(args.copies) || 1, 1), 10);
                const result = await printStockLabelById(io, stockItem.id, { copies });
                if (!result.success) return { error: result.message };
                return {
                    message: `Printed ${copies} label${copies > 1 ? 's' : ''} for ${stockItem.product.title}. Please confirm to the user.`,
                    stockItemId: stockItem.id,
                    expirationDate: stockItem.expirationDate ? stockItem.expirationDate.toISOString().split('T')[0] : null
                };
            }

            case "printRecipeLabel": {
                const { io } = context;
                if (!io) return { error: "Socket.io service unavailable" };
                const copies = Math.min(Math.max(parseInt(args.copies) || 1, 1), 10);
                const result = await printRecipeLabelById(io, args.recipeId, { copies });
                if (!result.success) return { error: result.message };
                return { message: `Printed ${copies} recipe label${copies > 1 ? 's' : ''}. Please confirm to the user.` };
            }

            case "printPlainLabel": {
                const { io } = context;
                if (!io) return { error: "Socket.io service unavailable" };
                const words = typeof args.words === 'string' ? args.words.trim() : '';
                const kind = labelKind(args.kind);
                if (!words && !kind) return { error: "Nothing was printed. Ask the user what the label should say." };

                // Someone misheard shouldn't use up the roll.
                const copies = parseInt(args.copies ?? 1);
                if (!(copies >= 1)) return { error: "Nothing was printed. Ask the user how many labels they want." };
                if (copies > 10) return { error: `Nothing was printed: ${copies} is more than the 10 labels you can print at a time. Tell the user, and ask how many they want.` };

                let date: string | undefined;
                if (kind || args.day) {
                    const ahead = kind === 'Best by';
                    if (ahead && !args.day) return { error: "Nothing was printed. Ask the user for the best by date." };
                    const now = await today();
                    const day = spokenDay(String(args.day || 'today'), now, ahead);
                    if (!day) return { error: `Nothing was printed: "${args.day}" is not a day. Ask the user which day to put on it.` };
                    if (kind && !ahead && day > now) return { error: `Nothing was printed: ${day} is still to come, so it can't be ${kind.toLowerCase()} then. Pass the day in the user's own words, or ask them.` };
                    date = day;
                }

                const result = await printPlainLabel(io, { words, type: kind, date, copies });
                if (!result.success) return { error: `${result.message} Tell the user.` };
                const day = date && new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
                return { message: `Printed ${copies} label${copies > 1 ? 's' : ''}: ${[words && `"${words}"`, [kind, day].filter(Boolean).join(' ')].filter(Boolean).join(', ')}. Tell the user what is on it${args.day ? ', with the date' : ''}; nothing else needs printing.` };
            }

            case "createCookingInstruction": {
                const targetProd = await prisma.product.findUnique({ where: { id: args.productId } });
                if (!targetProd) return { error: "Product not found" };

                // "Try again" after a turn that already saved these would
                // otherwise add a second copy. Same product, method and steps
                // is the same instruction.
                const name = `${targetProd.title} - ${args.method}`;
                const steps: string[] = args.steps || [];
                const existing = await prisma.recipe.findMany({
                    where: { type: 'instruction', instructionForProductId: args.productId, name },
                    include: { steps: { orderBy: { stepNumber: 'asc' } } }
                });
                const duplicate = existing.find(r =>
                    r.steps.length === steps.length &&
                    r.steps.every((st, i) => st.instruction === steps[i])
                );
                if (duplicate) {
                    return {
                        message: `"${name}" is already saved with these exact steps, so nothing was added. Do not save it again.`,
                        type: "instruction",
                        instructionId: duplicate.id
                    };
                }

                const newInstruction = await prisma.recipe.create({
                    data: {
                        name,
                        description: args.description || `Cooking instructions for ${targetProd.title}`,
                        type: 'instruction',
                        instructionForProductId: args.productId,
                        source: 'Gemini',
                        prepTime: args.prepTime,
                        cookTime: args.cookTime,
                        totalTime: (args.prepTime || 0) + (args.cookTime || 0),
                        steps: {
                            create: steps.map((step: string, idx: number) => ({
                                stepNumber: idx + 1,
                                instruction: step
                            }))
                        }
                    }
                });
                return {
                    message: "Created cooking instruction. Please confirm to the user.",
                    type: "instruction",
                    instructionId: newInstruction.id
                };
            }

            case "sendPushNotification": {
                const { userId } = context;
                if (!userId) return { error: "User context not found." };
                await sendNotificationToUser(userId, args.title, args.body);
                return { message: `Notification sent. Please confirm to the user.` };
            }

            // ========================================
            // ABBREVIATION TOOLS
            // ========================================

            case "getAbbreviations": {
                const abbreviations = await prisma.wordAbbreviation.findMany({
                    orderBy: { words: 'asc' }
                });
                return {
                    abbreviations: abbreviations.map(a => ({
                        id: a.id,
                        words: a.words,
                        short: a.short
                    }))
                };
            }

            case "createAbbreviation": {
                const abbreviation = await prisma.wordAbbreviation.create({
                    data: {
                        words: args.words,
                        short: args.short
                    }
                });
                return {
                    message: `Created abbreviation: "${args.words}" -> "${args.short}". Please confirm to the user.`,
                    id: abbreviation.id
                };
            }

            case "updateAbbreviation": {
                const data: any = {};
                if (args.words !== undefined) data.words = args.words;
                if (args.short !== undefined) data.short = args.short;
                const abbreviation = await prisma.wordAbbreviation.update({
                    where: { id: args.id },
                    data
                });
                return {
                    message: `Updated abbreviation. Please confirm to the user.`,
                    id: abbreviation.id,
                    words: abbreviation.words,
                    short: abbreviation.short
                };
            }

            case "deleteAbbreviation": {
                const existing = await prisma.wordAbbreviation.findUnique({
                    where: { id: args.id }
                });
                if (!existing) return { error: `Abbreviation with ID ${args.id} not found.` };
                await prisma.wordAbbreviation.delete({
                    where: { id: args.id }
                });
                return {
                    message: `Deleted abbreviation "${existing.words}" -> "${existing.short}". Please confirm to the user.`
                };
            }

            // ========================================
            // CHAT CONTEXT TOOLS
            // ========================================

            case "getFullChatHistory": {
                const { sessionId } = context;
                if (!sessionId) return { error: "No active session. Cannot retrieve chat history." };

                const messages = await prisma.chatMessage.findMany({
                    where: { sessionId },
                    orderBy: { createdAt: 'asc' }
                });

                return {
                    sessionId,
                    messageCount: messages.length,
                    messages: messages.map(msg => ({
                        id: msg.id,
                        sender: msg.sender,
                        type: msg.type,
                        content: msg.content,
                        recipeData: msg.recipeData ? JSON.parse(msg.recipeData) : null,
                        toolCallData: msg.toolCallData ? JSON.parse(msg.toolCallData) : null,
                        createdAt: msg.createdAt.toISOString()
                    }))
                };
            }

            case "getChatRecipe": {
                const { sessionId } = context;
                if (!sessionId) return { error: "No active session. Cannot retrieve chat recipes." };

                const recipeMessages = await prisma.chatMessage.findMany({
                    where: {
                        sessionId,
                        type: 'recipe',
                        recipeData: { not: null }
                    },
                    orderBy: { createdAt: 'asc' }
                });

                if (recipeMessages.length === 0) {
                    return { error: "No recipes were provided in this conversation." };
                }

                const recipes = recipeMessages.map(msg => {
                    try {
                        return JSON.parse(msg.recipeData!);
                    } catch {
                        return null;
                    }
                }).filter(Boolean);

                // If a name filter was provided, try to match
                if (args.recipeName) {
                    const needle = args.recipeName.toLowerCase();
                    const matched = recipes.filter((r: any) =>
                        (r.title || r.name || '').toLowerCase().includes(needle)
                    );
                    if (matched.length > 0) {
                        return { recipes: matched };
                    }
                    return {
                        message: `No recipe matching "${args.recipeName}" found in this chat. Here are all recipes from this conversation:`,
                        recipes
                    };
                }

                return { recipes };
            }

            default:
                return { error: `Unknown tool: ${name}` };
        }
    } catch (e: any) {
        console.error(`[ToolHandler] Error executing ${name}:`, e);
        return { error: e.message };
    }
}
