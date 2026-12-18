// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  annotateRetryableStreamError,
  classifyAssistantError,
  isProviderStreamFailure,
  isTransientTransportError,
} from "../lib/retry-policy.ts";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import { registerPiaductRouter, selectRoute } from "../extensions/router.ts";

function makeRegistry(models, authedProviders) {
  const map = new Map(models.map((m) => [`${m.provider}/${m.id}`, m]));
  return {
    find(provider, id) {
      return map.get(`${provider}/${id}`);
    },
    hasConfiguredAuth(model) {
      return authedProviders.has(model.provider);
    },
    getAvailable() {
      return models.filter((m) => authedProviders.has(m.provider));
    },
  };
}

test("classifyAssistantError & annotateRetryableStreamError cover all missed provider stream errors safely", () => {
  const streamFailures = [
    "Interaction ended with status failed",
    "Interaction ended with status incomplete",
    "Google stream ended before interaction.completed",
    "Google stream error",
    "OpenAI Responses stream completed with an unfinished tool call: bash (call_1)",
  ];
  for (const msg of streamFailures) {
    assert.equal(classifyAssistantError(msg), "provider_stream_failure", msg);
    assert.equal(isProviderStreamFailure(msg), true, msg);
    const res = annotateRetryableStreamError({
      role: "assistant",
      stopReason: "error",
      errorMessage: msg,
    });
    assert.equal(res?.kind, "provider_stream_failure", msg);
    assert.match(
      res.message.errorMessage,
      /provider stopped with:\s*error|stream ended before a terminal response event/i,
    );
    assert.equal(annotateRetryableStreamError(res.message), undefined, "annotation must be idempotent");
  }

  const wsClosed = "WebSocket stream closed before response.completed";
  assert.equal(classifyAssistantError(wsClosed), "transient_transport");
  assert.equal(isTransientTransportError(wsClosed), true);
  assert.equal(isProviderStreamFailure(wsClosed), false);
  const wsAnn = annotateRetryableStreamError({
    role: "assistant",
    stopReason: "error",
    errorMessage: wsClosed,
  });
  assert.equal(wsAnn?.kind, "transient_transport");
  assert.match(wsAnn.message.errorMessage, /stream ended before a terminal response event/i);

  const nonRetryable = [
    "Monthly Google AI Ultra allowance reached",
    "You have reached your today's allowance",
    "gemini-4-neon is not available on the Google AI Ultra plan",
    "Failed to extract accountId from token",
    "429 quota exceeded",
    "401 Unauthorized",
    "billing hard limit",
    "context length exceeded",
    "429 WebSocket stream closed before response.completed",
  ];
  for (const msg of nonRetryable) {
    assert.equal(classifyAssistantError(msg), "non_retryable", msg);
    assert.equal(
      annotateRetryableStreamError({ role: "assistant", stopReason: "error", errorMessage: msg }),
      undefined,
      msg,
    );
  }
});

test("selectRoute & registerPiaductRouter enforce unified same-model vs cross-provider retry policies", async () => {
  const cfg = {
    ...defaultProfileConfig("unified-retry-test", "personal"),
    router: {
      ...defaultProfileConfig("unified-retry-test", "personal").router,
      maxSameModelTransientRetries: 2,
      maxStreamRecoveryRetries: 1,
    },
  };
  const reg = makeRegistry(
    [
      { provider: "google-ai-ultra", id: "gemini-4-neon" },
      { provider: "google-ai-ultra", id: "gemini-4-hydrogen" },
      { provider: "openai-codex", id: "gpt-6.2-sol" },
      { provider: "openai-codex", id: "gpt-6.1-terra" },
    ],
    new Set(["google-ai-ultra", "openai-codex"]),
  );

  // 1) WebSocket stream closed before response.completed retries same Codex model, then fails over on retry 3.
  const wsRetry1 = selectRoute({
    mode: "codex",
    reason: "retry",
    turnSource: "human",
    virtualThinking: "high",
    failed: {
      model: { provider: "openai-codex", id: "gpt-6.2-sol" },
      message: { errorMessage: "WebSocket stream closed before response.completed" },
    },
    previousTransientRetryKey: null,
    previousTransientRetryCount: 0,
    registry: reg,
    config: cfg,
  });
  assert.equal(wsRetry1.provider, "openai-codex");
  assert.equal(wsRetry1.modelId, "gpt-6.2-sol");
  assert.equal(wsRetry1.nextTransientRetryCount, 1);

  const wsFailover = selectRoute({
    mode: "codex",
    reason: "retry",
    turnSource: "human",
    virtualThinking: "high",
    failed: {
      model: { provider: "openai-codex", id: "gpt-6.2-sol" },
      message: { errorMessage: "WebSocket stream closed before response.completed" },
    },
    previousTransientRetryKey: "openai-codex/gpt-6.2-sol",
    previousTransientRetryCount: 2,
    registry: reg,
    config: cfg,
  });
  assert.equal(wsFailover.provider, "openai-codex");
  assert.equal(wsFailover.modelId, "gpt-6.1-terra");

  // 2) Provider stream aborts (Google stream error, unfinished tool call) fail over across providers immediately.
  const googleErrFailover = selectRoute({
    mode: "google",
    reason: "retry",
    turnSource: "human",
    virtualThinking: "high",
    failed: {
      model: { provider: "google-ai-ultra", id: "gemini-4-neon" },
      message: { errorMessage: "Google stream error" },
    },
    registry: reg,
    config: cfg,
  });
  assert.equal(googleErrFailover.provider, "openai-codex");
  assert.equal(googleErrFailover.modelId, "gpt-6.2-sol");

  const codexToolAbortFailover = selectRoute({
    mode: "codex",
    reason: "retry",
    turnSource: "human",
    virtualThinking: "high",
    failed: {
      model: { provider: "openai-codex", id: "gpt-6.2-sol" },
      message: {
        errorMessage: "OpenAI Responses stream completed with an unfinished tool call: read (call_9)",
      },
    },
    registry: reg,
    config: cfg,
  });
  assert.equal(codexToolAbortFailover.modelId, "gpt-6.1-terra");

  // 3) registerPiaductRouter honors maxStreamRecoveryRetries=1 and resets on non-error response.
  const handlers = new Map();
  registerPiaductRouter(
    {
      on(name, fn) {
        handlers.set(name, fn);
      },
      registerVirtualModel() {},
      registerCommand() {},
      appendEntry() {},
    },
    cfg,
    { turnSource: "human" },
  );

  await handlers.get("agent_start")();
  const onMsgEnd = handlers.get("message_end");
  const first = await onMsgEnd({
    message: { role: "assistant", stopReason: "error", errorMessage: "Google stream error" },
  });
  assert.ok(first?.message?.errorMessage);
  const second = await onMsgEnd({
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: "OpenAI Responses stream completed with an unfinished tool call: x (1)",
    },
  });
  assert.equal(second, undefined, "capped at maxStreamRecoveryRetries=1");

  await onMsgEnd({ message: { role: "assistant", stopReason: "stop", content: [] } });
  const afterSuccess = await onMsgEnd({
    message: { role: "assistant", stopReason: "error", errorMessage: "Google stream error" },
  });
  assert.ok(afterSuccess?.message?.errorMessage, "resets after successful turn");
});
