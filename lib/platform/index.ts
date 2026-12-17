// SPDX-License-Identifier: Apache-2.0

import type { PlatformAdapter, PlatformId } from "./types.ts";

export {
  collectGenericOsMemorySnapshot,
  computeAgentTreeRss,
  GIB,
  MIB,
  type OsMemorySnapshot,
  type OsPressureLevel,
  type PlatformAdapter,
  type PlatformId,
} from "./types.ts";

function resolvePlatformId(raw: NodeJS.Platform = process.platform): PlatformId {
  if (raw === "darwin") return "darwin";
  if (raw === "win32") return "win32";
  return "linux";
}

/** Dynamically load a single OS platform module without loading unused OS backends. */
export async function loadPlatform(id: PlatformId = resolvePlatformId()): Promise<PlatformAdapter> {
  const mod = (await import(`./${id}.ts`)) as { default: PlatformAdapter };
  return mod.default;
}

// Load only the current OS adapter at module startup.
const activePlatform: PlatformAdapter = await loadPlatform();

/** Return the active OS platform adapter (`darwin`, `linux`, or `win32`). */
export function getActivePlatform(): PlatformAdapter {
  return activePlatform;
}
