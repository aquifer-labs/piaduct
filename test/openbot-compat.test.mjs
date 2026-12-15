// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import {
  extractLatestUserReplyText,
  hasEmptyAssistantReply,
  isOpenBotRuntime,
  isShortAcknowledgement,
  registerPiaductOpenBotCompat,
  withFallbackAssistantText,
} from "../extensions/openbot-compat.ts";

function makeFakePi() {
  const handlers = new Map();
  return {
    handlers,
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
    async emit(name, event) {
      let result;
      for (const fn of handlers.get(name) || []) {
        const res = await fn(event, {});
        if (res !== undefined) result = res;
      }
      return result;
    },
  };
}

test("extractLatestUserReplyText and isShortAcknowledgement handle OpenBot-wrapped 👍 turns", () => {
  const wrapped =
    "Continue this OpenBot conversation.\nPrior summary...\n--- user reply ---\n👍";
  assert.equal(extractLatestUserReplyText(wrapped), "👍");
  assert.equal(isShortAcknowledgement(wrapped), true);
  assert.equal(isShortAcknowledgement("This message is from member abc.\nСпасибО!"), true);
  assert.equal(isShortAcknowledgement("👌"), true);
  assert.equal(isShortAcknowledgement("Проверь почту и расскажи что нового"), false);
  assert.equal(
    isShortAcknowledgement("Continue this OpenBot conversation.\n--- user reply ---\nПочему упал билд?"),
    false,
  );
});

test("hasEmptyAssistantReply detects stop-with-empty-text only", () => {
  assert.equal(
    hasEmptyAssistantReply({
      role: "assistant",
      stopReason: "stop",
      content: [
        { type: "thinking", thinking: "" },
        { type: "text", text: "   " },
      ],
    }),
    true,
  );
  assert.equal(
    hasEmptyAssistantReply({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Ок" }],
    }),
    false,
  );
  assert.equal(
    hasEmptyAssistantReply({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "toolCall", id: "1", name: "openbot.routine_no_update", arguments: {} }],
    }),
    false,
  );
  assert.equal(
    hasEmptyAssistantReply({
      role: "assistant",
      stopReason: "error",
      content: [{ type: "text", text: "" }],
    }),
    false,
  );
});

test("registerPiaductOpenBotCompat is inactive outside OpenBot", () => {
  const pi = makeFakePi();
  const cfg = defaultProfileConfig("personal", "personal");
  assert.equal(isOpenBotRuntime(cfg, {}), false);
  registerPiaductOpenBotCompat(pi, cfg, {});
  assert.equal(pi.handlers.size, 0);
});

test("message_end fills concise fallback on empty 👍 reply and avoids extra API retry", async () => {
  const pi = makeFakePi();
  const cfg = defaultProfileConfig("openbot", "personal");
  registerPiaductOpenBotCompat(pi, cfg, { OPENBOT_AGENT_PROCESS: "1" });

  const guidelines = [];
  await pi.emit("before_agent_start", {
    messageType: "user",
    prompt: "Continue...\n--- user reply ---\n👍",
    systemPromptOptions: { promptGuidelines: guidelines },
  });
  assert.equal(guidelines.length, 1);

  const emptyMsg = {
    role: "assistant",
    stopReason: "stop",
    content: [
      { type: "thinking", thinking: "" },
      { type: "text", text: "" },
    ],
  };
  const msgRes = await pi.emit("message_end", { message: emptyMsg });
  assert.ok(msgRes?.message);
  assert.equal(hasEmptyAssistantReply(msgRes.message), false);
  assert.deepEqual(msgRes.message.content, [
    { type: "thinking", thinking: "" },
    { type: "text", text: "Принято 👍" },
  ]);

  // Once replaced, turn_end observes non-empty reply and does NOT trigger another API request.
  const turnRes = await pi.emit("turn_end", {
    outcome: "completed",
    toolResults: [],
    message: msgRes.message,
    messageEntryId: "m1",
    entries: [],
  });
  assert.equal(turnRes, undefined);
});

test("turn_end retries once on substantive empty reply without looping", async () => {
  const pi = makeFakePi();
  const cfg = defaultProfileConfig("openbot", "personal");
  registerPiaductOpenBotCompat(pi, cfg, { OPENBOT_AGENT_PROCESS: "1" });

  await pi.emit("agent_start", {});
  await pi.emit("before_agent_start", {
    messageType: "user",
    prompt: "Что по билетам и сну?",
    systemPromptOptions: { promptGuidelines: [] },
  });

  const emptyMsg = {
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: "" }],
  };
  const msgRes = await pi.emit("message_end", { message: emptyMsg });
  assert.equal(msgRes, undefined);

  const firstRetry = await pi.emit("turn_end", {
    outcome: "completed",
    toolResults: [],
    message: emptyMsg,
    messageEntryId: "entry-42",
    entries: [],
  });
  assert.equal(firstRetry?.continue, true);
  assert.equal(firstRetry.entries[0].type, "context_edit");
  assert.equal(firstRetry.entries[0].targetId, "entry-42");
  assert.equal(firstRetry.entries[1].type, "custom_message");

  // Second empty turn in the same run must not loop forever.
  const secondRetry = await pi.emit("turn_end", {
    outcome: "completed",
    toolResults: [],
    message: emptyMsg,
    messageEntryId: "entry-43",
    entries: [],
  });
  assert.equal(secondRetry, undefined);

  // Silent routine with tool calls is never overridden.
  const replaced = withFallbackAssistantText({ content: [] }, "ok");
  assert.deepEqual(replaced.content, [{ type: "text", text: "ok" }]);
});
