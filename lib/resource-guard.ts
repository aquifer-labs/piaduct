// SPDX-License-Identifier: Apache-2.0

import { createTranslator, resolveLocale } from "./i18n.ts";
import {
  computeAgentTreeRss,
  getActivePlatform,
  GIB,
  MIB,
  type OsMemorySnapshot,
  type OsPressureLevel,
} from "./platform/index.ts";

export { computeAgentTreeRss, GIB, MIB, type OsMemorySnapshot, type OsPressureLevel };

export type ResourceAdmissionMode = "heavy" | "worker";

export interface ResourceAdmissionDecision {
  safe: boolean;
  reason?: string;
  swapMode: string;
  snapshot: OsMemorySnapshot;
}

/** Collect OS-native memory & swap snapshot via the active platform adapter. */
export function collectOsMemorySnapshot(): OsMemorySnapshot {
  return getActivePlatform().collectMemorySnapshot();
}

/**
 * Evaluate OS-native resource admission using VM pressure + agent RSS + active swap-out delta.
 * Static idle swap and XNU WARN (level=2) alone do not block when pressure < 4 (CRITICAL) and `swapoutsDelta === 0`.
 */
export function evaluateResourceAdmission(params: {
  snapshot: OsMemorySnapshot;
  mode?: ResourceAdmissionMode;
  strictWarn?: boolean;
  swapoutsDelta?: number;
  maxAgentRssBytes?: number;
  minAvailablePercent?: number;
}): ResourceAdmissionDecision {
  const {
    snapshot,
    mode = "heavy",
    strictWarn = false,
    swapoutsDelta = 0,
    maxAgentRssBytes = 12 * GIB,
  } = params;

  const defaultMinFree =
    mode === "worker"
      ? 10
      : snapshot.swapUsedBytes > 16 * GIB
        ? 25
        : snapshot.platform === "darwin"
          ? 15
          : 20;
  const minAvailablePercent = params.minAvailablePercent ?? defaultMinFree;

  let swapMode = "below_1g";
  if (snapshot.swapUsedBytes > 16 * GIB) swapMode = "above_16g";
  else if (snapshot.swapUsedBytes > 2 * GIB) swapMode = "idle_2g_16g";
  else if (snapshot.swapUsedBytes > GIB) swapMode = "idle_1g_2g";

  if (snapshot.pressureLevel >= 4 || (strictWarn && snapshot.pressureLevel >= 2)) {
    return { safe: false, reason: "pressure", swapMode, snapshot };
  }
  if (snapshot.availablePercent < minAvailablePercent) {
    return { safe: false, reason: "low_free", swapMode, snapshot };
  }
  if (snapshot.agentRssBytes >= maxAgentRssBytes) {
    return { safe: false, reason: "agent_rss", swapMode, snapshot };
  }
  if (swapoutsDelta > 0) {
    return { safe: false, reason: "active_swapouts", swapMode, snapshot };
  }

  return { safe: true, swapMode, snapshot };
}

/** Format a localized human-readable OS memory & resource status summary. */
export function formatResourceReport(
  decision: ResourceAdmissionDecision,
  locale?: string,
  localeDir?: string,
): string {
  const t = createTranslator(resolveLocale(locale), localeDir);
  const s = decision.snapshot;
  const gib = (b: number) => (b / GIB).toFixed(2);
  const pLabel =
    s.pressureLevel >= 4
      ? t("resources.pressure_critical")
      : s.pressureLevel >= 2
        ? t("resources.pressure_warn")
        : t("resources.pressure_normal");
  const admitLabel = decision.safe
    ? t("resources.admit_ok")
    : t("resources.admit_block", {
        reason: t(`resources.reason.${decision.reason || "pressure"}`),
      });

  const swapPart =
    s.swapSupported === false
      ? `Swap: ${t("resources.unavailable")}`
      : `Swap: ${gib(s.swapUsedBytes)} / ${gib(s.swapTotalBytes)} GiB`;
  const compressorPart =
    s.compressedSupported === false ? undefined : `Compressor: ${gib(s.compressedBytes)} GiB`;
  const rssPart =
    s.agentRssScope === "process"
      ? `Pi process RSS: ${gib(s.agentRssBytes)} GiB (${t("resources.single_process")})`
      : s.agentRssScope === "unavailable"
        ? `Agent tree RSS: ${t("resources.unavailable")}`
        : `Agent tree RSS: ${gib(s.agentRssBytes)} GiB (${s.agentCount} procs)`;

  const detailLine = [swapPart, compressorPart, rssPart].filter(Boolean).join(" | ");

  return [
    `${t("resources.title", { platform: s.platform })}: ${admitLabel}`,
    `RAM: ${s.availablePercent}% available (${gib(s.availableBytes)} / ${gib(s.totalBytes)} GiB) | VM pressure: ${pLabel} (level=${s.pressureLevel})`,
    detailLine,
  ].join("\n");
}
