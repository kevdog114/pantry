import { cleanJson, executeWithFallback } from '../controllers/GeminiController';

/** One question to the language model, answered with a JSON object. */
export async function askForJson(feature: string, prompt: string): Promise<any> {
    const { result } = await executeWithFallback(feature, async model => await model.generateContent({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
    }));
    return JSON.parse(cleanJson(result.response.text()));
}
