// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerPiaductGuardrails } from "../extensions/guardrails.ts";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import { evaluateNativeGuard, loadGuardRuleset, sqlHasWrite } from "../lib/shell-guard.ts";

test("shell-guard handles POSIX && backslash continuations without unparsed-command", () => {
  const { ruleset } = loadGuardRuleset([]);
  const cfg = defaultProfileConfig("test", "personal");

  const cmd =
    "cli --cluster demo get '//some/path' --format json && \\\n" +
    "mkdir -p /tmp/demo-runner && \\\n" +
    "git -C . archive HEAD README.md | tar -x -C /tmp/demo-runner && \\\n" +
    "shasum -a 256 /tmp/demo-runner/README.md";

  const res = evaluateNativeGuard({
    toolName: "bash",
    input: { command: cmd },
    config: cfg,
    ruleset,
    cwd: process.cwd(),
    env: {},
  });
  assert.equal(res.action, "allow");
  assert.equal(res.block, false);
});

test("shell-guard enforces scratchpad containment with spaces and shell variables", () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-sg-"));
  const scratchWithSpace = path.join(tmpBase, "Application Support", "app", "chat-scratch", "s1");
  fs.mkdirSync(path.join(scratchWithSpace, "sub"), { recursive: true });

  try {
    const { ruleset } = loadGuardRuleset([]);
    const cfg = { ...defaultProfileConfig("test", "personal"), locale: "ru" };

    // Inside scratchpad with variable and space -> allow
    const allowRes = evaluateNativeGuard({
      toolName: "bash",
      input: { command: `d="${scratchWithSpace}"; rm -rf "$d/sub"` },
      config: cfg,
      ruleset,
      cwd: tmpBase,
      env: { ORCA_CHAT_SCRATCH_DIR: scratchWithSpace },
    });
    assert.equal(allowRes.action, "allow");
    assert.equal(allowRes.block, false);

    // mktemp -d inside $ORCA_CHAT_SCRATCH_DIR -> allow
    const mkRes = evaluateNativeGuard({
      toolName: "bash",
      input: { command: `d=$(mktemp -d "${scratchWithSpace}/pr-XXXXXX"); rm -rf "$d/objects.git"` },
      config: cfg,
      ruleset,
      cwd: tmpBase,
      env: { ORCA_CHAT_SCRATCH_DIR: scratchWithSpace },
    });
    assert.equal(mkRes.action, "allow");

    // Outside scratchpad -> ask with localized Russian reason
    const outsideRes = evaluateNativeGuard({
      toolName: "bash",
      input: { command: "rm -rf /tmp/outside-target-dir" },
      config: cfg,
      ruleset,
      cwd: tmpBase,
      env: { ORCA_CHAT_SCRATCH_DIR: scratchWithSpace },
    });
    assert.equal(outsideRes.action, "ask");
    assert.equal(outsideRes.ruleKey, "rm-recursive");
    assert.match(outsideRes.reason || "", /Разрушающее действие/);
    assert.match(outsideRes.reason || "", /scratchpad/);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("shell-guard enforces git push, SQL read/write, and MCP rules including (?i:...) and overlay rules", () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-sg-overlay-"));
  const overlayFile = path.join(tmpBase, "local-rules.json");
  try {
    fs.writeFileSync(
      overlayFile,
      JSON.stringify({
        bash: [
          {
            id: "db-prod-user",
            command: ["dbcli"],
            sub: ["prod"],
            require_user: ["reader_ro"],
            why: "prod requires --user reader_ro",
          },
        ],
        mcp: [
          {
            id: "tracker-clear",
            tool: "^mcp__tracker__(clear_run|delete_run)$",
            when: { field: "dry_run", equals: false, default: true },
            why: "clears runs without dry_run",
          },
          {
            id: "browser-js-write",
            tool: "^mcp__browser__eval$",
            when: { matches: "(?i:\\bdelete\\s+from\\b)|['\"`]POST['\"`]" },
            why: "mutating browser script",
          },
          {
            id: "analytics-write",
            tool: "^mcp__analytics[a-z0-9-]*__run_query$",
            sql_field: "query",
            why: "DDL or DML query",
          },
        ],
      }),
      "utf8",
    );

    const { ruleset } = loadGuardRuleset([overlayFile]);
    const cfg = {
      ...defaultProfileConfig("test", "personal"),
      locale: "en",
      nativeGuard: { enabled: true, hardDenyPatterns: ["db-prod-user"], onceOnlyPatterns: ["git-push-main"] },
    };

    assert.equal(
      evaluateNativeGuard({
        toolName: "bash",
        input: { command: "git -C /tmp push origin main" },
        config: cfg,
        ruleset,
      }).ruleKey,
      "git-push-main",
    );

    assert.equal(
      evaluateNativeGuard({
        toolName: "bash",
        input: { command: "git push origin feat/clean-branch" },
        config: cfg,
        ruleset,
      }).action,
      "allow",
    );

    // Custom require_user rule: missing -> hard deny; matching -> allow
    const denied = evaluateNativeGuard({
      toolName: "bash",
      input: { command: "dbcli prod --host x" },
      config: cfg,
      ruleset,
    });
    assert.equal(denied.action, "deny");
    assert.equal(denied.ruleKey, "db-prod-user");

    assert.equal(
      evaluateNativeGuard({
        toolName: "bash",
        input: { command: "dbcli prod --user reader_ro" },
        config: cfg,
        ruleset,
      }).action,
      "allow",
    );

    // SQL detection ignores comments & string literals
    assert.equal(sqlHasWrite("SELECT 'DROP TABLE x' -- INSERT INTO y", ruleset), false);
    assert.equal(sqlHasWrite("DROP TABLE analytics.temp_data", ruleset), true);
    assert.equal(
      sqlHasWrite(
        "SELECT currentUser(), database, name, engine FROM system.tables WHERE lower(name) LIKE '%demo%' LIMIT 50",
        { ...ruleset, sql_ask: "destructive" },
      ),
      false,
    );
    assert.equal(sqlHasWrite("SELECT replace(name, 'a', 'b') FROM t", ruleset), false);
    assert.equal(sqlHasWrite("SYSTEM RELOAD DICTIONARY d", ruleset), true);
    assert.equal(sqlHasWrite("REPLACE INTO t VALUES (1)", ruleset), true);

    // readonlyUsers allows read-only DB accounts to skip sql write/unknown checks while preserving require_user and general guards
    const roCfg = {
      ...cfg,
      modules: ["core", "data-engineering"],
      nativeGuard: { enabled: true, readonlyUsers: { dbcli: ["ro_agent"] } },
    };
    const { ruleset: roRuleset } = loadGuardRuleset([overlayFile], process.env, roCfg.nativeGuard, roCfg.modules);
    roRuleset.bash.push({ id: "db-sql", command: ["dbcli"], sql: true, why: "SQL write" });
    assert.equal(
      evaluateNativeGuard({
        toolName: "bash",
        input: { command: "dbcli dev --user ro_agent --queries-file /tmp/does-not-exist.sql" },
        config: roCfg,
        ruleset: roRuleset,
      }).action,
      "allow",
    );
    assert.equal(
      evaluateNativeGuard({
        toolName: "bash",
        input: { command: "dbcli dev --user admin --query 'INSERT INTO t VALUES (1)'" },
        config: roCfg,
        ruleset: roRuleset,
      }).ruleKey,
      "db-sql",
    );
    // Security invariant: readonlyUsers never bypasses require_user or non-SQL destructive rules
    assert.equal(
      evaluateNativeGuard({
        toolName: "bash",
        input: { command: "dbcli prod --user ro_agent --query 'SELECT 1'" },
        config: roCfg,
        ruleset: roRuleset,
      }).ruleKey,
      "db-prod-user",
    );

    assert.equal(
      evaluateNativeGuard({
        toolName: "analytics/run_query",
        input: { query: "INSERT INTO t VALUES (1)" },
        config: cfg,
        ruleset,
      }).ruleKey,
      "analytics-write",
    );

    assert.equal(
      evaluateNativeGuard({
        toolName: "mcp__analytics__run_query",
        input: { query: "SELECT count() FROM t" },
        config: cfg,
        ruleset,
      }).action,
      "allow",
    );
    assert.equal(
      evaluateNativeGuard({
        toolName: "mcp__analytics_prod__run_query",
        input: { query: "INSERT INTO t VALUES (1)" },
        config: cfg,
        ruleset,
      }).ruleKey,
      "analytics-write",
    );
    assert.equal(
      evaluateNativeGuard({
        toolName: "mcp__tracker__clear_run",
        input: {},
        config: cfg,
        ruleset,
      }).action,
      "allow",
    );
    assert.equal(
      evaluateNativeGuard({
        toolName: "mcp__tracker__clear_run",
        input: { dry_run: false },
        config: cfg,
        ruleset,
      }).ruleKey,
      "tracker-clear",
    );
    assert.equal(
      evaluateNativeGuard({
        toolName: "mcp__browser__eval",
        input: { script: "fetch('/x', { method: 'POST' })" },
        config: cfg,
        ruleset,
      }).ruleKey,
      "browser-js-write",
    );
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("registerPiaductGuardrails wires nativeGuard with localized Russian select options", async () => {
  const handlers = new Map();
  const fakePi = {
    on(ev, fn) {
      handlers.set(ev, fn);
    },
  };
  const cfg = {
    ...defaultProfileConfig("ru-demo", "personal"),
    locale: "ru",
    nativeGuard: { enabled: true, askBehavior: "select", onceOnlyPatterns: [] },
  };
  registerPiaductGuardrails(fakePi, cfg, { turnSource: "human" });

  let seenOptions = [];
  const ctx = {
    hasUI: true,
    ui: {
      select: async (_title, opts) => {
        seenOptions = opts;
        return opts[1]; // Allow for run
      },
      notify() {},
      setStatus() {},
    },
  };

  const r1 = await handlers.get("tool_call")(
    { toolName: "bash", input: { command: "rm -rf /tmp/non-scratch-test" } },
    ctx,
  );
  assert.equal(r1, undefined);
  assert.equal(seenOptions[0], "Разрешить 1 раз");
  assert.match(seenOptions[1], /Разрешить rm-recursive на этот запуск/);
});
