import { Request, Response } from "express";
import * as crypto from "crypto";
import { runChatTurn } from "./GeminiController";
import { forSpeech } from "./TtsController";
import { photoSession, takePhoto } from "../services/PhotoRequests";

/**
 * The kiosk's voice assistant, for voice satellites that go through Home
 * Assistant.
 *
 * Home Assistant does the wake word, speech-to-text and text-to-speech, and
 * talks to a conversation agent over the OpenAI chat API. Asking for this model
 * on /v1/chat/completions runs the same turn as the kiosk's Ask button.
 *
 * See docs/voice-stack.md, "Voice satellites".
 */
export const VOICE_MODEL_ID = "pantry-voice";

/** Same backstop as /tts/speak: nobody wants a minute of speech. */
const MAX_CHARS = 1000;

/**
 * Home Assistant names the conversation in `user` and drops it after a few idle
 * minutes. Remembering which chat that was lets "want the others?" - "yes" work.
 * Kept in memory: losing it on a restart only costs one follow-up.
 */
const CONVERSATION_TTL_MS = 30 * 60 * 1000;
const conversations = new Map<string, { sessionId: number; lastUsed: number }>();

function findSession(key: string | undefined): number | undefined {
    const now = Date.now();
    for (const [k, v] of conversations) {
        if (now - v.lastUsed > CONVERSATION_TTL_MS) conversations.delete(k);
    }
    return key ? conversations.get(key)?.sessionId : undefined;
}

function messageText(message: any): string {
    const content = message?.content;
    if (typeof content === "string") return content.trim();
    if (!Array.isArray(content)) return "";
    return content.map((p: any) => p?.text ?? "").join(" ").trim();
}

/** The words to say, out of the assistant's response envelope. */
export function spokenReply(data: any): string {
    const items = Array.isArray(data?.items) ? data.items : [];
    const text = items
        .filter((i: any) => i?.type === "chat")
        .map((i: any) => i.content ?? "")
        .filter(Boolean)
        .join("\n\n");
    return forSpeech(text).slice(0, MAX_CHARS);
}

export const voiceCompletion = async (req: Request, res: Response) => {
    // OpenAI clients retry failed requests by themselves, and a turn may already
    // have printed something or started music. Failures below are therefore
    // answered in words with a 200; this header covers anything that slips past.
    res.setHeader("x-should-retry", "false");

    const { messages, user, stream } = req.body ?? {};
    if (stream) {
        return res.status(400).json({ error: { message: `${VOICE_MODEL_ID} does not support streaming` } });
    }

    const list: any[] = Array.isArray(messages) ? messages : [];
    // Pantry keeps its own history, so only the newest message matters.
    const last = list[list.length - 1];
    const prompt = last?.role === "user" ? messageText(last) : "";
    if (!prompt) {
        return res.status(400).json({ error: { message: "The last message must be from the user" } });
    }

    const conversation = typeof user === "string" && user ? `${(req.user as any)?.id}:${user}` : undefined;
    // Home Assistant's prompt says which room the speaker is in.
    const setting = messageText(list.find(m => m?.role === "system"));

    const userId = (req.user as any)?.id;
    let sessionId = findSession(conversation) ?? photoSession(userId);
    const photo = takePhoto(userId); // Taken just now at the kiosk, to ask about
    let reply = "";
    let failure = "";

    await runChatTurn({
        prompt,
        photo,
        sessionId,
        responseMode: "spoken",
        inKitchen: true,
        additionalContext: `The user is talking to a speaker that has no screen, so 'chat' text is all they get. ${setting}`.trim(),
        userId,
        io: req.app.get("io"),
    }, (event, data) => {
        if (event === "session") {
            sessionId = data.sessionId;
            if (conversation && sessionId) conversations.set(conversation, { sessionId, lastUsed: Date.now() });
        } else if (event === "done") {
            reply = spokenReply(data.data);
        } else if (event === "error") {
            failure = data.message || "unknown error";
        }
    });

    if (failure) {
        console.error(`[Voice] Turn failed in session ${sessionId}: ${failure}`);
        reply = failure.startsWith("Still working")
            ? "I'm still working on your last request."
            : "Sorry, something went wrong with that.";
    } else if (!reply) {
        reply = "That finished without an answer. Try asking again.";
    }

    res.json({
        id: `chatcmpl-${crypto.randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: VOICE_MODEL_ID,
        choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
};
