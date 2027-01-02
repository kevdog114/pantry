
import prisma from '../lib/prisma';
import { getAIClient, normalizeToolDefinitions } from '../ai';
import { missingDetails, ReceiptStep, stepText, verbatimStep } from '../lib/receiptSteps';

const ai = getAIClient();

/**
 * Get the model name for recipe AI tasks.
 * Uses the chat model setting as fallback.
 */
async function getRecipeModel(): Promise<string> {
  try {
    const setting = await prisma.systemSetting.findUnique({
      where: { key: 'gemini_chat_model' }
    });
    if (setting?.value) {
      const val = setting.value.trim();
      if (val !== 'auto') return val;
    }
  } catch (err) {
    console.warn("Failed to fetch recipe model setting, using default");
  }

  // Default model based on provider
  const provider = (process.env.AI_PROVIDER || "gemini").toLowerCase().trim();
  return provider === "openai"
    ? (process.env.AI_DEFAULT_MODEL || "google/gemma-4-26b-a4b")
    : "gemini-flash-latest";
}

/**
 * Shorten a recipe's steps for the receipt printer. Returns JSON `{ steps }`
 * with one entry per recipe step, or null if the model gave nothing usable.
 *
 * Any step that comes back missing an amount, temperature, time or condition is
 * replaced by the original wording.
 */
export async function generateReceiptSteps(recipeTitle: string, ingredients: any[], steps: any[]): Promise<string | null> {
    const instructions = steps.map(s => String(s.instruction || '').trim()).filter(Boolean);
    if (instructions.length === 0) return null;

    try {
        const model = await getRecipeModel();

        const ingredientList = ingredients
            .map(i => [i.amount, i.unit, i.name, i.notes && `(${i.notes})`].filter(Boolean).join(' '))
            .join('\n');
        const stepList = instructions.map((text, i) => `${i + 1}. ${text}`).join('\n');

        const prompt = `
You shorten recipe steps so they print well on a narrow kitchen receipt.
The receipt is the only copy the cook will have, so nothing they need may be lost.

Recipe: ${recipeTitle}

Ingredients:
${ingredientList}

Steps:
${stepList}

Return exactly ${instructions.length} entries, one per numbered step, in the same order. Never merge, split or drop a step.

Always keep:
- Every amount, temperature, time, count and pan size, next to the thing it belongs to. Keep ranges and alternatives apart: "120-125F medium-rare or 135-138F medium" must not become "120-138F".
- How to tell it is done: "until deep golden brown and jammy".
- Conditions, timing and warnings: "if freezing", "optional", "for the last 2 min", "do not add the butter yet".
- Technique that changes the result: covered or uncovered, fat-side up, softened, against the grain.

Cut only filler words: articles, "you should", opinions, repetition. Write units as cup, tbsp, tsp, oz, lb, min, hr, F.

Fields:
- "step": the step number.
- "action": one or two words, the main verb (e.g. "MIX", "BAKE").
- "text": everything needed to do the step, without repeating the action.
- "note": only for a tip or a reason. Leave it out if there is none. Never put a required time or temperature only here.

Return only JSON, like this:
{
  "steps": [
    { "step": 1, "action": "PREHEAT", "text": "oven to 350F" },
    { "step": 2, "action": "WHISK", "text": "2 eggs and 1/2 cup milk until smooth", "note": "Room-temp eggs mix better" }
  ]
}
`;

        const result = await ai.generateContent(model, [
          { role: "user", parts: [{ text: prompt }] }
        ], {
          responseMimeType: "application/json",
        });

        const json = result.text.slice(result.text.indexOf('{'), result.text.lastIndexOf('}') + 1);
        let shortened: any[];
        try {
            shortened = JSON.parse(json).steps;
        } catch (e) {
            console.warn("AI returned invalid JSON for receipt steps", e);
            return null;
        }
        if (!Array.isArray(shortened)) return null;

        const checked: ReceiptStep[] = instructions.map((source, i) => {
            const candidate = shortened.find(s => Number(s?.step) === i + 1);
            const missing = candidate ? missingDetails(source, stepText(candidate)) : ['the whole step'];
            if (missing.length > 0) {
                console.log(`[ReceiptSteps] "${recipeTitle}" step ${i + 1} lost ${missing.join(', ')}; printing the original wording.`);
                return verbatimStep(source);
            }
            return {
                action: String(candidate.action || ''),
                text: String(candidate.text || ''),
                ...(candidate.note ? { note: String(candidate.note) } : {})
            };
        });
        return JSON.stringify({ steps: checked });

    } catch (error) {
        console.error("Error generating receipt steps:", error);
        return null;
    }
}

