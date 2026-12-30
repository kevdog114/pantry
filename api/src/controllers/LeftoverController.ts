import { Request, Response } from "express";
import prisma from '../lib/prisma';
import { calendarDateFromToday, getTimezone, parseCalendarDate } from '../lib/dates';
import { getAIClient } from "../ai";

const ai = getAIClient();

async function getLeftoverModel(): Promise<string> {
  try {
    const setting = await prisma.systemSetting.findUnique({
      where: { key: 'gemini_chat_model' }
    });
    if (setting?.value) {
      const val = setting.value.trim();
      if (val !== 'auto') return val;
    }
  } catch (err) {
    console.warn("Failed to fetch leftover model setting, using default");
  }

  const provider = (process.env.AI_PROVIDER || "gemini").toLowerCase().trim();
  return provider === "openai"
    ? (process.env.AI_DEFAULT_MODEL || "google/gemma-4-26b-a4b")
    : "gemini-flash-latest";
}

export const create = async (req: Request, res: Response) => {
    try {
        const recipeId = parseInt(req.params.id);
        const recipe = await prisma.recipe.findUnique({ where: { id: recipeId } });

        if (!recipe) {
            return res.status(404).json({ error: "Recipe not found" });
        }

        const { quantity, unit, customExpirationDate, trackBy } = req.body;
        const qty = quantity ? parseFloat(quantity) : 1;

        // Expiration Logic
        let expirationDate = customExpirationDate
            ? parseCalendarDate(customExpirationDate, await getTimezone())
            : null;
        if (!expirationDate) {
            // Ask AI
            let days = 3; // Default
            try {
                const model = await getLeftoverModel();
                const prompt = `How many days are leftovers safely edible in the refrigerator for the recipe "${recipe.name}"? Return ONLY a single integer number of days (e.g. "3" or "4"). Do not include any text.`;
                const result = await ai.generateContent(model, [
                  { role: "user", parts: [{ text: prompt }] }
                ]);
                const text = result.text;
                const match = text.match(/\d+/);
                if (match) {
                    days = parseInt(match[0]);
                    if (days < 1) days = 1;
                    if (days > 7) days = 7;
                }
            } catch (e) {
                console.error("AI leftover estimate failed", e);
            }
            expirationDate = await calendarDateFromToday(days);
        }

        // Find or Create Product
        let product = await prisma.product.findFirst({
            where: {
                leftoverRecipeId: recipe.id,
                isLeftover: true
            }
        });

        if (!product) {
            product = await prisma.product.create({
                data: {
                    title: `Leftover: ${recipe.name}`,
                    isLeftover: true,
                    leftoverRecipeId: recipe.id,
                    trackCountBy: trackBy === 'weight' ? 'weight' : 'quantity'
                }
            });
        } else {
            if (trackBy && product.trackCountBy !== trackBy) {
                await prisma.product.update({
                    where: { id: product.id },
                    data: { trackCountBy: trackBy }
                });
            }
        }

        // Create Stock Item
        const stockItem = await prisma.stockItem.create({
            data: {
                productId: product.id,
                quantity: qty,
                unit: unit || null,
                expirationDate: expirationDate,
                frozen: false,
                opened: true,
                openedDate: new Date()
            }
        });

        // Check for planned leftovers and link them
        const startOfToday = await calendarDateFromToday(0);
        startOfToday.setUTCHours(0, 0, 0, 0);

        const plannedLeftovers = await prisma.mealPlan.findMany({
            where: {
                recipeId: recipe.id,
                isLeftover: true,
                date: { gte: startOfToday }
            }
        });

        if (plannedLeftovers.length > 0) {
            console.log(`Linking created leftover to ${plannedLeftovers.length} planned meals.`);
            await prisma.mealPlan.updateMany({
                where: {
                    id: { in: plannedLeftovers.map(mp => mp.id) }
                },
                data: {
                    productId: product.id
                }
            });
        }

        res.json({ product, stockItem });
    } catch (error) {
        console.error("Error creating leftover:", error);
        res.status(500).json({ error: "Failed to create leftover" });
    }
};
