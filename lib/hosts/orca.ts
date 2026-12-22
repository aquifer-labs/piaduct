// SPDX-License-Identifier: Apache-2.0

import type { PiaductProfileConfig } from "../profile-config.ts";
import type { HostAdapter, HostTurnSource, HostUnwrapResult } from "./types.ts";

const ORCA_WAIT_WAKE_RE =
  /\[Orca:\s*(?:nothing you were waiting for came within \d+ days|the deadline \S+ came before the event you were waiting for|it is \S+,\s*the time you were asked to act at)\b[^\]]*\]/i;
const ORCA_LEADING_BATCH_WAKE_RE = /^\[Orca:\s*\d+\s+messages?\b[^\]]*\]\s*/i;
const ORCA_FIRST_RUN_BLOCK_RE =
  /^\[Orca:\s*you are in your first run\b[^\]]*\]\s*(?:##\s*First run[^\n]*(?:\n+- [^\n]*)+)?\s*/i;
const ORCA_LEADING_HEADER_RE = /^\[Orca:[^\]]+\]\s*(?:<<<[\s\S]*?>>>\s*)?/i;
const ORCA_SOUL_UPDATE_RE = /^\[Your SOUL\.md was updated;[^\]]*\]\s*/i;
const ORCA_AUTOMATION_HEADER_RE = /^\[Orca sent this automation run\.[^\]]*\]\s*/i;
const ORCA_FILE_CHANGE_BLOCK_RE =
  /^\[Your [^\]]+ changed outside this chat[^\]]*\](?:\n+(?:Added|Removed|Changed|Updated):\n<<<[\s\S]*?>>>|\n+(?:New|Changed|Removed|Updated):[^\n]*)*\s*/i;
const ORCA_AGENT_MAIL_ENVELOPE_RE =
  /(?:^|\n)─{4,}\s*From:\s*\S+[^\n]*─{4,}\n[\s\S]*\n\[Agent mail\.\s*Status never wakes:/i;

const ORCA_WAKE_PATTERNS: readonly RegExp[] = [
  /^(?:─{3,}|-{3,})\s*From:\s*\S+/i,
  /^\[Orca:\s*\d+\s+messages?\b/i,
  /^You are working inside Orca,\s*a multi-agent IDE\.\s*You are a dispatched worker\./i,
  /^Orca restarted\.\s*Resume the original unfinished user task\b/i,
  /^Orca:\s*you were just created\./i,
];

const ORCA_LIVENESS_KEY = Symbol.for("@agegr/pi-web/session-liveness/v1");

/** Strip Orca leading context/first-run headers and detect wait/timer/batch wake markers. */
export function unwrapOrcaEnvelope(raw: string): {
  text: string;
  hasOrcaWake: boolean;
  hasOrcaAutomation: boolean;
  strippedHeader: boolean;
} {
  let hasOrcaWake = ORCA_WAIT_WAKE_RE.test(raw) || ORCA_AGENT_MAIL_ENVELOPE_RE.test(raw);
  let hasOrcaAutomation = false;
  let strippedHeader = false;
  let out = (raw || "").trimStart();

  while (/^\[(?:Orca:|Orca sent this automation run\.|Your SOUL\.md was updated;|Your [^\]]+ changed outside this chat)/i.test(out)) {
    if (ORCA_LEADING_BATCH_WAKE_RE.test(out)) {
      hasOrcaWake = true;
      strippedHeader = true;
      out = out.replace(ORCA_LEADING_BATCH_WAKE_RE, "").trimStart();
    } else if (ORCA_FIRST_RUN_BLOCK_RE.test(out)) {
      strippedHeader = true;
      out = out.replace(ORCA_FIRST_RUN_BLOCK_RE, "").trimStart();
    } else if (ORCA_FILE_CHANGE_BLOCK_RE.test(out)) {
      strippedHeader = true;
      out = out.replace(ORCA_FILE_CHANGE_BLOCK_RE, "").trimStart();
    } else if (ORCA_SOUL_UPDATE_RE.test(out)) {
      strippedHeader = true;
      out = out.replace(ORCA_SOUL_UPDATE_RE, "").trimStart();
    } else if (ORCA_AUTOMATION_HEADER_RE.test(out)) {
      hasOrcaAutomation = true;
      strippedHeader = true;
      out = out.replace(ORCA_AUTOMATION_HEADER_RE, "").trimStart();
    } else if (ORCA_LEADING_HEADER_RE.test(out)) {
      strippedHeader = true;
      out = out.replace(ORCA_LEADING_HEADER_RE, "").trimStart();
    } else {
      break;
    }
  }

  return { text: out, hasOrcaWake, hasOrcaAutomation, strippedHeader };
}

export const orcaHostAdapter: HostAdapter = {
  id: "orca",

  isActive(config: PiaductProfileConfig, env: Record<string, string | undefined> = process.env): boolean {
    if (Array.isArray(config.hosts)) {
      return config.hosts.includes("orca");
    }
    return Boolean(env.ORCA_SESSION_ID?.trim() || env.ORCA_CHAT_SCRATCH_DIR?.trim());
  },

  unwrapPrompt(raw: string): HostUnwrapResult {
    const res = unwrapOrcaEnvelope(raw);
    return {
      text: res.text,
      hasWakeMarker: res.hasOrcaWake,
      hasAutomationMarker: res.hasOrcaAutomation,
      strippedHeader: res.strippedHeader,
    };
  },

  classifyTurn(_raw: string, unwrapped: HostUnwrapResult): HostTurnSource | undefined {
    if (unwrapped.hasAutomationMarker) {
      return "automation";
    }
    const trimmed = unwrapped.text.trimStart();
    if (
      unwrapped.hasWakeMarker ||
      (unwrapped.strippedHeader && !trimmed) ||
      (trimmed && ORCA_WAKE_PATTERNS.some((re) => re.test(trimmed)))
    ) {
      return "autonomous_wake";
    }
    return undefined;
  },

  getScratchpadDirs(env: Record<string, string | undefined>): string[] {
    const dir = env.ORCA_CHAT_SCRATCH_DIR?.trim();
    return dir ? [dir] : [];
  },

  getSessionId(env: Record<string, string | undefined>): string | undefined {
    return env.ORCA_SESSION_ID?.trim() || undefined;
  },

  registerLiveness(params) {
    try {
      const reg = (globalThis as any)[ORCA_LIVENESS_KEY];
      if (reg?.version === 1 && typeof reg.register === "function" && params.sessionId) {
        return reg.register({
          name: `piaduct-delegate:${params.profileName}`,
          sessionId: params.sessionId,
          ...(params.sessionFile ? { sessionFile: params.sessionFile } : {}),
          isActive: params.isActive,
        });
      }
    } catch {
      // Ignore outside Orca host
    }
    return undefined;
  },
};
