// SPDX-License-Identifier: Apache-2.0

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PiaductProfileConfig } from "../lib/profile-config.ts";

const OPENBOT_GUIDELINE =
  "In OpenBot chats, never finish a turn with an empty assistant text (even for emoji reactions like 👍 or brief acknowledgements). Always return a concise non-empty acknowledgement unless you called an explicit silent-completion tool.";

const ACK_WORDS = new Set([
  "ok",
  "okay",
  "k",
  "kk",
  "thx",
  "thanks",
  "thank you",
  "ty",
  "got it",
  "noted",
  "yep",
  "yes",
  "yea",
  "yeah",
  "ок",
  "окей",
  "оки",
  "спс",
  "спасибо",
  "понял",
  "поняла",
  "понятно",
  "принято",
  "ясно",
  "ага",
  "угу",
  "да",
  "супер",
  "отлично",
  "класс",
  "круто",
  "+",
  "++",
]);

/** Extract the latest human reply segment from an OpenBot-wrapped prompt. */
export function extractLatestUserReplyText(prompt: string | undefined): string {
  if (!prompt) return "";
  let text = prompt.trim();
  const replyMarker = "\n--- user reply ---\n";
  const markerIdx = text.lastIndexOf(replyMarker);
  if (markerIdx !== -1) {
    text = text.slice(markerIdx + replyMarker.length).trim();
  }
  text = text.replace(/^This message is from member [^\n]+\.\s*\n+/i, "").trim();
  return text;
}

/** True for brief emoji reactions and trivial acknowledgements that still need non-empty output in OpenBot. */
export function isShortAcknowledgement(rawPrompt: string | undefined): boolean {
  const reply = extractLatestUserReplyText(rawPrompt);
  if (!reply || reply.length > 24) return false;
  const normalized = reply
    .toLowerCase()
    .replace(/[!.,…]+$/g, "")
    .trim();
  if (ACK_WORDS.has(normalized)) return true;
  // Pure emoji / reaction symbols (e.g. 👍, 👌, ❤️, 🙏, 🔥, ✅) without alphanumeric words.
  if (!/[\p{L}\p{N}]/u.test(reply) && /\p{Extended_Pictographic}|[\u2600-\u27BF]/u.test(reply)) {
    return true;
  }
  return false;
}

/** True when an assistant message stopped cleanly without tool calls and produced empty final text. */
export function hasEmptyAssistantReply(message: any): boolean {
  if (!message || message.role !== "assistant") return false;
  if (message.stopReason !== "stop") return false;
  if (typeof message.content === "string") {
    return message.content.trim().length === 0;
  }
  if (!Array.isArray(message.content)) return true;
  let hasToolCall = false;
  let hasText = false;
  for (const part of message.content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "toolCall") {
      hasToolCall = true;
    } else if (part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) {
      hasText = true;
    }
  }
  return !hasToolCall && !hasText;
}

/** Clone assistant message replacing empty text blocks with a concise fallback string. */
export function withFallbackAssistantText<T extends { content: unknown }>(
  message: T,
  fallbackText: string,
): T {
  if (!Array.isArray(message.content)) {
    return { ...message, content: [{ type: "text", text: fallbackText }] };
  }
  let replaced = false;
  const nextContent = message.content.map((part: any) => {
    if (!replaced && part && typeof part === "object" && part.type === "text") {
      replaced = true;
      return { ...part, text: fallbackText };
    }
    return part;
  });
  if (!replaced) {
    nextContent.push({ type: "text", text: fallbackText });
  }
  return { ...message, content: nextContent };
}

export function isOpenBotRuntime(
  config: PiaductProfileConfig,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.OPENBOT_AGENT_PROCESS === "1" || config.profileName.startsWith("openbot");
}

export function registerPiaductOpenBotCompat(
  pi: ExtensionAPI,
  config: PiaductProfileConfig,
  env: Record<string, string | undefined> = process.env,
): void {
  if (!isOpenBotRuntime(config, env)) return;

  let lastUserPrompt = "";
  let retriedEmptyTurn = false;

  const resetRunState = () => {
    retriedEmptyTurn = false;
  };

  pi.on("session_start", async () => {
    lastUserPrompt = "";
    resetRunState();
  });

  pi.on("agent_start", async () => {
    resetRunState();
  });

  pi.on("before_agent_start", async (event: any) => {
    if (event?.messageType === "user" && typeof event.prompt === "string") {
      lastUserPrompt = event.prompt;
    }
    const guidelines = event?.systemPromptOptions?.promptGuidelines;
    if (Array.isArray(guidelines) && !guidelines.includes(OPENBOT_GUIDELINE)) {
      guidelines.push(OPENBOT_GUIDELINE);
    }
  });

  pi.on("message_end", async (event: any) => {
    if (!hasEmptyAssistantReply(event?.message)) return;
    if (!isShortAcknowledgement(lastUserPrompt)) return;
    return {
      message: withFallbackAssistantText(event.message, "Принято 👍"),
    };
  });

  pi.on("turn_end", async (event: any) => {
    if (retriedEmptyTurn) return;
    if (event?.outcome !== "completed") return;
    if (Array.isArray(event?.toolResults) && event.toolResults.length > 0) return;
    if (!hasEmptyAssistantReply(event?.message)) return;

    retriedEmptyTurn = true;
    const prevEntries = Array.isArray(event.entries) ? event.entries : [];
    const nextEntries: any[] = [...prevEntries];
    if (event.messageEntryId) {
      nextEntries.push({
        type: "context_edit",
        targetId: event.messageEntryId,
        replacement: null,
      });
    }
    nextEntries.push({
      type: "custom_message",
      customType: "piaduct-empty-reply-retry",
      content:
        "Your previous turn produced empty final text, which OpenBot marks as a failed turn. Please provide a concise non-empty reply now.",
      display: false,
    });
    return {
      entries: nextEntries,
      continue: true,
    };
  });
}
