// SPDX-License-Identifier: Apache-2.0

import type { PiaductProfileConfig } from "../profile-config.ts";
import { openbotHostAdapter } from "./openbot.ts";
import { orcaHostAdapter } from "./orca.ts";
import type { HostAdapter } from "./types.ts";

export type { HostAdapter, HostTurnSource, HostUnwrapResult } from "./types.ts";
export { OPENBOT_GUIDELINE, isOpenBotRuntime, openbotHostAdapter, unwrapOpenBotEnvelope } from "./openbot.ts";
export { orcaHostAdapter, unwrapOrcaEnvelope } from "./orca.ts";

const BUILTIN_HOSTS: readonly HostAdapter[] = [openbotHostAdapter, orcaHostAdapter];

/** Return enabled host adapters for prompt/guard inspection (`hosts: []` disables all host adapters cleanly). */
export function resolveHostAdapters(config?: Pick<PiaductProfileConfig, "hosts">): HostAdapter[] {
  if (config && Array.isArray(config.hosts)) {
    const allow = new Set(config.hosts.map((h) => h.trim().toLowerCase()));
    return BUILTIN_HOSTS.filter((adapter) => allow.has(adapter.id));
  }
  return [...BUILTIN_HOSTS];
}

/** Collect host-provided scratchpad directories when corresponding adapters are enabled. */
export function collectHostScratchpadDirs(
  env: Record<string, string | undefined> = process.env,
  config?: Pick<PiaductProfileConfig, "hosts">,
): string[] {
  const dirs: string[] = [];
  for (const adapter of resolveHostAdapters(config)) {
    if (adapter.getScratchpadDirs) {
      dirs.push(...adapter.getScratchpadDirs(env));
    }
  }
  return dirs;
}

/** Resolve host-provided session ID across enabled adapters. */
export function resolveHostSessionId(
  env: Record<string, string | undefined> = process.env,
  config?: Pick<PiaductProfileConfig, "hosts">,
): string | undefined {
  for (const adapter of resolveHostAdapters(config)) {
    const id = adapter.getSessionId?.(env);
    if (id) return id;
  }
  return undefined;
}
