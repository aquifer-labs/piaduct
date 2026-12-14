// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import { selectRoute } from "../extensions/router.ts";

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

const SAMPLE_MODELS = [
  { provider: "google-ai-ultra", id: "gemini-4-neon" },
  { provider: "google-ai-ultra", id: "gemini-4-carbon" },
  { provider: "google-ai-ultra", id: "gemini-3.5-flash-lite" },
  { provider: "openai-codex", id: "gpt-6.3-astra" },
  { provider: "openai-codex", id: "gpt-6.2-sol" },
  { provider: "lmstudio", id: "qwen3.5-9b" },
];

test("google mode picks gemini-4-neon on high and gemini-3.5-flash-lite on low", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex", "lmstudio"]));

  const high = selectRoute({
    mode: "google",
    reason: "user",
    virtualThinking: "high",
    registry: reg,
    config: cfg,
  });
  assert.equal(high.provider, "google-ai-ultra");
  assert.equal(high.modelId, "gemini-4-neon");
  assert.equal(high.thinkingLevel, "high");

  const low = selectRoute({
    mode: "google",
    reason: "user",
    virtualThinking: "low",
    registry: reg,
    config: cfg,
  });
  assert.equal(low.provider, "google-ai-ultra");
  assert.equal(low.modelId, "gemini-3.5-flash-lite");
  assert.equal(low.thinkingLevel, "low");
});

test("continuation stays sticky on previous model to preserve prompt cache", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex"]));

  const cont = selectRoute({
    mode: "google",
    reason: "continuation",
    virtualThinking: "high",
    previous: { model: { provider: "openai-codex", id: "gpt-6.3-astra" }, thinkingLevel: "medium" },
    registry: reg,
    config: cfg,
  });
  assert.equal(cont.provider, "openai-codex");
  assert.equal(cont.modelId, "gpt-6.3-astra");
  assert.equal(cont.thinkingLevel, "medium");
});

test("retry fails over from google-ai-ultra to openai-codex and then local", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex", "lmstudio"]));

  const firstFailover = selectRoute({
    mode: "google",
    reason: "retry",
    virtualThinking: "high",
    failed: { model: { provider: "google-ai-ultra", id: "gemini-4-neon" }, thinkingLevel: "high" },
    registry: reg,
    config: cfg,
  });
  assert.equal(firstFailover.provider, "google-ai-ultra");
  assert.equal(firstFailover.modelId, "gemini-4-carbon");

  const onlyCodexAndLocal = makeRegistry(SAMPLE_MODELS, new Set(["openai-codex", "lmstudio"]));
  const secondFailover = selectRoute({
    mode: "google",
    reason: "retry",
    virtualThinking: "high",
    failed: { model: { provider: "openai-codex", id: "gpt-6.3-astra" }, thinkingLevel: "high" },
    registry: onlyCodexAndLocal,
    config: cfg,
  });
  assert.equal(secondFailover.provider, "openai-codex");
  assert.equal(secondFailover.modelId, "gpt-6.2-sol");
});

test("corporate profile strictly blocks google-ai-ultra even if authed", () => {
  const cfg = defaultProfileConfig("corp", "corporate");
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex", "lmstudio"]));

  const picked = selectRoute({
    mode: "google",
    reason: "user",
    virtualThinking: "high",
    registry: reg,
    config: cfg,
  });
  assert.notEqual(picked.provider, "google-ai-ultra");
  assert.equal(picked.provider, "openai-codex");
});
