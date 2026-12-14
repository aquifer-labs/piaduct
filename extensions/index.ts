// SPDX-License-Identifier: Apache-2.0

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadProfileConfig } from "../lib/profile-config.ts";
import { registerPiaductBudgetMeter } from "./budget-meter.ts";
import { registerPiaductDelegate } from "./delegate.ts";
import { registerPiaductGuardrails } from "./guardrails.ts";
import { registerPiaductMemoryLifecycle } from "./memory-lifecycle.ts";
import { registerPiaductPstackRoles } from "./pstack-roles.ts";
import { registerPiaductRouter } from "./router.ts";

export default function piaductExtension(pi: ExtensionAPI): void {
  const { config, warnings } = loadProfileConfig();

  if (warnings.length > 0) {
    pi.on("session_start", async (_event, ctx) => {
      for (const w of warnings) {
        ctx.ui?.notify?.(w, "warning");
      }
    });
  }

  registerPiaductRouter(pi, config);
  registerPiaductDelegate(pi, config);
  registerPiaductGuardrails(pi, config);
  registerPiaductBudgetMeter(pi, config);
  registerPiaductMemoryLifecycle(pi, config);
  registerPiaductPstackRoles(pi, config);
}
