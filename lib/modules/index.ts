// SPDX-License-Identifier: Apache-2.0

import { coreModule } from "./core.ts";
import { dataEngineeringModule } from "./data-engineering.ts";
import { softwareEngineeringModule } from "./software-engineering.ts";
import type { DomainModule, DomainModuleId } from "./types.ts";

export type { DomainModule, DomainModuleId, ModuleSqlExtractContext } from "./types.ts";
export { coreModule } from "./core.ts";
export { dataEngineeringModule, sqlHasWrite } from "./data-engineering.ts";
export { softwareEngineeringModule } from "./software-engineering.ts";

const MODULE_REGISTRY = new Map<DomainModuleId, DomainModule>([
  [coreModule.id, coreModule],
  [softwareEngineeringModule.id, softwareEngineeringModule],
  [dataEngineeringModule.id, dataEngineeringModule],
]);

/** Resolve enabled Lego domain modules. Always includes `core`; defaults to `["core", "software-engineering"]`. */
export function resolveDomainModules(
  requestedIds?: readonly DomainModuleId[],
  autoIncludeDataEngineering = false,
): DomainModule[] {
  const orderedIds: DomainModuleId[] = ["core"];
  const baseList: readonly DomainModuleId[] =
    Array.isArray(requestedIds) && requestedIds.length > 0
      ? requestedIds
      : ["core", "software-engineering"];

  for (const id of baseList) {
    if (id !== "core" && !orderedIds.includes(id) && MODULE_REGISTRY.has(id)) {
      orderedIds.push(id);
    }
  }
  if (autoIncludeDataEngineering && !orderedIds.includes("data-engineering")) {
    orderedIds.push("data-engineering");
  }
  return orderedIds.map((id) => MODULE_REGISTRY.get(id)!);
}
