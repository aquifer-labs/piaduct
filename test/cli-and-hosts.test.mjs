// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyTurnSource } from "../extensions/router.ts";
import { evaluateExternalHookPayload } from "../lib/guard-cli.ts";
import { collectHostScratchpadDirs, resolveHostAdapters } from "../lib/hosts/index.ts";
import { getActivePlatform } from "../lib/platform/index.ts";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import { loadGuardRuleset } from "../lib/shell-guard.ts";
import { auditHarnessSkills, formatSkillsAuditReport, syncProfileSkills } from "../lib/skills-audit.ts";
import { expandToolNameCandidates, isBuiltinFileOrShellTool, parseExternalToolName } from "../lib/tool-name.ts";

test("tool-name helpers parse and normalize external tool names uniformly", () => {
  assert.deepEqual(parseExternalToolName("mcp__ch-prod__run_query"), { server: "ch-prod", tool: "run_query" });
  assert.deepEqual(parseExternalToolName("ch_prod/run_query"), { server: "ch_prod", tool: "run_query" });
  assert.equal(isBuiltinFileOrShellTool("Bash"), true);
  assert.equal(isBuiltinFileOrShellTool("analytics/run_query"), false);
  const cands = expandToolNameCandidates("ch_prod/run_query");
  assert.ok(cands.includes("mcp__ch-prod__run_query"));
  assert.ok(cands.includes("mcp__ch_prod__run_query"));
});

test("host adapters support standalone (hosts: []) and explicit Orca selection", () => {
  const standalone = { ...defaultProfileConfig("standalone", "personal"), hosts: [] };
  assert.equal(resolveHostAdapters(standalone).length, 0);
  assert.deepEqual(collectHostScratchpadDirs({ ORCA_CHAT_SCRATCH_DIR: "/tmp/s" }, standalone), []);
  assert.equal(classifyTurnSource("Orca: you were just created.", {}, standalone), "human");

  const orcaOnly = { ...defaultProfileConfig("orca-bot", "personal"), hosts: ["orca"] };
  assert.deepEqual(
    resolveHostAdapters(orcaOnly).map((a) => a.id),
    ["orca"],
  );
  assert.deepEqual(collectHostScratchpadDirs({ ORCA_CHAT_SCRATCH_DIR: "/tmp/s" }, orcaOnly), ["/tmp/s"]);
  assert.equal(classifyTurnSource("Orca: you were just created.", {}, orcaOnly), "autonomous_wake");
});

test("guard-cli evaluates Claude ask vs Codex deny and fails closed on invalid JSON", () => {
  const cfg = { ...defaultProfileConfig("demo", "personal"), locale: "en" };

  const safe = evaluateExternalHookPayload({
    rawStdin: JSON.stringify({
      tool_name: "mcp__clickhouse_analytics__run_query",
      tool_input: { query: "SELECT database, name FROM system.tables LIMIT 5" },
    }),
    harness: "codex",
    config: cfg,
  });
  assert.deepEqual(safe, {});

  const claudeAsk = evaluateExternalHookPayload({
    rawStdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /tmp/nonscratch-x" } }),
    harness: "claude",
    config: cfg,
  });
  assert.equal(claudeAsk.hookSpecificOutput?.permissionDecision, "ask");

  const codexDeny = evaluateExternalHookPayload({
    rawStdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /tmp/nonscratch-x" } }),
    harness: "codex",
    config: cfg,
  });
  assert.equal(codexDeny.hookSpecificOutput?.permissionDecision, "deny");

  const badJson = evaluateExternalHookPayload({
    rawStdin: "{broken",
    harness: "claude",
    config: cfg,
  });
  assert.equal(badJson.hookSpecificOutput?.permissionDecision, "deny");
});

test("skills-audit inventories harnesses and syncProfileSkills symlinks allowlist cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-skills-"));
  try {
    const src = path.join(tmp, "src-skills");
    fs.mkdirSync(path.join(src, "alpha"), { recursive: true });
    fs.writeFileSync(path.join(src, "alpha", "SKILL.md"), "# alpha\n");
    fs.mkdirSync(path.join(src, "Bad Name"), { recursive: true });

    const profileDir = path.join(tmp, ".pi", "profiles", "demo");
    const syncRes = syncProfileSkills({
      profileDir,
      sources: [src],
      allowlist: ["alpha", "missing-one", "Bad Name"],
    });
    assert.deepEqual(syncRes.linked, ["alpha"]);
    assert.deepEqual(syncRes.missing, ["missing-one"]);
    assert.deepEqual(syncRes.skippedInvalid, ["Bad Name"]);

    fs.mkdirSync(path.join(tmp, ".agents", "skills", "alpha"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".agents", "skills", "extra"), { recursive: true });
    const report = auditHarnessSkills({ homeDir: tmp, staleThreshold: 1 });
    const agents = report.harnesses.find((h) => h.harness === "agents");
    assert.equal(agents?.count, 2);
    assert.equal(agents?.highCountWarning, true);
    assert.ok(report.duplicates.some((d) => d.name === "alpha"));
    assert.match(formatSkillsAuditReport(report), /HIGH_BLOAT/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("domain modules compose core, software-engineering, and data-engineering independently per active OS", () => {
  const expectedOs = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
  assert.equal(getActivePlatform().id, expectedOs);

  const coreOnly = loadGuardRuleset([], process.env, undefined, ["core"]).ruleset;
  assert.deepEqual(coreOnly.activeModules, ["core"]);
  assert.ok(coreOnly.bash.some((r) => r.id === "rm-recursive"));
  assert.equal(coreOnly.bash.some((r) => r.id === "git-push-main"), false);
  assert.equal(coreOnly.bash.some((r) => r.id === "clickhouse-client-write-sql"), false);

  const seOnly = loadGuardRuleset([], process.env, undefined, ["core", "software-engineering"]).ruleset;
  assert.ok(seOnly.bash.some((r) => r.id === "git-push-main"));
  assert.equal(seOnly.bash.some((r) => r.id === "clickhouse-client-write-sql"), false);

  const deOnly = loadGuardRuleset([], process.env, undefined, ["core", "data-engineering"]).ruleset;
  assert.equal(deOnly.bash.some((r) => r.id === "git-push-main"), false);
  assert.ok(deOnly.bash.some((r) => r.id === "clickhouse-client-write-sql"));
});
