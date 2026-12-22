// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProfileConfig } from "./profile-config.ts";

export interface HarnessSkillEntry {
  name: string;
  path: string;
  isSymlink: boolean;
  target?: string;
  broken: boolean;
}

export interface HarnessSkillInventory {
  harness: string;
  dir: string;
  count: number;
  brokenCount: number;
  highCountWarning: boolean;
  entries: HarnessSkillEntry[];
}

export interface SkillsAuditReport {
  staleThreshold: number;
  harnesses: HarnessSkillInventory[];
  duplicates: Array<{ name: string; harnesses: string[] }>;
}

const STRICT_SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

function scanSkillDir(dir: string): HarnessSkillEntry[] {
  if (!fs.existsSync(dir)) return [];
  const out: HarnessSkillEntry[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue;
    const full = path.join(dir, name);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(full);
    } catch {
      continue;
    }
    const isSymlink = lstat.isSymbolicLink();
    let broken = false;
    let target: string | undefined;
    if (isSymlink) {
      try {
        target = fs.realpathSync(full);
      } catch {
        broken = true;
      }
    } else if (!lstat.isDirectory()) {
      continue;
    }
    out.push({ name, path: full, isSymlink, ...(target ? { target } : {}), broken });
  }
  return out;
}

/** Audit installed skills across Pi profiles and other local agent harnesses without modifying them. */
export function auditHarnessSkills(params?: {
  homeDir?: string;
  piProfilesRoot?: string;
  staleThreshold?: number;
}): SkillsAuditReport {
  const home = params?.homeDir || os.homedir();
  const profilesRoot = params?.piProfilesRoot || path.join(home, ".pi", "profiles");
  const staleThreshold = params?.staleThreshold ?? 25;

  const targets: Array<{ harness: string; dir: string }> = [];
  if (fs.existsSync(profilesRoot)) {
    for (const p of fs.readdirSync(profilesRoot).sort()) {
      if (p.startsWith(".")) continue;
      const skillsDir = path.join(profilesRoot, p, "skills");
      if (fs.existsSync(skillsDir)) {
        targets.push({ harness: `pi:${p}`, dir: skillsDir });
      }
    }
  }
  targets.push(
    { harness: "agents", dir: path.join(home, ".agents", "skills") },
    { harness: "codex", dir: path.join(home, ".codex", "skills") },
    { harness: "claude", dir: path.join(home, ".claude", "skills") },
    { harness: "opencode", dir: path.join(home, ".opencode", "skills") },
    { harness: "antigravity", dir: path.join(home, ".gemini", "config", "skills") },
  );

  const harnesses: HarnessSkillInventory[] = [];
  const seenByName = new Map<string, string[]>();

  for (const t of targets) {
    if (!fs.existsSync(t.dir)) continue;
    const entries = scanSkillDir(t.dir);
    const brokenCount = entries.filter((e) => e.broken).length;
    harnesses.push({
      harness: t.harness,
      dir: t.dir,
      count: entries.length,
      brokenCount,
      highCountWarning: entries.length > staleThreshold,
      entries,
    });
    for (const e of entries) {
      const list = seenByName.get(e.name) || [];
      list.push(t.harness);
      seenByName.set(e.name, list);
    }
  }

  const duplicates = Array.from(seenByName.entries())
    .filter(([, hs]) => hs.length > 1)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([name, hs]) => ({ name, harnesses: hs }));

  return { staleThreshold, harnesses, duplicates };
}

/** Format human-readable HarnessTax skill inventory summary. */
export function formatSkillsAuditReport(report: SkillsAuditReport): string {
  const lines: string[] = [
    `Piaduct Skills Audit (HarnessTax threshold: >${report.staleThreshold} skills per harness):`,
  ];
  for (const h of report.harnesses) {
    const flags: string[] = [];
    if (h.highCountWarning) flags.push("HIGH_BLOAT");
    if (h.brokenCount > 0) flags.push(`broken=${h.brokenCount}`);
    const suffix = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
    lines.push(`  - ${h.harness}: ${h.count} skills (${h.dir})${suffix}`);
  }
  if (report.duplicates.length > 0) {
    lines.push(`Cross-harness duplicates (${report.duplicates.length}):`);
    for (const d of report.duplicates.slice(0, 20)) {
      lines.push(`  - ${d.name}: ${d.harnesses.join(", ")}`);
    }
    if (report.duplicates.length > 20) {
      lines.push(`  ... and ${report.duplicates.length - 20} more`);
    }
  } else {
    lines.push("Cross-harness duplicates: none.");
  }
  return lines.join("\n");
}

