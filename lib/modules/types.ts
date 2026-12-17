// SPDX-License-Identifier: Apache-2.0

import type { BashGuardRule, ParsedShellCommand } from "../shell-guard.ts";

export type DomainModuleId = "core" | "software-engineering" | "data-engineering";

export interface ModuleSqlExtractContext {
  head: string;
  cmd: ParsedShellCommand;
  headIdx: number;
  pos: string[];
  expandVar: (raw: string) => string | null;
}

export interface DomainModule {
  readonly id: DomainModuleId;
  readonly description: string;
  readonly globalValueOptions?: Record<string, string[]>;
  readonly bashRules?: BashGuardRule[];
  readonly scratchpadGlobs?: string[];
  readonly sqlReadStatements?: string[];
  readonly sqlSafeStatements?: string[];
  extractSqlTexts?(ctx: ModuleSqlExtractContext): { texts: string[]; unknown: boolean };
}
