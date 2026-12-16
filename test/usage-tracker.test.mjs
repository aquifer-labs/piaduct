// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createEmptyUsageStore,
  extractCommandSignature,
  extractMcpToolRef,
  extractSkillNameFromPath,
  formatUsageAuditReport,
  recordUsageEvent,
  registerPiaductUsageTracker,
} from "../extensions/usage-tracker.ts";
import { defaultProfileConfig } from "../lib/profile-config.ts";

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
    JSON.stringify({ mcpServers: { tracker: {}, unused_srv: {} } }),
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
    await handlers.get("before_agent_start")({
      prompt: "Follow /skill:handoff for this check",
      systemPromptOptions: { promptGuidelines },
    });
    assert.equal(promptGuidelines.length, 0);

    await handlers.get("tool_call")({
      toolCallId: "tc-1",
      toolName: "mcp__tracker__get_issue",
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
    assert.equal(saved.mcpServers.tracker.calls, 1);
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
