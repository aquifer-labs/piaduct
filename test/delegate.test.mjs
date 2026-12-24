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
  assert.equal(google.modelId, "gemini-4-helium");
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
  assert.equal(apiG.modelId, "gemini-4-helium");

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

test("resolveWorkerTarget validates explicit provider/model honestly and Orca liveness hook registers", async () => {
  const { registerPiaductDelegate } = await import("../extensions/delegate.ts");
  const cfg = { ...defaultProfileConfig("personal", "personal"), locale: "en" };
  const fakeReg = {
    find(p, id) {
      if (p === "google-ai-ultra" && id === "gemini-4-neon") return { provider: p, id };
      if (p === "openai-codex" && id === "gpt-6.2-sol") return { provider: p, id };
      return undefined;
    },
    hasConfiguredAuth() {
      return true;
    },
    getAvailable() {
      return [
        { provider: "google-ai-ultra", id: "gemini-4-neon" },
        { provider: "openai-codex", id: "gpt-6.2-sol" },
      ];
    },
  };

  // Explicit authenticated Google Neon works on human turn
  const explicitOk = resolveWorkerTarget("review", cfg, "high", "human", "google-ai-ultra", {
    provider: "google-ai-ultra",
    model: "gemini-4-neon",
    registry: fakeReg,
  });
  assert.equal(explicitOk.provider, "google-ai-ultra");
  assert.equal(explicitOk.modelId, "gemini-4-neon");
  assert.equal(explicitOk.readOnly, true);

  // Explicit unavailable model (e.g. opus-5.5 in google-ai-ultra) throws clear error instead of silent codex fallback
  assert.throws(
    () =>
      resolveWorkerTarget("review", cfg, "high", "human", "google-ai-ultra", {
        model: "google-ai-ultra/opus-5.5",
        registry: fakeReg,
      }),
    /not available or authenticated.*google-ai-ultra\/gemini-4-neon/i,
  );

  // Consumer OAuth explicit override blocked on autonomous wake
  assert.throws(
    () =>
      resolveWorkerTarget("review", cfg, "high", "autonomous_wake", "openai-codex", {
        model: "google-ai-ultra/gemini-4-neon",
        registry: fakeReg,
      }),
    /ToS guard/,
  );

  // Orca liveness hook registration
  const sym = Symbol.for("@agegr/pi-web/session-liveness/v1");
  const prevReg = globalThis[sym];
  let registeredProvider = null;
  let released = false;
  globalThis[sym] = {
    version: 1,
    hasActiveProvider: () => false,
    register(provider) {
      registeredProvider = provider;
      return () => {
        released = true;
      };
    },
  };
  try {
    const handlers = new Map();
    const fakePi = {
      on(ev, fn) {
        handlers.set(ev, fn);
      },
      registerTool() {},
      registerCommand() {},
    };
    registerPiaductDelegate(fakePi, cfg);
    await handlers.get("session_start")({}, { sessionManager: { getSessionId: () => "s1" } });
    assert.ok(registeredProvider);
    assert.equal(registeredProvider.isActive(), false);
    await handlers.get("session_shutdown")({});
    assert.equal(released, true);
  } finally {
    if (prevReg === undefined) delete globalThis[sym];
    else globalThis[sym] = prevReg;
  }
});

test("registerPiaductDelegate skips /second-opinion when launcher owns it and keeps standalone default", async () => {
  const { registerPiaductDelegate } = await import("../extensions/delegate.ts");

  const defaultCmds = [];
  registerPiaductDelegate(
    { on() {}, registerTool() {}, registerCommand: (name) => defaultCmds.push(name) },
    defaultProfileConfig("personal", "personal"),
  );
  assert.deepEqual(defaultCmds, ["second-opinion"]);

  const ownedCmds = [];
  registerPiaductDelegate(
    { on() {}, registerTool() {}, registerCommand: (name) => ownedCmds.push(name) },
    { ...defaultProfileConfig("managed", "personal"), launcher: { managed: true, ownsSecondOpinion: true } },
  );
  assert.deepEqual(ownedCmds, []);

  const preRegisteredCmds = [];
  registerPiaductDelegate(
    {
      on() {},
      registerTool() {},
      getCommands: () => [{ name: "second-opinion", source: "extension" }],
      registerCommand: (name) => preRegisteredCmds.push(name),
    },
    { ...defaultProfileConfig("managed", "personal"), launcher: { managed: true } },
  );
  assert.deepEqual(preRegisteredCmds, []);
});

test("streaming worker decoder handles split UTF-8, large streams, and an unterminated final record", async () => {
  const { createSubagentJsonlDecoder } = await import("../extensions/delegate.ts");
  const decoder = createSubagentJsonlDecoder();
  const assistant = (text) => JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }], usage: { output: 1 } },
  });
  const batch = Buffer.from((assistant("interim") + "\n").repeat(1000));
  for (let i = 0; i < 100; i += 1) decoder.write(batch);
  const piece = Buffer.from("x".repeat(1024 * 1024));
  for (let i = 0; i < 4; i += 1) decoder.write(piece);
  decoder.write(Buffer.from("\n"));
  for (const byte of Buffer.from(assistant("물 and Привет"))) decoder.write(Buffer.of(byte));
  assert.deepEqual(decoder.end(), {
    text: "물 and Привет", turns: 100001, error: undefined,
    usage: { input: 0, output: 100001, cacheRead: 0, cost: 0 },
  });
  assert.ok(parseSubagentJsonl(assistant("x".repeat(100_000))).text.length <= 30_000);
});

test("automated delegate checks credentials before spawning and blocks explicit OAuth targets", async () => {
  const { registerPiaductDelegate } = await import("../extensions/delegate.ts");
  const base = defaultProfileConfig("automation", "personal");
  const config = { ...base, router: { ...base.router, automationMode: "api" } };
  let tool;
  registerPiaductDelegate({ on() {}, registerTool(spec) { tool = spec; } }, config, {
    turnSource: "automation",
  });
  const registry = {
    find: (provider, id) => ({ provider, id }),
    hasConfiguredAuth: (model) => model.provider !== "google",
  };
  const ctx = { cwd: process.cwd(), modelRegistry: registry };
  const run = (params) => tool.execute("test", { role: "codex", task: "Test", ...params }, undefined, undefined, ctx);
  const missing = await run({});
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /google\/.*not available or authenticated/i);
  const blocked = await run({ provider: "openai-codex" });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /blocked for API-only automation/);
  const consumer = await run({ provider: "ANTIGRAVITY" });
  assert.equal(consumer.isError, true);
  assert.match(consumer.content[0].text, /ToS guard/);
});
