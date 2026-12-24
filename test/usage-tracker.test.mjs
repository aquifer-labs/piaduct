// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createEmptyUsageStore,
  discoverLiveMcpServers,
  discoverLiveSkills,
  extractCommandSignature,
  extractMcpToolRef,
  extractSkillMentionsFromPrompt,
  extractSkillNameFromPath,
  formatQuotaUsageReport,
  formatUsageAuditReport,
  recordModelUsage,
  recordUsageEvent,
  registerPiaductUsageTracker,
} from "../extensions/usage-tracker.ts";
import { formatRoleMatrix, registerPiaductPstackRoles } from "../extensions/pstack-roles.ts";
import { defaultProfileConfig, loadProfileConfig } from "../lib/profile-config.ts";

test("usage-tracker extractors parse skills, MCP tools, and sanitized command signatures", () => {
  assert.equal(extractSkillNameFromPath("/tmp/profile/skills/handoff/SKILL.md"), "handoff");
  assert.equal(extractSkillNameFromPath("skills/correct/SKILL.md"), "correct");
  assert.equal(extractSkillNameFromPath("/tmp/profile/README.md"), undefined);

  assert.deepEqual(extractMcpToolRef("mcp__artesian_memory__memory_find"), {
    server: "artesian_memory",
    tool: "memory_find",
  });
  assert.equal(extractMcpToolRef("bash"), undefined);

  assert.equal(extractCommandSignature("FOO=bar /usr/bin/git status --short"), "git status");
  assert.equal(extractCommandSignature("python3 -m pytest tests/"), "python3");
  assert.equal(extractCommandSignature("artesian memory skills --by-usage | head -n 5"), "artesian memory");
});

