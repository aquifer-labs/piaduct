// SPDX-License-Identifier: Apache-2.0

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PiaductProfileConfig } from "../lib/profile-config.ts";

const execFileAsync = promisify(execFile);

export interface ArtesianExecResult {
  ok: boolean;
  stdout: string;
  error?: string;
}

export function buildAnchorSetArgs(params: {
  profileName: string;
  cwd: string;
  modelLabel: string;
  summaryHint: string;
  configPath?: string;
}): string[] {
  const currentTask = [
    `profile=${params.profileName}`,
    `cwd=${params.cwd}`,
    `model=${params.modelLabel}`,
  ].join(" | ");

  const nextStep = params.summaryHint
    ? `Resume from compaction: ${params.summaryHint.slice(0, 220)}`
    : "Resume active task after compaction";

  const args = [
    "memory",
    "anchor",
    "set",
    "--current-task",
    currentTask,
    "--next-step",
    nextStep,
  ];
  if (params.configPath) {
    args.push("--config", params.configPath);
  }
  return args;
}

export async function runArtesianCommand(
  binary: string,
  args: string[],
  timeoutMs = 5000,
): Promise<ArtesianExecResult> {
  try {
    const { stdout } = await execFileAsync(binary, args, {
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      env: process.env,
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function spawnDetachedDream(binary: string): void {
  try {
    const child = spawn(binary, ["dream"], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.unref();
  } catch {
    // Non-fatal fire-and-forget.
  }
}

export function registerPiaductMemoryLifecycle(
  pi: ExtensionAPI,
  config: PiaductProfileConfig,
): void {
  const artesianCfg = config.artesian || {};
  if (artesianCfg.enabled === false) return;

  const binary = artesianCfg.binary || "artesian";
  const anchorOnCompact = artesianCfg.anchorOnCompact !== false;
  const dreamOnCompact = artesianCfg.dreamOnCompact === true;
  const configPath = process.env.ARTESIAN_CONFIG?.trim() || undefined;
  const configArgs = configPath ? ["--config", configPath] : [];

  pi.on("session_before_compact", async (event, ctx) => {
    if (!anchorOnCompact) return;
    const recentText = (event.branchEntries || [])
      .slice(-4)
      .map((e: any) => (typeof e?.message?.content === "string" ? e.message.content : ""))
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

    const args = buildAnchorSetArgs({
      profileName: config.profileName,
      cwd: ctx.cwd,
      modelLabel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown",
      summaryHint: recentText,
      configPath,
    });

    await runArtesianCommand(binary, args, 5000);
    if (dreamOnCompact) {
      spawnDetachedDream(binary);
    }
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!anchorOnCompact) return;
    const res = await runArtesianCommand(
      binary,
      ["memory", "anchor", "recover", "--limit", "6", ...configArgs],
      5000,
    );
    if (res.ok && res.stdout) {
      pi.sendMessage({
        customType: "piaduct-artesian-anchor",
        content: `[Artesian anchor recovered after compaction]\n${res.stdout}`,
        display: false,
      });
      ctx.ui?.notify?.("Artesian anchor recovered after compaction.", "info");
    }
  });

  pi.registerCommand("memory-anchor", {
    description: "Inspect current Artesian session anchor (read-only)",
    async handler(_args, ctx) {
      const res = await runArtesianCommand(binary, ["memory", "anchor", "get", ...configArgs], 5000);
      if (res.ok) {
        ctx.ui?.notify?.(res.stdout || "(empty Artesian anchor)", "info");
      } else {
        ctx.ui?.notify?.(`Artesian anchor check failed: ${res.error}`, "warning");
      }
    },
  });
}
