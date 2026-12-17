// SPDX-License-Identifier: Apache-2.0

import { collectGenericOsMemorySnapshot, type PlatformAdapter } from "./types.ts";

export const win32PlatformAdapter: PlatformAdapter = {
  id: "win32",
  collectMemorySnapshot: () => collectGenericOsMemorySnapshot("win32"),
  scratchpadGlobs: () => [],
  guardRules: () => [
    {
      id: "disk-erase",
      command: ["diskpart"],
      why: "modifies or erases disk partitions",
    },
    {
      id: "mkfs",
      command: ["format", "format.com"],
      why: "formats a disk volume",
    },
    {
      id: "reg-delete",
      command: ["reg"],
      sub: ["delete"],
      why: "deletes Windows Registry keys",
    },
  ],
};

export default win32PlatformAdapter;