test("recordUsageEvent caps commandPatterns LRU and formatUsageAuditReport identifies stale entries and repeat candidates", () => {
  const store = createEmptyUsageStore("demo", "2026-12-01T00:00:00Z");

  for (let i = 0; i < 105; i += 1) {
    recordUsageEvent(
      store,
      { kind: "command", signature: `cmd-${i}` },
      `2026-12-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
    );
  }
  assert.equal(Object.keys(store.commandPatterns).length, 100);
  assert.equal(store.commandPatterns["cmd-0"], undefined);
  assert.ok(store.commandPatterns["cmd-104"]);

  for (let i = 0; i < 5; i += 1) {
    recordUsageEvent(store, { kind: "command", signature: "orca bot" }, "2026-12-16T10:00:00Z");
  }
  recordUsageEvent(store, { kind: "mcp", server: "artesian_memory", tool: "memory_find" }, "2026-12-16T10:00:00Z");
  recordUsageEvent(store, { kind: "skill", name: "handoff" }, "2026-12-16T10:00:00Z");
  recordUsageEvent(store, { kind: "skill", name: "old-skill" }, "2026-10-01T00:00:00Z");

  const report = formatUsageAuditReport({
    store,
    installedSkills: ["handoff", "unused-skill", "old-skill"],
    configuredMcpServers: ["artesian_memory", "unused_mcp"],
    staleDays: 30,
    nowMs: Date.parse("2026-12-16T12:00:00Z"),
  });

  assert.match(report, /Hot MCPs: artesian_memory \(1\)/);
  assert.match(report, /Hot Skills: handoff \(1\)/);
  assert.match(report, /Stale Skills \(2\/3\): unused-skill, old-skill/);
  assert.match(report, /Stale MCPs \(1\/2\): unused_mcp/);
  assert.match(report, /Repeat command candidates \(>=5x\): orca bot \(5x\)/);
});

test("registerPiaductUsageTracker persists on agent_end without adding prompt guidelines and skips subagents", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-usage-test-"));
  const usageFile = path.join(tmpDir, "usage-demo.json");
  const agentDir = path.join(tmpDir, "agent");
  fs.mkdirSync(path.join(agentDir, "skills", "handoff"), { recursive: true });
  fs.mkdirSync(path.join(agentDir, "skills", "stale-one"), { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "mcp.json"),
    JSON.stringify({ mcpServers: { "my-tracker": {}, unused_srv: {} } }),
  );

  const prevUsageFile = process.env.PIADUCT_USAGE_FILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevSubagent = process.env.PIADUCT_SUBAGENT;
  process.env.PIADUCT_USAGE_FILE = usageFile;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PIADUCT_SUBAGENT;

  try {
    const handlers = new Map();
    const commands = new Map();
    const fakePi = {
      on(ev, fn) {
        handlers.set(ev, fn);
      },
      registerCommand(name, spec) {
        commands.set(name, spec);
      },
    };
    registerPiaductUsageTracker(fakePi, defaultProfileConfig("demo", "personal"));

    const promptGuidelines = [];
    const expandedPrompt = '<skill name="handoff" location="skills/handoff-files/SKILL.md">Handoff instructions</skill>';
    await handlers.get("before_agent_start")?.({ prompt: expandedPrompt, systemPromptOptions: { promptGuidelines } });
    await handlers.get("message_start")?.({
      message: { role: "user", content: [{ type: "text", text: expandedPrompt }] },
    });
    assert.equal(promptGuidelines.length, 0);
    await handlers.get("tool_call")({
      toolCallId: "skill-read",
      toolName: "read",
      input: { path: "skills/handoff/SKILL.md" },
    });

    await handlers.get("tool_call")({
      toolCallId: "skill-read-alias", toolName: "read", input: { path: "skills/handoff-files/SKILL.md" },
    });
    await handlers.get("tool_call")({
      toolCallId: "tc-1",
      toolName: "mcp__my_tracker__get_issue",
      input: { id: 1 },
    });
    await handlers.get("tool_call")({
      toolCallId: "tc-2",
      toolName: "bash",
      input: { command: "git status --short" },
    });
    await handlers.get("tool_result")({
      toolCallId: "tc-2",
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "clean" }],
    });
    await handlers.get("agent_end")();

    const saved = JSON.parse(fs.readFileSync(usageFile, "utf8"));
    assert.equal(saved.skills.handoff.calls, 1);
    assert.match(saved.skills.handoff.invocation_id, /^[0-9a-f-]{36}$/);
    assert.equal(saved.skills["handoff-files"], undefined);
    await handlers.get("message_start")({ message: { role: "user", content: "/skill:handoff" } });
    await handlers.get("tool_call")({
      toolCallId: "skill-read-2", toolName: "read", input: { path: "skills/handoff/SKILL.md" },
    });
    await handlers.get("agent_end")();
    const next = JSON.parse(fs.readFileSync(usageFile, "utf8"));
    assert.equal(next.skills.handoff.calls, 2);
    assert.notEqual(next.skills.handoff.invocation_id, saved.skills.handoff.invocation_id);
    assert.equal(saved.mcpServers.my_tracker.calls, 1);
    assert.equal(saved.commandPatterns["git status"].calls, 1);

    const notes = [];
    await commands.get("usage-audit").handler("", {
      ui: { notify: (msg) => notes.push(msg) },
    });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Stale Skills \(1\/2\): stale-one/);
    assert.match(notes[0], /Stale MCPs \(1\/2\): unused_srv/);

    // Subagent skips registration cleanly
    process.env.PIADUCT_SUBAGENT = "1";
    const subHandlers = new Map();
    registerPiaductUsageTracker(
      { on: (e, f) => subHandlers.set(e, f), registerCommand: () => {} },
      defaultProfileConfig("demo", "personal"),
    );
    assert.equal(subHandlers.size, 0);
  } finally {
    if (prevUsageFile === undefined) delete process.env.PIADUCT_USAGE_FILE;
    else process.env.PIADUCT_USAGE_FILE = prevUsageFile;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevSubagent === undefined) delete process.env.PIADUCT_SUBAGENT;
    else process.env.PIADUCT_SUBAGENT = prevSubagent;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("recordModelUsage and /quota-usage aggregate per-model tokens, cache hits, and windows cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-quota-test-"));
  const usageFile = path.join(tmpDir, "usage-quota.json");
  const prevUsageFile = process.env.PIADUCT_USAGE_FILE;
  const prevSubagent = process.env.PIADUCT_SUBAGENT;
  process.env.PIADUCT_USAGE_FILE = usageFile;
  delete process.env.PIADUCT_SUBAGENT;

  try {
    const store = createEmptyUsageStore("oktech", "2026-12-17T10:00:00Z");
    recordModelUsage(
      store,
      { provider: "google-ai-ultra", modelId: "gemini-4-neon", input: 1000, cacheRead: 3000, output: 200, costUsd: 0 },
      "2026-12-17T10:00:00Z",
    );
    recordModelUsage(
      store,
      { provider: "openai-codex", modelId: "gpt-6.2-sol", input: 500, cacheRead: 500, output: 100, costUsd: 0.012 },
      "2026-12-16T09:00:00Z",
    );
    recordModelUsage(
      store,
      { provider: "google", modelId: "gemini-4-helium", input: 400, cacheRead: 0, output: 50, costUsd: 0.004 },
      "2026-12-01T09:00:00Z",
    );

    const nowMs = Date.parse("2026-12-17T12:00:00Z");
    const todayRep = formatQuotaUsageReport({ store, window: "today", nowMs });
    assert.match(todayRep, /google-ai-ultra\/gemini-4-neon: turns=1 in=1000 cacheR=3000 \(75%\) out=200 \(subscription\/0\$\)/);
    assert.equal(todayRep.includes("gpt-6.2-sol"), false);

    const weekRep = formatQuotaUsageReport({ store, window: "7d", nowMs });
    assert.match(weekRep, /gemini-4-neon/);
    assert.match(weekRep, /gpt-6\.2-sol.*est=\$0\.0120/);
    assert.equal(weekRep.includes("gemini-4-helium"), false);

    const allRep = formatQuotaUsageReport({ store, window: "all", nowMs });
    assert.match(allRep, /gemini-4-helium/);

    // Verify message_end hook and /quota-usage command persistence
    const handlers = new Map();
    const commands = new Map();
    const fakePi = {
      on(ev, fn) {
        handlers.set(ev, fn);
      },
      registerCommand(name, spec) {
        commands.set(name, spec);
      },
    };
    const handle = registerPiaductUsageTracker(fakePi, defaultProfileConfig("quota-prof", "personal"));
    await handlers.get("message_end")({
      message: {
        role: "assistant",
        provider: "google-ai-ultra",
        model: "gemini-4-neon",
        usage: { input: 200, output: 40, cacheRead: 600, cost: { total: 0 } },
      },
    });
    handle.recordModelUsage({ provider: "openai-codex", modelId: "gpt-6.2-sol", turns: 2, input: 100, output: 20, costUsd: 0.005 });
    await handlers.get("agent_end")();

    const persisted = JSON.parse(fs.readFileSync(usageFile, "utf8"));
    assert.equal(persisted.modelUsage["google-ai-ultra/gemini-4-neon"].turns, 1);
    assert.equal(persisted.modelUsage["openai-codex/gpt-6.2-sol"].turns, 2);

    const notes = [];
    await commands.get("quota-usage").handler("all", {
      ui: { notify: (msg) => notes.push(msg) },
    });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /google-ai-ultra\/gemini-4-neon/);
    assert.match(notes[0], /openai-codex\/gpt-6\.2-sol/);
  } finally {
    if (prevUsageFile === undefined) delete process.env.PIADUCT_USAGE_FILE;
    else process.env.PIADUCT_USAGE_FILE = prevUsageFile;
    if (prevSubagent === undefined) delete process.env.PIADUCT_SUBAGENT;
    else process.env.PIADUCT_SUBAGENT = prevSubagent;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("launcher-managed mode discovers live skills and MCPs, shows active role view, and preserves command counters", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-managed-test-"));
  const usageFile = path.join(tmpDir, "usage-managed.json");
  const emptyAgentDir = path.join(tmpDir, "empty-agent");
  fs.mkdirSync(emptyAgentDir, { recursive: true });
  fs.writeFileSync(
    usageFile,
    JSON.stringify({
      version: 1,
      profile: "managed",
      updatedAt: "2026-12-20T00:00:00Z",
      mcpServers: {},
      skills: {},
      commandPatterns: { "git status": { calls: 6, lastUsedAt: "2026-12-20T00:00:00Z" } },
      modelUsage: {},
      dailyModelUsage: {},
    }),
  );

  // Grouped skill paths with both POSIX and Windows separators
  assert.equal(extractSkillNameFromPath("/tmp/ext/skills/team/deploy/SKILL.md"), "deploy");
  assert.equal(extractSkillNameFromPath("C:\\ext\\skills\\team\\sub\\audit\\SKILL.md"), "audit");

  // Expanded Pi <skill> block counts the invoked skill once and ignores body examples
  const expanded = [
    '<skill name="alpha" location="C:\\ext\\skills\\team\\alpha\\SKILL.md">',
    "Example invocation: /skill:beta or /skill:alpha",
    "See also skills/team/gamma/SKILL.md and C:\\ext\\skills\\group\\delta\\SKILL.md",
    "</skill>",
    "Please run this now.",
  ].join("\n");
  assert.deepEqual(extractSkillMentionsFromPrompt(expanded), ["alpha"]);

  const prevUsageFile = process.env.PIADUCT_USAGE_FILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevSubagent = process.env.PIADUCT_SUBAGENT;
  process.env.PIADUCT_USAGE_FILE = usageFile;
  process.env.PI_CODING_AGENT_DIR = emptyAgentDir;
  delete process.env.PIADUCT_SUBAGENT;

  try {
    const cfg = loadProfileConfig({
      PIADUCT_PROFILE: "managed",
      PIADUCT_LAUNCHER_MANAGED: "1",
      PIADUCT_COLLECT_COMMAND_SIGNATURES: "0",
      PIADUCT_LAUNCHER_ROLE_DESCRIPTION: "primary: launcher-assigned model",
    }).config;
    assert.equal(cfg.launcher?.managed, true);
    assert.equal(cfg.launcher?.collectCommandSignatures, false);
    assert.equal(cfg.router?.primaryDailyModel, "gemini-4-helium", "routing must stay unchanged");

    const handlers = new Map();
    const commands = new Map();
    const fakePi = {
      on: (ev, fn) => handlers.set(ev, fn),
      registerCommand: (name, spec) => commands.set(name, spec),
      getCommands: () => [
        { name: "skill:ext-alpha", source: "skill" },
        { name: "second-opinion", source: "extension" },
      ],
      getMcpServers: () => [{ name: "runtime-hub", enabled: true }],
      getAllTools: () => [{ name: "mcp__runtime_hub__search" }],
    };

    assert.deepEqual(discoverLiveSkills(fakePi), ["ext-alpha"]);
    assert.deepEqual(discoverLiveMcpServers(fakePi), ["runtime-hub"]);

    registerPiaductUsageTracker(fakePi, cfg);
    registerPiaductPstackRoles(fakePi, cfg);

    // Invoke expanded skill and a new bash command; existing counter stays, new command is not recorded
    await handlers.get("message_start")({ message: { role: "user", content: expanded } });
    await handlers.get("tool_call")({
      toolCallId: "tc-win",
      toolName: "powershell",
      input: { command: "Get-Content C:\\repo\\skills\\team\\ops\\SKILL.md" },
    });
    await handlers.get("tool_result")({
      toolCallId: "tc-win",
      toolName: "powershell",
      isError: false,
      content: [],
    });
    await handlers.get("agent_end")();

    const saved = JSON.parse(fs.readFileSync(usageFile, "utf8"));
    assert.equal(saved.skills.alpha.calls, 1);
    assert.equal(saved.skills.beta, undefined);
    assert.equal(saved.skills.gamma, undefined);
    assert.equal(saved.skills.ops.calls, 1);
    assert.equal(saved.commandPatterns["git status"].calls, 6);
    assert.equal(Object.keys(saved.commandPatterns).length, 1);

    const auditNotes = [];
    await commands.get("usage-audit").handler("", { ui: { notify: (msg) => auditNotes.push(msg) } });
    assert.match(auditNotes[0], /Stale Skills \(1\/1\): ext-alpha/);
    assert.match(auditNotes[0], /Stale MCPs \(1\/1\): runtime-hub/);
    assert.match(auditNotes[0], /git status \(6x\)/);

    const roleNotes = [];
    await commands.get("piaduct-roles").handler("", { ui: { notify: (msg) => roleNotes.push(msg) } });
    assert.match(roleNotes[0], /primary: launcher-assigned model/);
    assert.match(roleNotes[0], /active skills \(1\).*ext-alpha/);

    // Standalone default preserves curated pstack role map
    const standaloneText = formatRoleMatrix(defaultProfileConfig("personal", "personal"));
    assert.match(standaloneText, /curated pstack skills/);
  } finally {
    if (prevUsageFile === undefined) delete process.env.PIADUCT_USAGE_FILE;
    else process.env.PIADUCT_USAGE_FILE = prevUsageFile;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevSubagent === undefined) delete process.env.PIADUCT_SUBAGENT;
    else process.env.PIADUCT_SUBAGENT = prevSubagent;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
