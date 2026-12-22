// SPDX-License-Identifier: Apache-2.0

import type { PiaductProfileConfig } from "../profile-config.ts";

export type HostTurnSource = "human" | "autonomous_wake" | "automation";

export interface HostUnwrapResult {
  text: string;
  hasWakeMarker?: boolean;
  hasAutomationMarker?: boolean;
  strippedHeader?: boolean;
}

export interface HostAdapter {
  readonly id: string;
  isActive(config: PiaductProfileConfig, env?: Record<string, string | undefined>): boolean;
  unwrapPrompt?(raw: string): HostUnwrapResult;
  isUtilityPrompt?(trimmed: string): boolean;
  classifyTurn?(raw: string, unwrapped: HostUnwrapResult): HostTurnSource | undefined;
  getScratchpadDirs?(env: Record<string, string | undefined>): string[];
  getSessionId?(env: Record<string, string | undefined>): string | undefined;
  registerLiveness?(params: {
    profileName: string;
    sessionId?: string;
    sessionFile?: string;
    isActive: () => boolean;
  }): (() => void) | undefined;
}
