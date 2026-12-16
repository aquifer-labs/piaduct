// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import {
  evaluateToolCall,
  loadDenyOverlays,
  normalizeHookToolName,
  runExternalPreToolHooks,
} from "../extensions/guardrails.ts";

test("blocks destructive bash commands targeting protected paths", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  cfg.protectedPaths = ["/tmp/protected-vault/data"];

  const blocked = evaluateToolCall({
    toolName: "bash",
    input: { command: "rm -rf /tmp/protected-vault/data/photos" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(blocked.block, true);

  const allowed = evaluateToolCall({
    toolName: "bash",
    input: { command: "ls -la /tmp/protected-vault/data" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(allowed.block, false);
});

test("blocks route change when blockRouteChange is enabled", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  cfg.blockRouteChange = true;

  const blocked = evaluateToolCall({
    toolName: "bash",
    input: { command: "sudo route change 10.0.0.0/8 192.168.1.1" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(blocked.block, true);

  const allowed = evaluateToolCall({
    toolName: "bash",
    input: { command: "route add -net 10.0.0.0/8 192.168.1.1" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(allowed.block, false);
});

test("loads external deny-overlay JSON and blocks matching commands", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-guard-test-"));
  try {
    const overlayFile = path.join(tmpDir, "deny.json");
    fs.writeFileSync(
      overlayFile,
      JSON.stringify({
        permissions: {
          deny: ["Bash(git push --force:*)", "Bash(DROP TABLE:*)"],
        },
      }),
    );

    const { rules, warnings } = loadDenyOverlays([overlayFile]);
    assert.equal(warnings.length, 0);
    assert.equal(rules.length, 2);

    const cfg = defaultProfileConfig("corp", "corporate");
    const hit = evaluateToolCall({
      toolName: "bash",
      input: { command: "git push --force origin main" },
      config: cfg,
      denyRules: rules,
    });
    assert.equal(hit.block, true);

    const safe = evaluateToolCall({
      toolName: "bash",
      input: { command: "git status -sb" },
      config: cfg,
      denyRules: rules,
    });
    assert.equal(safe.block, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("blocks tool execution when a blocked provider is manually active", () => {
  const cfg = defaultProfileConfig("corp", "corporate");
  const res = evaluateToolCall({
    toolName: "read",
    input: { path: "README.md" },
    activeProvider: "google-ai-ultra",
    config: cfg,
    denyRules: [],
  });
  assert.equal(res.block, true);
});

test("runExternalPreToolHooks handles deny/ask/allow decisions and skips non-matching read tools", () => {
  assert.equal(normalizeHookToolName("bash"), "Bash");
  assert.equal(normalizeHookToolName("write"), "Write");
  assert.equal(normalizeHookToolName("edit"), "Edit");
  assert.equal(normalizeHookToolName("mcp__svc__item"), "mcp__svc__item");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-exthook-test-"));
  try {
    const hookScript = path.join(tmpDir, "hook.mjs");
    fs.writeFileSync(
      hookScript,
      [
        'import fs from "node:fs";',
        'const ev = JSON.parse(fs.readFileSync(0, "utf8"));',
        'const cmd = String(ev.tool_input?.command || "");',
        'if (ev.tool_name === "mcp__svc__delete_item" || cmd.includes("forbidden")) {',
        '  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Denied by policy" } }));',
        '} else if (cmd.includes("risky")) {',
        '  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Approval required" } }));',
        "}",
      ].join("\n"),
    );

    const denyHook = [{ command: process.execPath, args: [hookScript], blockOnAsk: true }];

    const denied = runExternalPreToolHooks({
      toolName: "bash",
      input: { command: "echo forbidden" },
      hooks: denyHook,
    });
    assert.equal(denied.block, true);
    assert.equal(denied.reason, "Denied by policy");

    const askBlocked = runExternalPreToolHooks({
      toolName: "bash",
      input: { command: "echo risky" },
      hooks: denyHook,
    });
    assert.equal(askBlocked.block, true);
    assert.equal(askBlocked.reason, "Approval required");

    const askAllowed = runExternalPreToolHooks({
      toolName: "bash",
      input: { command: "echo risky" },
      hooks: [{ command: process.execPath, args: [hookScript], blockOnAsk: false }],
    });
    assert.equal(askAllowed.block, false);

    const mcpDenied = runExternalPreToolHooks({
      toolName: "mcp__svc__delete_item",
      input: { id: "1" },
      hooks: denyHook,
    });
    assert.equal(mcpDenied.block, true);

    const readSkipped = runExternalPreToolHooks({
      toolName: "read",
      input: { path: "forbidden.txt" },
      hooks: [{ command: "/nonexistent/should-not-run" }],
    });
    assert.equal(readSkipped.block, false);

    const allowed = runExternalPreToolHooks({
      toolName: "bash",
      input: { command: "git status" },
      hooks: denyHook,
    });
    assert.equal(allowed.block, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
