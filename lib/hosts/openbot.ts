// SPDX-License-Identifier: Apache-2.0

import type { PiaductProfileConfig } from "../profile-config.ts";
import type { HostAdapter, HostTurnSource, HostUnwrapResult } from "./types.ts";

export const OPENBOT_GUIDELINE =
  "In OpenBot chats, never finish a turn with an empty assistant text (even for emoji reactions like 👍 or brief acknowledgements). Always return a concise non-empty acknowledgement unless you called an explicit silent-completion tool.";

const OPENBOT_WAKE_PATTERNS: readonly RegExp[] = [
  /^Message from OpenBot teammate\b/i,
  /^Your teammate .+ \(.+\) (?:sent you this (?:request|message)|answered your message|sent another result) through OpenBot\b/i,
  /^Task report from OpenBot:/i,
  /^This message comes from your own chat,\s*which started this task with openbot\.start_task\./i,
  /^This is (?:the result of the request that you sent to an OpenBot channel|a note that you sent to your main chat with openbot\.send_message during your work in an OpenBot channel)/i,
  /^(?:You have (?:one|a new) assignment|Your assignment continues) in (?:a|the same) shared OpenBot channel chat\b/i,
  /^OpenBot note(?:,\s*not (?:(?:a message )?from the (?:user|teammate)|written by this (?:teammate|member))|\s+with openbot\.message_task)\b/i,
  /^OpenBot finish check\b/i,
  /^OpenBot thread title\b/i,
  /^Continue this OpenBot conversation\.\n/i,
];

const OPENBOT_LEADING_TAG_RE = /^<openbot_[a-z_]+>[\s\S]*?<\/openbot_[a-z_]+>\s*/i;
const OPENBOT_BG_WAKE_TAG_RE = /<openbot_(?:background_wake|lost_background_work)>/i;
const OPENBOT_HIDDEN_UTILITY_RE =
  /^(?:OpenBot (?:finish check|thread title)\b|You keep the (?:long-term memory|skills) of the agent in this profile\.)/i;
const OPENBOT_CURRENT_MSG_SEP = "--- current message ---";

const OPENBOT_ROUTINE_START_RE = /^Execute one run of an existing OpenBot routine now\./i;
const OPENBOT_ROUTINE_MANUAL_TEST_RE = /^Run type:\s*manual Test run\b/im;
const OPENBOT_ROUTINE_WAIT_RE = /^An event of an existing OpenBot routine continues a wait\b/i;

function stripLeadingOpenBotTags(text: string): string {
  let out = (text || "").trimStart();
  while (OPENBOT_LEADING_TAG_RE.test(out)) {
    out = out.replace(OPENBOT_LEADING_TAG_RE, "").trimStart();
  }
  return out;
}

/** Strip OpenBot XML context headers and handoff transcript prefixes before turn classification. */
export function unwrapOpenBotEnvelope(raw: string): {
  text: string;
  hasBackgroundWakeTag: boolean;
} {
  const hasBackgroundWakeTag = OPENBOT_BG_WAKE_TAG_RE.test(raw);
  let text = stripLeadingOpenBotTags(raw);
  const sepIdx = text.lastIndexOf(OPENBOT_CURRENT_MSG_SEP);
  if (sepIdx !== -1) {
    text = stripLeadingOpenBotTags(text.slice(sepIdx + OPENBOT_CURRENT_MSG_SEP.length));
  }
  return { text, hasBackgroundWakeTag };
}

/** True when running inside the OpenBot agent process or an openbot-prefixed profile. */
export function isOpenBotRuntime(
  config: PiaductProfileConfig,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (Array.isArray(config.hosts) && !config.hosts.includes("openbot")) {
    return false;
  }
  return env.OPENBOT_AGENT_PROCESS === "1" || config.profileName.startsWith("openbot");
}

export const openbotHostAdapter: HostAdapter = {
  id: "openbot",

  isActive: isOpenBotRuntime,

  unwrapPrompt(raw: string): HostUnwrapResult {
    const res = unwrapOpenBotEnvelope(raw);
    return {
      text: res.text,
      hasWakeMarker: res.hasBackgroundWakeTag,
    };
  },

  isUtilityPrompt(trimmed: string): boolean {
    return Boolean(trimmed && OPENBOT_HIDDEN_UTILITY_RE.test(trimmed));
  },

  classifyTurn(_raw: string, unwrapped: HostUnwrapResult): HostTurnSource | undefined {
    const trimmed = unwrapped.text.trimStart();
    if (trimmed && OPENBOT_ROUTINE_START_RE.test(trimmed)) {
      return OPENBOT_ROUTINE_MANUAL_TEST_RE.test(trimmed.slice(0, 800)) ? "human" : "automation";
    }
    if (trimmed && OPENBOT_ROUTINE_WAIT_RE.test(trimmed)) {
      return "automation";
    }
    if (
      unwrapped.hasWakeMarker ||
      (trimmed && OPENBOT_WAKE_PATTERNS.some((re) => re.test(trimmed)))
    ) {
      return "autonomous_wake";
    }
    return undefined;
  },
};
