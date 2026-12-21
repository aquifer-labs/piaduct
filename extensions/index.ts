// SPDX-License-Identifier: Apache-2.0

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadProfileConfig } from "../lib/profile-config.ts";
import { registerPiaductAskUser } from "./ask-user.ts";
import { registerPiaductBudgetMeter } from "./budget-meter.ts";
import { registerPiaductDelegate } from "./delegate.ts";
import { registerPiaductGuardrails } from "./guardrails.ts";
import { registerPiaductOpenBotCompat } from "./openbot-compat.ts";
import { registerPiaductPstackRoles } from "./pstack-roles.ts";
import { registerPiaductRouter, type PiaductTurnContext } from "./router.ts";
import { registerPiaductUsageTracker } from "./usage-tracker.ts";

export default function piaductExtension(pi: ExtensionAPI): void {
  const { config, warnings } = loadProfileConfig();
  const turnCtx: PiaductTurnContext = { turnSource: "human" };

  if (warnings.length > 0) {
    pi.on("session_start", async (_event, ctx) => {
      for (const w of warnings) {
        ctx.ui?.notify?.(w, "warning");
      }
    });
  }

  const usageTracker = registerPiaductUsageTracker(pi, config);
  registerPiaductRouter(pi, config, turnCtx);
  registerPiaductDelegate(pi, config, turnCtx, { onUsage: usageTracker.recordModelUsage });
  registerPiaductGuardrails(pi, config, turnCtx);
  registerPiaductAskUser(pi, config, turnCtx);
  registerPiaductOpenBotCompat(pi, config);
  registerPiaductBudgetMeter(pi, config);
  registerPiaductPstackRoles(pi, config);
}
