// SPDX-License-Identifier: Apache-2.0

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isProviderAllowed, type PiaductProfileConfig } from "../lib/profile-config.ts";
import { discoverLiveSkills } from "./usage-tracker.ts";

export const CURATED_PSTACK_SKILLS: readonly string[] = [
  "architect",
  "how",
  "why",
  "blast-radius",
  "interrogate",
  "no-comments",
  "correct",
  "tdd",
  "create-verification-skill",
  "maintain-verification-skill",
  "swarm",
  "arena",
  "show-me-your-work",
  "setup-pstack",
  "reflect",
];

export function formatRoleMatrix(
  config: PiaductProfileConfig,
  opts?: { activeSkills?: readonly string[] },
): string {
  const managed = config.launcher?.managed === true;
  if (managed) {
    const activeSkills = opts?.activeSkills ?? [];
    const customDesc = config.launcher?.roleDescription;
    if (customDesc) {
      const descLines = Array.isArray(customDesc) ? customDesc : [customDesc];
      return [
        `Piaduct role map (profile: ${config.profileName}, launcher-managed):`,
        ...descLines.map((line) => `  ${line}`),
        `  active skills (${activeSkills.length})                 : ${activeSkills.length ? activeSkills.join(", ") : "none"}`,
      ].join("\n");
    }
  }

  const r = config.router || {};
  const primary = r.primaryProvider || "google-ai-ultra";
  const primaryAllowed =
    primary.startsWith("google") && isProviderAllowed(primary, config).allowed;
  const workerProv = r.workerProvider || "openai-codex";
  const workerSol = r.workerModel || "gpt-6.2-sol";
  const workerTerra = r.workerStructuredModel || "gpt-6.1-terra";
  const workerLuna = r.workerFastModel || "gpt-6-luna";
  const judgeProv = r.judgeProvider || workerProv;
  const judgeAstra = r.judgeModel || "gpt-6.3-astra";

  const orchestrator = primaryAllowed
    ? `${primary}/${r.primaryOrchestratorModel || r.primaryHeavyModel || "gemini-4-neon"}:high`
    : `${workerProv}/${workerSol}:xhigh`;
  const daily = primaryAllowed
    ? `${primary}/${r.primaryDailyModel || "gemini-4-helium"}:high`
    : `${workerProv}/${workerTerra}:high`;
  const executor = `${workerProv}/${workerSol}:high|xhigh`;
  const structured = `${workerProv}/${workerTerra}:high / ${workerLuna}:medium`;
  const judge = `${judgeProv}/${judgeAstra}:high|xhigh (manual /router judge only)`;
  const fast = primaryAllowed
    ? `${primary}/${r.primaryFastModel || "gemini-3.5-flash-lite"}:low | ${r.localProvider || "lmstudio"}/${r.localModel || "qwen3.5-9b"}`
    : `${workerProv}/${workerLuna}:medium | ${r.localProvider || "lmstudio"}/${r.localModel || "qwen3.5-9b"}`;

  const skillsLine = managed
    ? `  active skills (${(opts?.activeSkills ?? []).length})                 : ${(opts?.activeSkills ?? []).length ? (opts?.activeSkills ?? []).join(", ") : "none"}`
    : `  curated pstack skills (${CURATED_PSTACK_SKILLS.length})         : ${CURATED_PSTACK_SKILLS.join(", ")}`;

  return [
    `Piaduct role map (profile: ${config.profileName}${managed ? ", launcher-managed" : ""}):`,
    `  orchestrator / architect / review  : ${orchestrator}`,
    `  daily / google-worker              : ${daily}`,
    `  executor / codex-worker            : ${executor}`,
    `  structured / mid-fast worker       : ${structured}`,
    `  judge / deep-research (manual)     : ${judge}`,
    `  fast / triage / local              : ${fast}`,
    skillsLine,
  ].join("\n");
}

export function registerPiaductPstackRoles(
  pi: ExtensionAPI,
  config: PiaductProfileConfig,
): void {
  if (
    config.launcher?.managed !== true &&
    Array.isArray(config.modules) &&
    !config.modules.includes("software-engineering")
  ) {
    return;
  }
  pi.registerCommand("piaduct-roles", {
    description: "Show Piaduct model-to-role mapping and curated pstack skill subset",
    async handler(_args, ctx) {
      const activeSkills =
        config.launcher?.managed === true ? discoverLiveSkills(pi) : undefined;
      ctx.ui?.notify?.(formatRoleMatrix(config, activeSkills ? { activeSkills } : undefined), "info");
    },
  });
}