export async function determineSafeCookingTemps(ingredients: any[]): Promise<{ item: string, temperature: string }[]> {
    try {
        const model = await getRecipeModel();

        const ingredientList = ingredients.map(i => `${i.name}`).join('\n');

        const prompt = `
You are a Food Safety Expert.
Review the following list of ingredients and identify any that require a specific minimum internal cooking temperature for safety (primarily meats, poultry, fish, eggs).
Return the result as a JSON array of objects, where each object has "item" (the ingredient name) and "temperature" (the safe internal temp in Fahrenheit, e.g. "165 F").

If an ingredient does not require a specific safety temperature (e.g. vegetables, flour, spices), ignore it.
If there are no such ingredients, return an empty array.

Ingredients:
${ingredientList}

Example Output JSON:
[
  { "item": "Chicken Breast", "temperature": "165 F" },
  { "item": "Ground Beef", "temperature": "160 F" }
]
`;

        const result = await ai.generateContent(model, [
          { role: "user", parts: [{ text: prompt }] }
        ], {
          responseMimeType: "application/json",
        });

        const text = result.text;

        const jsonMatch = text.match(/```json\n([\s\S]*?)\n```/) || text.match(/```\n([\s\S]*?)\n```/);
        let jsonString = jsonMatch ? jsonMatch[1] : text;

        try {
            const data = JSON.parse(jsonString);
            if (Array.isArray(data)) {
                return data;
            }
            return [];
        } catch (e) {
            console.warn("AI returned invalid JSON for safe temps", e);
            return [];
        }

    } catch (error) {
        console.error("Error determining safe temps:", error);
        return [];
    }
}

export async function determineQuickActions(recipeTitle: string, ingredients: any[], steps: any[]): Promise<{ name: string, type: string, value: string }[]> {
    try {
        const model = await getRecipeModel();

        const ingredientList = ingredients.map(i => `${i.amount || ''} ${i.unit || ''} ${i.name}`).join('\n');
        const stepList = steps.map(s => `${s.instruction || s.description}`).join('\n');

        const prompt = `
        Analyze the following recipe and identify "Quick Actions" that would be useful for a cook in a kiosk environment.
        Quick Action Types:
        1. "timer": Explicit cooking durations. Value is always in minutes, only the number or range (e.g. "10", "10-12"). Convert hours: "2 hours" is "120", "1 1/2 hours" is "90".
        2. "weigh": Weighing ingredients. Value should be in grams (e.g. "200", "500").

        Return ONLY a JSON array of objects with 'name', 'type', and 'value'.
        Example: [{"name": "Simmer Sauce", "type": "timer", "value": "20"}, {"name": "Bake Chicken", "type": "timer", "value": "45-50"}, {"name": "Flour", "type": "weigh", "value": "500"}]
        
        Recipe Title: ${recipeTitle}
        Ingredients:
        ${ingredientList}
        Steps:
        ${stepList}
      `;

        const result = await ai.generateContent(model, [
          { role: "user", parts: [{ text: prompt }] }
        ], {
          responseMimeType: "application/json",
        });

        const text = result.text;

        const jsonMatch = text.match(/```json\n([\s\S]*?)\n```/) || text.match(/```\n([\s\S]*?)\n```/);
        let jsonString = jsonMatch ? jsonMatch[1] : text;
        // Basic cleanup of potentially malformed JSON (e.g. trailing commas)
        jsonString = jsonString.trim();

        try {
            const data = JSON.parse(jsonString);
            if (Array.isArray(data)) {
                // "12-18 hours" would become a timer of 12 minutes.
                return data.filter(a => a?.type !== 'timer' || /^\s*\d+(\.\d+)?(\s*[-–]\s*\d+(\.\d+)?)?\s*(m|min|mins|minutes?)?\s*$/i.test(String(a.value)));
            }
            return [];
        } catch (e) {
            console.warn("AI returned invalid JSON for quick actions", e);
            return [];
        }

    } catch (error) {
        console.error("Error determining quick actions:", error);
        return [];
    }
}
