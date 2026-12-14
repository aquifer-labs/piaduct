// SPDX-License-Identifier: Apache-2.0

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isProviderAllowed, type PiaductProfileConfig } from "../lib/profile-config.ts";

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

export function formatRoleMatrix(config: PiaductProfileConfig): string {
  const r = config.router || {};
  const primary = r.primaryProvider || "google-ai-ultra";
  const primaryAllowed = isProviderAllowed(primary, config).allowed;
  const architectTarget = primaryAllowed
    ? `${primary}/${r.primaryHeavyModel || "gemini-4-neon"}`
    : `${r.workerProvider || "openai-codex"}/${r.workerModel || "gpt-6.3-astra"}`;
  const workerTarget = `${r.workerProvider || "openai-codex"}/${r.workerModel || "gpt-6.3-astra"}`;
  const fastTarget = primaryAllowed
    ? `${primary}/${r.primaryFastModel || "gemini-3.5-flash-lite"}`
    : `${r.localProvider || "lmstudio"}/${r.localModel || "qwen3.5-9b"}`;

  return [
    `Piaduct role map (profile: ${config.profileName}):`,
    `  architect / reviewer / interrogate : ${architectTarget}`,
    `  worker / executor / tdd / swarm    : ${workerTarget}`,
    `  fast / triage / local              : ${fastTarget}`,
    `  curated pstack skills (${CURATED_PSTACK_SKILLS.length})         : ${CURATED_PSTACK_SKILLS.join(", ")}`,
  ].join("\n");
}

export function registerPiaductPstackRoles(
  pi: ExtensionAPI,
  config: PiaductProfileConfig,
): void {
  pi.registerCommand("piaduct-roles", {
    description: "Show Piaduct model-to-role mapping and curated pstack skill subset",
    async handler(_args, ctx) {
      ctx.ui?.notify?.(formatRoleMatrix(config), "info");
    },
  });
}