/** Materialize curated skills into one Pi profile's `skills/` directory (install-only copy on Windows, symlinks elsewhere). */
export function syncProfileSkills(params: {
  profileDir: string;
  sources: readonly string[];
  allowlist: readonly string[];
  platform?: NodeJS.Platform;
}): {
  linked: string[];
  copied: string[];
  preserved: string[];
  missing: string[];
  skippedInvalid: string[];
} {
  const skillsDest = path.join(params.profileDir, "skills");
  fs.mkdirSync(skillsDest, { recursive: true });
  const platform = params.platform ?? process.platform;

  const linked: string[] = [];
  const copied: string[] = [];
  const preserved: string[] = [];
  const missing: string[] = [];
  const skippedInvalid: string[] = [];

  for (const rawName of params.allowlist) {
    const name = rawName.trim();
    if (!STRICT_SKILL_NAME_RE.test(name)) {
      skippedInvalid.push(name);
      continue;
    }
    let foundSrc: string | undefined;
    for (const srcRoot of params.sources) {
      const candidate = path.join(srcRoot, name);
      if (fs.existsSync(path.join(candidate, "SKILL.md"))) {
        foundSrc = candidate;
        break;
      }
    }
    if (!foundSrc) {
      missing.push(name);
      continue;
    }
    const destPath = path.join(skillsDest, name);
    if (platform === "win32") {
      let exists = false;
      try {
        fs.lstatSync(destPath);
        exists = true;
      } catch {
        // does not exist
      }
      if (exists) {
        preserved.push(name);
        continue;
      }
      fs.cpSync(foundSrc, destPath, { recursive: true });
      copied.push(name);
      linked.push(name);
      continue;
    }
    try {
      const st = fs.lstatSync(destPath);
      if (st.isSymbolicLink() || st.isFile()) {
        fs.unlinkSync(destPath);
      } else {
        preserved.push(name);
        continue; // Do not overwrite non-symlink user directory
      }
    } catch {
      // does not exist
    }
    fs.symlinkSync(foundSrc, destPath);
    linked.push(name);
  }

  return { linked, copied, preserved, missing, skippedInvalid };
}

function main(): void {
  const argv = process.argv.slice(2);
  const sub = argv[0] || "audit";
  if (sub === "-h" || sub === "--help") {
    process.stdout.write(
      "Usage:\n  piaduct skills audit [--json]\n  piaduct skills sync --profile <name> [--json]\n",
    );
    return;
  }

  if (sub === "audit") {
    const asJson = argv.includes("--json");
    const report = auditHarnessSkills();
    process.stdout.write(asJson ? `${JSON.stringify(report, null, 2)}\n` : `${formatSkillsAuditReport(report)}\n`);
    return;
  }

  if (sub === "sync") {
    const idx = argv.indexOf("--profile");
    const profile = idx !== -1 ? argv[idx + 1]?.trim() : process.env.PIADUCT_PROFILE?.trim();
    if (!profile) {
      process.stderr.write("piaduct skills sync: --profile <name> is required\n");
      process.exit(2);
    }
    const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    const cfgPath = process.env.PIADUCT_PROFILE_CONFIG || path.join(xdg, "piaduct", "profiles", `${profile}.json`);
    const { config } = loadProfileConfig({
      ...process.env,
      PIADUCT_PROFILE: profile,
      ...(fs.existsSync(cfgPath) ? { PIADUCT_PROFILE_CONFIG: cfgPath } : {}),
    });
    const profilesRoot = process.env.PIADUCT_PROFILES_ROOT || path.join(os.homedir(), ".pi", "profiles");
    const result = syncProfileSkills({
      profileDir: path.join(profilesRoot, profile),
      sources: config.skills?.sources || [],
      allowlist: config.skills?.allowlist || [],
    });
    process.stdout.write(`${JSON.stringify({ profile, ...result }, null, 2)}\n`);
    return;
  }

  process.stderr.write(`piaduct skills: unknown subcommand '${sub}'\n`);
  process.exit(2);
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
