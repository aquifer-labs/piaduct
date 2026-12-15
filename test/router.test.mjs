// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import {
  formatAutoModelName,
  parseTriageDecision,
  resolvePersistedRouterMode,
  runLocalTriage,
  selectRoute,
} from "../extensions/router.ts";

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
  { provider: "google-ai-ultra", id: "gemini-4-hydrogen" },
  { provider: "google-ai-ultra", id: "gemini-3.5-flash-lite" },
  { provider: "openai-codex", id: "gpt-6.3-astra" },
  { provider: "openai-codex", id: "gpt-6.2-sol" },
  { provider: "openai-codex", id: "gpt-6.1-terra" },
  { provider: "openai-codex", id: "gpt-6-luna" },
  { provider: "lmstudio", id: "qwen3.5-9b" },
];

test("google mode routes high->neon, medium->hydrogen:high, low->flash-lite (no carbon)", () => {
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

  const med = selectRoute({
    mode: "google",
    reason: "user",
    virtualThinking: "medium",
    registry: reg,
    config: cfg,
  });
  assert.equal(med.provider, "google-ai-ultra");
  assert.equal(med.modelId, "gemini-4-hydrogen");
  assert.equal(med.thinkingLevel, "high");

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

test("codex mode routes xhigh/high->gpt-6.2-sol, medium->gpt-6.1-terra, low->gpt-6-luna", () => {
  const cfg = defaultProfileConfig("corp", "corporate");
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["openai-codex", "lmstudio"]));

  const xhigh = selectRoute({
    mode: "codex",
    reason: "user",
    virtualThinking: "xhigh",
    registry: reg,
    config: cfg,
  });
  assert.equal(xhigh.modelId, "gpt-6.2-sol");
  assert.equal(xhigh.thinkingLevel, "xhigh");

  const high = selectRoute({
    mode: "codex",
    reason: "user",
    virtualThinking: "high",
    registry: reg,
    config: cfg,
  });
  assert.equal(high.modelId, "gpt-6.2-sol");
  assert.equal(high.thinkingLevel, "high");

  const med = selectRoute({
    mode: "codex",
    reason: "user",
    virtualThinking: "medium",
    registry: reg,
    config: cfg,
  });
  assert.equal(med.modelId, "gpt-6.1-terra");
  assert.equal(med.thinkingLevel, "high");

  const low = selectRoute({
    mode: "codex",
    reason: "user",
    virtualThinking: "low",
    registry: reg,
    config: cfg,
  });
  assert.equal(low.modelId, "gpt-6-luna");
  assert.equal(low.thinkingLevel, "medium");
});

test("gpt-6.3-astra is never auto-selected in normal/failover paths and activates only in judge mode", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const onlyAstraAndLocal = makeRegistry(
    [{ provider: "openai-codex", id: "gpt-6.3-astra" }],
    new Set(["openai-codex"]),
  );

  // Even if gpt-6.3-astra is the only authed Codex model, non-judge modes must not silently route to it.
  assert.throws(() =>
    selectRoute({
      mode: "codex",
      reason: "user",
      virtualThinking: "high",
      registry: onlyAstraAndLocal,
      config: cfg,
    }),
  );

  const fullReg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex"]));
  const judge = selectRoute({
    mode: "judge",
    reason: "user",
    virtualThinking: "xhigh",
    registry: fullReg,
    config: cfg,
  });
  assert.equal(judge.provider, "openai-codex");
  assert.equal(judge.modelId, "gpt-6.3-astra");
  assert.equal(judge.thinkingLevel, "xhigh");

  // Judge mode must never persist across session reloads.
  const restored = resolvePersistedRouterMode(
    [
      { type: "custom", customType: "piaduct-router-mode", data: { mode: "hybrid" } },
      { type: "custom", customType: "piaduct-router-mode", data: { mode: "judge" } },
    ],
    "google",
  );
  assert.equal(restored, "hybrid");
});

test("continuation stays sticky on previous model to preserve prompt cache", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex"]));

  const cont = selectRoute({
    mode: "google",
    reason: "continuation",
    virtualThinking: "high",
    previous: { model: { provider: "openai-codex", id: "gpt-6.2-sol" }, thinkingLevel: "xhigh" },
    registry: reg,
    config: cfg,
  });
  assert.equal(cont.provider, "openai-codex");
  assert.equal(cont.modelId, "gpt-6.2-sol");
  assert.equal(cont.thinkingLevel, "xhigh");
});

test("retry fails over from neon to hydrogen and then gpt-6.2-sol; corp blocks google-ai-ultra", () => {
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
  assert.equal(firstFailover.modelId, "gemini-4-hydrogen");

  const corpCfg = defaultProfileConfig("corp", "corporate");
  const corpPicked = selectRoute({
    mode: "google",
    reason: "user",
    virtualThinking: "high",
    registry: reg,
    config: corpCfg,
  });
  assert.notEqual(corpPicked.provider, "google-ai-ultra");
  assert.equal(corpPicked.provider, "openai-codex");
  assert.equal(corpPicked.modelId, "gpt-6.2-sol");
});

test("local triage parses JSON/word decisions and fails open on error", async () => {
  assert.deepEqual(parseTriageDecision('{"effort":"low","prefer":"google"}'), {
    effort: "low",
    prefer: "google",
  });
  assert.deepEqual(parseTriageDecision("medium"), { effort: "medium" });
  assert.equal(parseTriageDecision("nonsense"), undefined);

  const cfg = {
    ...defaultProfileConfig("personal", "personal"),
    router: {
      ...defaultProfileConfig("personal", "personal").router,
      triageEnabled: true,
      triageModel: "gemma-4-e4b-it",
    },
  };

  const ok = await runLocalTriage({
    prompt: "Rename variable foo to bar",
    config: cfg,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"effort":"low","prefer":"codex"}' } }],
        }),
        { status: 200 },
      ),
  });
  assert.deepEqual(ok, { effort: "low", prefer: "codex" });

  const failOpen = await runLocalTriage({
    prompt: "Debug race condition",
    config: cfg,
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(failOpen, undefined);
});

test("formatAutoModelName disambiguates Paid API vs subscription Ultra+Codex", () => {
  const apiCfg = {
    ...defaultProfileConfig("openbot-alwayshappyfox", "personal"),
    router: {
      ...defaultProfileConfig("openbot-alwayshappyfox", "personal").router,
      primaryProvider: "google",
      workerProvider: "google",
    },
  };
  assert.equal(formatAutoModelName(apiCfg), "[Auto] Piaduct (API · openbot-alwayshappyfox)");

  const ultraCfg = defaultProfileConfig("openbot", "personal");
  assert.equal(formatAutoModelName(ultraCfg), "[Auto] Piaduct (Ultra+Codex · openbot)");
});
