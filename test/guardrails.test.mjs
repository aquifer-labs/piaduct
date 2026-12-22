// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import {
  evaluateToolCall,
  formatApprovalPrompt,
  isNonInteractiveTurn,
  loadDenyOverlays,
  normalizeHookToolName,
  registerPiaductGuardrails,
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
    assert.equal(allowed.action, "allow");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("registerPiaductGuardrails wires askBehavior=confirm through ctx.ui.confirm while failing closed on automations and hardDenyPatterns", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-confirm-test-"));
  try {
    const hookScript = path.join(tmpDir, "hook.mjs");
    fs.writeFileSync(
      hookScript,
      [
        'import fs from "node:fs";',
        'const ev = JSON.parse(fs.readFileSync(0, "utf8"));',
        'const cmd = String(ev.tool_input?.command || "");',
        'if (cmd.includes("hard-rule")) {',
        '  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Rule immutable-prod: blocked" } }));',
        '} else if (ev.tool_name.startsWith("mcp__") || cmd.includes("needs-confirm")) {',
        '  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Rule write-op: requires approval" } }));',
        "}",
      ].join("\n"),
    );

    const confirmHook = [
      {
        command: process.execPath,
        args: [hookScript],
        askBehavior: "confirm",
        hardDenyPatterns: ["immutable-prod"],
      },
    ];

    const askVerdict = runExternalPreToolHooks({
      toolName: "mcp__tracker__create_issue",
      input: { summary: "Create bug" },
      hooks: confirmHook,
    });
    assert.equal(askVerdict.action, "ask");
    assert.equal(askVerdict.block, true);

    const hardVerdict = runExternalPreToolHooks({
      toolName: "bash",
      input: { command: "run hard-rule" },
      hooks: confirmHook,
    });
    assert.equal(hardVerdict.action, "deny");
    assert.equal(hardVerdict.block, true);

    const prompt = formatApprovalPrompt({
      toolName: "mcp__tracker__create_issue",
      hookToolName: askVerdict.hookToolName,
      input: { summary: "Create bug", project: "DEMO" },
      reason: askVerdict.reason,
    });
    assert.equal(prompt.title, "Approve mcp__tracker__create_issue?");
    assert.match(prompt.message, /Create bug/);

    assert.equal(isNonInteractiveTurn("automation_api", {}), true);
    assert.equal(isNonInteractiveTurn("automation_codex", {}), true);
    assert.equal(isNonInteractiveTurn("human", {}), false);
    assert.equal(isNonInteractiveTurn("autonomous_wake", {}), false);

    const handlers = new Map();
    const fakePi = {
      on(ev, fn) {
        handlers.set(ev, fn);
      },
    };
    const turnCtx = { turnSource: "human" };
    const cfg = {
      ...defaultProfileConfig("test", "personal"),
      preToolHooks: confirmHook,
    };
    registerPiaductGuardrails(fakePi, cfg, turnCtx);
    const onToolCall = handlers.get("tool_call");
    assert.equal(typeof onToolCall, "function");

    // 1) Interactive human turn + confirm returns true -> allowed (undefined)
    let confirmCalls = 0;
    const okHuman = await onToolCall(
      { toolName: "mcp__tracker__create_issue", input: { summary: "Create bug" } },
      { hasUI: true, model: { provider: "piaduct" }, ui: { confirm: async () => (++confirmCalls, true) } },
    );
    assert.equal(okHuman, undefined);
    assert.equal(confirmCalls, 1);

    // 2) Autonomous wake (Orca interactive item chat / agent-mail) + confirm returns true -> allowed
    turnCtx.turnSource = "autonomous_wake";
    const okWake = await onToolCall(
      { toolName: "mcp__tracker__create_issue", input: { summary: "Create bug" } },
      { hasUI: true, model: { provider: "piaduct" }, ui: { confirm: async () => (++confirmCalls, true) } },
    );
    assert.equal(okWake, undefined);
    assert.equal(confirmCalls, 2);

    // 3) User declines -> blocked with declined message
    turnCtx.turnSource = "human";
    const declined = await onToolCall(
      { toolName: "mcp__tracker__create_issue", input: { summary: "Create bug" } },
      { hasUI: true, model: { provider: "piaduct" }, ui: { confirm: async () => (++confirmCalls, false) } },
    );
    assert.equal(declined.block, true);
    assert.match(declined.reason, /declined/i);
    assert.equal(confirmCalls, 3);

    // 4) Automation turn -> fail-closed without calling confirm
    for (const src of ["automation_api", "automation_codex"]) {
      turnCtx.turnSource = src;
      const autoRes = await onToolCall(
        { toolName: "mcp__tracker__create_issue", input: { summary: "Create bug" } },
        { hasUI: true, model: { provider: "piaduct" }, ui: { confirm: async () => (++confirmCalls, true) } },
      );
      assert.equal(autoRes.block, true);
      assert.equal(confirmCalls, 3);
    }

    // 5) Headless (!hasUI) -> fail-closed without calling confirm
    turnCtx.turnSource = "human";
    const headlessRes = await onToolCall(
      { toolName: "bash", input: { command: "echo needs-confirm" } },
      { hasUI: false, model: { provider: "piaduct" }, ui: { confirm: async () => (++confirmCalls, true) } },
    );
    assert.equal(headlessRes.block, true);
    assert.equal(confirmCalls, 3);

    // 6) hardDenyPatterns match -> blocked even with human + hasUI, confirm never called
    const hardRes = await onToolCall(
      { toolName: "bash", input: { command: "run hard-rule" } },
      { hasUI: true, model: { provider: "piaduct" }, ui: { confirm: async () => (++confirmCalls, true) } },
    );
    assert.equal(hardRes.block, true);
    assert.equal(confirmCalls, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("registerPiaductGuardrails supports askBehavior=select with per-run cache, agent_end reset, and onceOnlyPatterns", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-select-test-"));
  try {
    const hookScript = path.join(tmpDir, "hook.mjs");
    fs.writeFileSync(
      hookScript,
      [
        'import fs from "node:fs";',
        'const ev = JSON.parse(fs.readFileSync(0, "utf8"));',
        'const cmd = String(ev.tool_input?.command || "");',
        'if (cmd.includes("git push origin main")) {',
        '  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Правило git-push-main: pushing main requires per-call approval" } }));',
        '} else if (ev.tool_name.startsWith("mcp__tracker")) {',
        '  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Правило tracker-write: writes to tracker" } }));',
        "}",
      ].join("\n"),
    );

    const hooks = [
      {
        command: process.execPath,
        args: [hookScript],
        askBehavior: "select",
        onceOnlyPatterns: ["git-push-main"],
        hardDenyPatterns: ["chbeam-dwh-prod-user"],
      },
    ];

    const handlers = new Map();
    const fakePi = {
      on(ev, fn) {
        handlers.set(ev, fn);
      },
    };
    const turnCtx = { turnSource: "human" };
    const cfg = {
      ...defaultProfileConfig("test", "personal"),
      preToolHooks: hooks,
    };
    registerPiaductGuardrails(fakePi, cfg, turnCtx);

    const onToolCall = handlers.get("tool_call");
    const onAgentEnd = handlers.get("agent_end");
    const onAgentStart = handlers.get("agent_start");
    assert.equal(typeof onToolCall, "function");
    assert.equal(typeof onAgentEnd, "function");
    assert.equal(typeof onAgentStart, "function");

    let selectCalls = 0;
    let confirmCalls = 0;
    let lastSelectOptions = [];

    // 1) Allow once -> asks again on second call
    const ctxAllowOnce = {
      hasUI: true,
      model: { provider: "piaduct" },
      ui: {
        select: async (_title, options) => {
          selectCalls += 1;
          lastSelectOptions = options;
          return "Allow once";
        },
        confirm: async () => (++confirmCalls, true),
      },
    };
    assert.equal(await onToolCall({ toolName: "mcp__tracker__create", input: { i: 1 } }, ctxAllowOnce), undefined);
    assert.equal(selectCalls, 1);
    assert.deepEqual(lastSelectOptions, ["Allow once", "Allow tracker-write for this run", "Deny"]);

    // 2) Allow for this run -> subsequent tracker-write calls skip dialog during same run
    const ctxAllowRun = {
      hasUI: true,
      model: { provider: "piaduct" },
      ui: {
        select: async (_title, options) => {
          selectCalls += 1;
          return options[1];
        },
        confirm: async () => (++confirmCalls, true),
      },
    };
    assert.equal(await onToolCall({ toolName: "mcp__tracker__create", input: { i: 2 } }, ctxAllowRun), undefined);
    assert.equal(selectCalls, 2);
    assert.equal(await onToolCall({ toolName: "mcp__tracker__link", input: { i: 3 } }, ctxAllowRun), undefined);
    assert.equal(selectCalls, 2); // cached for run!

    // 3) onceOnlyPatterns -> always uses confirm (never select, never cached across calls)
    assert.equal(await onToolCall({ toolName: "bash", input: { command: "git push origin main" } }, ctxAllowRun), undefined);
    assert.equal(await onToolCall({ toolName: "bash", input: { command: "git push origin main" } }, ctxAllowRun), undefined);
    assert.equal(confirmCalls, 2);
    assert.equal(selectCalls, 2);

    // 4) agent_end clears run-scoped cache -> prompts again in next run
    await onAgentEnd();
    assert.equal(await onToolCall({ toolName: "mcp__tracker__create", input: { i: 4 } }, ctxAllowOnce), undefined);
    assert.equal(selectCalls, 3);

    // 5) automation_api fails closed without select or confirm even if rule had select mode
    turnCtx.turnSource = "automation_api";
    const blockedAuto = await onToolCall({ toolName: "mcp__tracker__create", input: { i: 5 } }, ctxAllowRun);
    assert.equal(blockedAuto.block, true);
    assert.equal(selectCalls, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("blockLocalMemoryWrites blocks MEMORY.md and memory/*.md mutations while allowing reads and allowlisted files", () => {
  const cfg = {
    ...defaultProfileConfig("test", "corporate"),
    blockLocalMemoryWrites: true,
    allowLocalMemoryFiles: ["weekly-status.md", "memory/shadow-special.md"],
  };

  // Blocked write/edit on MEMORY.md and memory/*.md
  const w1 = evaluateToolCall({
    toolName: "write",
    input: { path: "/tmp/bots/chief/MEMORY.md", content: "hi" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(w1.block, true);
  assert.equal(w1.terminate, false);

  const e1 = evaluateToolCall({
    toolName: "edit",
    input: { path: "memory/active-tracks.md" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(e1.block, true);
  assert.equal(e1.terminate, false);

  // Blocked bash writes
  const b1 = evaluateToolCall({
    toolName: "bash",
    input: { command: "echo '- note' >> MEMORY.md" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(b1.block, true);
  assert.equal(b1.terminate, false);

  const b2 = evaluateToolCall({
    toolName: "bash",
    input: { command: "cat <<'EOF' > /tmp/bot/memory/notes.md\nhello\nEOF" },
    config: cfg,
    denyRules: [],
  });
  assert.equal(b2.block, true);

  // Allowed bash reads
  for (const cmd of ["cat MEMORY.md", "grep -n track memory/notes.md", "head -n 20 /tmp/bot/MEMORY.md"]) {
    const r = evaluateToolCall({ toolName: "bash", input: { command: cmd }, config: cfg, denyRules: [] });
    assert.equal(r.block, false, `Expected read to pass: ${cmd}`);
  }

  // Allowed allowlisted memory files
  for (const p of [
    "/tmp/bots/duty/memory/weekly-status.md",
    "/tmp/bots/eng/memory/shadow-special.md",
  ]) {
    const a = evaluateToolCall({ toolName: "write", input: { path: p }, config: cfg, denyRules: [] });
    assert.equal(a.block, false, `Expected allowlisted file to pass: ${p}`);
  }

  // Multiline read-only command with benign redirections on another segment must pass
  const multiRead = [
    "rg -n -C 5 'foo' '/tmp/bots/chief/memory/journal/2026-12.md'",
    "mycli get '//path/to/table/@' --format json 2>&1 | jq '{owner}' 2>/dev/null || true",
  ].join("\n");
  assert.equal(
    evaluateToolCall({ toolName: "bash", input: { command: multiRead }, config: cfg, denyRules: [] }).block,
    false,
  );
  assert.equal(
    evaluateToolCall({ toolName: "bash", input: { command: "cat MEMORY.md 2>/dev/null" }, config: cfg, denyRules: [] }).block,
    false,
  );
  assert.equal(
    evaluateToolCall({ toolName: "bash", input: { command: "echo 'note' >> memory/journal/2026-12.md" }, config: cfg, denyRules: [] }).block,
    true,
  );
  assert.equal(
    evaluateToolCall({ toolName: "bash", input: { command: "sed -i '' 's/a/b/' MEMORY.md" }, config: cfg, denyRules: [] }).block,
    true,
  );
});

test("runExternalPreToolHooks forwards scratchpad_dir and session_id from environment", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-scratch-test-"));
  try {
    const hookScript = path.join(tmpDir, "hook.mjs");
    const captureFile = path.join(tmpDir, "captured.json");
    fs.writeFileSync(
      hookScript,
      [
        'import fs from "node:fs";',
        'const raw = fs.readFileSync(0, "utf8");',
        `fs.writeFileSync(${JSON.stringify(captureFile)}, raw);`,
      ].join("\n"),
    );

    const res = runExternalPreToolHooks({
      toolName: "bash",
      input: { command: "rm -rf /tmp/scratch/sub" },
      hooks: [{ command: process.execPath, args: [hookScript] }],
      env: {
        ORCA_CHAT_SCRATCH_DIR: "/tmp/scratch",
        ORCA_SESSION_ID: "sess-xyz",
      },
    });
    assert.equal(res.block, false);
    const seen = JSON.parse(fs.readFileSync(captureFile, "utf8"));
    assert.equal(seen.scratchpad_dir, "/tmp/scratch");
    assert.equal(seen.session_id, "sess-xyz");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("registerPiaductGuardrails /approvals toggles session-only shell confirmations via one nativeGuard dialog", async () => {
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
  const turnCtx = { turnSource: "human" };
  const cfg = {
    ...defaultProfileConfig("approvals-demo", "personal"),
    locale: "en",
    nativeGuard: {
      enabled: true,
      askBehavior: "select",
      hardDenyPatterns: ["shred"],
      onceOnlyPatterns: ["git-push-main"],
    },
  };
  registerPiaductGuardrails(fakePi, cfg, turnCtx);

  const onSessionStart = handlers.get("session_start");
  const onToolCall = handlers.get("tool_call");
  const approvalsCmd = commands.get("approvals");
  assert.ok(approvalsCmd);

  const notices = [];
  const statuses = new Map();
  let dialogCount = 0;
  let lastDialogTitle = "";
  let selectAction = "allow-once";
  let confirmResult = true;

  const makeCtx = (overrides = {}) => ({
    hasUI: true,
    mode: "tui",
    isIdle: () => true,
    isProjectTrusted: () => true,
    model: { provider: "piaduct" },
    ui: {
      notify: (msg, level) => notices.push({ msg, level }),
      setStatus: (key, val) => statuses.set(key, val),
      select: async (title, options) => {
        dialogCount += 1;
        lastDialogTitle = title;
        if (selectAction === "allow-run") return options[1];
        if (selectAction === "deny") return options[2];
        return options[0];
      },
      confirm: async (title, message) => {
        dialogCount += 1;
        lastDialogTitle = `${title}\n${message}`;
        return confirmResult;
      },
    },
    ...overrides,
  });

  // 1) Default mode is profile; permitted shell command runs with 0 dialogs
  await approvalsCmd.handler("", makeCtx());
  assert.match(notices.at(-1).msg, /profile/i);
  assert.equal(await onToolCall({ toolName: "bash", input: { command: "ls -la" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 0);

  // 2) Reject mode changes in automation, headless, busy, and untrusted sessions
  turnCtx.turnSource = "automation_api";
  await approvalsCmd.handler("shell", makeCtx());
  assert.equal(notices.at(-1).level, "error");
  turnCtx.turnSource = "human";

  await approvalsCmd.handler("shell", makeCtx({ hasUI: false }));
  assert.equal(notices.at(-1).level, "error");

  await approvalsCmd.handler("shell", makeCtx({ mode: "print" }));
  assert.equal(notices.at(-1).level, "error");

  await approvalsCmd.handler("shell", makeCtx({ isIdle: () => false }));
  assert.equal(notices.at(-1).level, "warning");

  await approvalsCmd.handler("shell", makeCtx({ isProjectTrusted: () => false }));
  assert.equal(notices.at(-1).level, "error");

  assert.equal(await onToolCall({ toolName: "bash", input: { command: "ls -la" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 0, "rejected switches must leave profile mode active");

  // 3) Cache a native rule grant ("rm-recursive"), then switch to shell mode -> cache is cleared
  selectAction = "allow-run";
  assert.equal(await onToolCall({ toolName: "bash", input: { command: "rm -rf /tmp/nonscratch-a" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 1);
  assert.equal(await onToolCall({ toolName: "bash", input: { command: "rm -rf /tmp/nonscratch-a" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 1, "grant cached for run before switch");

  await approvalsCmd.handler("shell", makeCtx());
  assert.equal(statuses.get("piaduct-approvals"), "approvals: shell");

  // 4) Normally permitted bash & powershell prompt once; non-shell tools are unchanged
  selectAction = "allow-once";
  assert.equal(await onToolCall({ toolName: "bash", input: { command: "echo hi" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 2);
  assert.equal(await onToolCall({ toolName: "powershell", input: { command: "Get-Date" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 3);
  assert.equal(await onToolCall({ toolName: "read", input: { path: "README.md" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 3, "non-shell tool must not prompt");

  // 5) Command matching nativeGuard produces EXACTLY ONE dialog preserving native reason & cleared cache
  assert.equal(await onToolCall({ toolName: "bash", input: { command: "rm -rf /tmp/nonscratch-a" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 4, "must prompt once (no duplicate extra dialog) and cache must have been cleared");
  assert.match(lastDialogTitle, /rm-recursive/);

  // 6) Hard denial still blocks with zero dialogs
  const hardBlocked = await onToolCall({ toolName: "bash", input: { command: "shred secret.txt" } }, makeCtx());
  assert.equal(hardBlocked.block, true);
  assert.equal(dialogCount, 4);

  // 7) Switching back to profile clears cached grants, keeps onceOnly/hard-deny strict, and never auto-approves
  selectAction = "allow-run";
  assert.equal(await onToolCall({ toolName: "bash", input: { command: "rm -rf /tmp/nonscratch-b" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 5);
  await approvalsCmd.handler("profile", makeCtx());
  assert.equal(statuses.get("piaduct-approvals"), undefined);
  assert.equal(await onToolCall({ toolName: "bash", input: { command: "echo ok" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 5);

  confirmResult = false;
  const onceOnlyDenied = await onToolCall(
    { toolName: "bash", input: { command: "git push origin main" } },
    makeCtx(),
  );
  assert.equal(onceOnlyDenied.block, true);
  assert.equal(dialogCount, 6);

  selectAction = "deny";
  const nativeAgain = await onToolCall(
    { toolName: "bash", input: { command: "rm -rf /tmp/nonscratch-b" } },
    makeCtx(),
  );
  assert.equal(nativeAgain.block, true);
  assert.equal(dialogCount, 7, "returning to profile must clear cached per-run grants");

  // 8) New session resets temporary shell mode to profile
  await approvalsCmd.handler("shell", makeCtx());
  assert.equal(statuses.get("piaduct-approvals"), "approvals: shell");
  await onSessionStart({}, makeCtx());
  assert.equal(statuses.get("piaduct-approvals"), undefined);
  assert.equal(await onToolCall({ toolName: "bash", input: { command: "echo after-reset" } }, makeCtx()), undefined);
  assert.equal(dialogCount, 7);
});
