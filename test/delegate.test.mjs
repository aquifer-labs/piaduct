// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import {
  buildSubagentArgs,
  parseSubagentJsonl,
  resolveWorkerTarget,
} from "../extensions/delegate.ts";

test("resolveWorkerTarget maps personal roles onto the Piaduct model grid", () => {
  const cfg = defaultProfileConfig("personal", "personal");

  const codex = resolveWorkerTarget("codex", cfg);
  assert.equal(codex.provider, "openai-codex");
  assert.equal(codex.modelId, "gpt-6.2-sol");
  assert.equal(codex.thinkingLevel, "high");
  assert.equal(codex.readOnly, false);

  const google = resolveWorkerTarget("google", cfg);
  assert.equal(google.provider, "google-ai-ultra");
  assert.equal(google.modelId, "gemini-4-hydrogen");
  assert.equal(google.thinkingLevel, "high");

  const structured = resolveWorkerTarget("structured", cfg);
  assert.equal(structured.provider, "openai-codex");
  assert.equal(structured.modelId, "gpt-6.1-terra");

  const scout = resolveWorkerTarget("scout", cfg);
  assert.equal(scout.provider, "google-ai-ultra");
  assert.equal(scout.modelId, "gemini-3.5-flash-lite");
  assert.equal(scout.readOnly, true);
});

test("resolveWorkerTarget enforces corporate provider blocks and never dispatches gpt-6.3-astra", () => {
  const corp = defaultProfileConfig("corp", "corporate");

  const googleFallback = resolveWorkerTarget("google", corp);
  assert.equal(googleFallback.provider, "openai-codex");
  assert.equal(googleFallback.modelId, "gpt-6.1-terra");

  const fastFallback = resolveWorkerTarget("fast", corp);
  assert.equal(fastFallback.provider, "openai-codex");
  assert.equal(fastFallback.modelId, "gpt-6-luna");

  const badCfg = {
    ...defaultProfileConfig("personal", "personal"),
    router: {
      ...defaultProfileConfig("personal", "personal").router,
      workerModel: "gpt-6.3-astra",
    },
  };
  assert.throws(() => resolveWorkerTarget("codex", badCfg), /manual-only judge model/);
});

test("buildSubagentArgs blocks recursive delegate calls and keeps scout read-only", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const scoutTarget = resolveWorkerTarget("scout", cfg);
  const args = buildSubagentArgs({ target: scoutTarget, task: "Find Qdrant tests" });

  assert.ok(args.includes("--exclude-tools"));
  assert.equal(args[args.indexOf("--exclude-tools") + 1], "delegate");
  assert.ok(args.includes("--no-skills"));
  assert.ok(args.includes("--no-mcp"));
  assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls");
  assert.equal(args[args.length - 1], "Find Qdrant tests");
});

test("parseSubagentJsonl extracts final assistant text and aggregates usage", () => {
  const jsonl = [
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Checking files..." }],
        usage: { input: 100, output: 20, cacheRead: 50, cost: { total: 0.001 } },
      },
    }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done: 3 tests added." }],
        usage: { input: 200, output: 40, cacheRead: 150, cost: { total: 0.002 } },
      },
    }),
  ].join("\n");

  const parsed = parseSubagentJsonl(jsonl);
  assert.equal(parsed.turns, 2);
  assert.equal(parsed.text, "Done: 3 tests added.");
  assert.equal(parsed.usage?.input, 300);
  assert.equal(parsed.usage?.output, 60);
  assert.equal(parsed.usage?.cacheRead, 200);
  assert.ok(Math.abs((parsed.usage?.cost ?? 0) - 0.003) < 1e-9);
});

test("resolveWorkerTarget blocks consumer OAuth on non-human turns and routes cleanly", () => {
  const cfg = defaultProfileConfig("personal", "personal");

  for (const src of ["autonomous_wake", "automation_codex"]) {
    const g = resolveWorkerTarget("google", cfg, undefined, src);
    assert.equal(g.provider, "openai-codex");
    assert.equal(g.modelId, "gpt-6.1-terra");

    const f = resolveWorkerTarget("fast", cfg, undefined, src);
    assert.equal(f.provider, "openai-codex");
    assert.equal(f.modelId, "gpt-6-luna");

    const s = resolveWorkerTarget("scout", cfg, undefined, src);
    assert.equal(s.provider, "openai-codex");
    assert.equal(s.modelId, "gpt-6-luna");
    assert.equal(s.readOnly, true);
  }

  const apiG = resolveWorkerTarget("google", cfg, undefined, "automation_api");
  assert.equal(apiG.provider, "google");
  assert.equal(apiG.modelId, "gemini-4-hydrogen");

  const apiScout = resolveWorkerTarget("scout", cfg, undefined, "automation_api");
  assert.equal(apiScout.provider, "google");
  assert.equal(apiScout.modelId, "gemini-3.5-flash-lite");
  assert.equal(apiScout.readOnly, true);
});

test("resolveWorkerTarget review role selects cross-vendor read-only judge safely", () => {
  const cfg = defaultProfileConfig("personal", "personal");

  // Parent is Google -> cross-vendor review goes to Codex Sol
  const fromGoogle = resolveWorkerTarget("review", cfg, undefined, "human", "google-ai-ultra");
  assert.equal(fromGoogle.provider, "openai-codex");
  assert.equal(fromGoogle.modelId, "gpt-6.2-sol");
  assert.equal(fromGoogle.readOnly, true);

  // Parent is Codex on interactive human turn -> cross-vendor review goes to Google Neon
  const fromCodexHuman = resolveWorkerTarget("review", cfg, undefined, "human", "openai-codex");
  assert.equal(fromCodexHuman.provider, "google-ai-ultra");
  assert.equal(fromCodexHuman.modelId, "gemini-4-neon");
  assert.equal(fromCodexHuman.readOnly, true);

  // Parent is Codex on autonomous wake -> never uses consumer google-ai-ultra; uses Paid API Google Neon
  const fromCodexWake = resolveWorkerTarget("review", cfg, undefined, "autonomous_wake", "openai-codex");
  assert.equal(fromCodexWake.provider, "google");
  assert.equal(fromCodexWake.modelId, "gemini-4-neon");
  assert.equal(fromCodexWake.readOnly, true);
});
