// SPDX-License-Identifier: Apache-2.0

import { getActivePlatform } from "../platform/index.ts";
import type { DomainModule } from "./types.ts";

/** Core OS-level and scratchpad safety module (always enabled). */
export const coreModule: DomainModule = {
  id: "core",
  description: "Universal filesystem, privilege, and active OS-platform destructive action guards",
  get scratchpadGlobs() {
    return getActivePlatform().scratchpadGlobs();
  },
  get bashRules() {
    return [
      {
        id: "rm-recursive",
        command: ["rm"],
        flags_all: [["-r", "-R", "--recursive"]],
        outside_scratchpad: true,
        why: "recursive delete outside the session scratchpad",
      },
      {
        id: "find-delete",
        command: ["find"],
        flags_any: ["-delete"],
        outside_scratchpad: true,
        why: "find -delete outside the session scratchpad",
      },
      {
        id: "shred",
        command: ["shred", "srm"],
        why: "files wiped beyond recovery",
      },
      {
        id: "sudo",
        launcher: ["sudo"],
        why: "runs command with elevated root privileges",
      },
      {
        id: "kill-by-name",
        command: ["pkill", "killall"],
        why: "terminates multiple processes by pattern",
      },
      {
        id: "crontab-remove",
        command: ["crontab"],
        flags_any: ["-r"],
        why: "deletes user crontab entries",
      },
      {
        id: "dd-to-device",
        command: ["dd"],
        arg_prefix_any: ["of=/dev/"],
        why: "writes raw bytes directly to a block device",
      },
      ...getActivePlatform().guardRules(),
    ];
  },
};
