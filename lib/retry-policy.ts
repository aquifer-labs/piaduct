// SPDX-License-Identifier: Apache-2.0

export type AssistantErrorClass =
  | "compaction_livelock"
  | "non_retryable"
  | "transient_transport"
  | "provider_stream_failure"
  | "other";

export interface StreamFailureRule {
  pattern: RegExp;
  suffix: string;
  kind: "provider_stream_failure" | "transient_transport";
}

const COMPACTION_LIVELOCK_RE = /\bcompaction_livelock\b/i;

const PROVIDER_QUOTA_EXHAUSTED_RE =
  /reached\s+(?:your\s+)?(?:monthly|daily|today's)\s+.*?(?:allowance|limit)|monthly\s+google\s+ai\s+ultra\s+allowance\s+reached|insufficient_quota|quota\s+exceeded|out\s+of\s+budget|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded|GoUsageLimitError|FreeUsageLimitError/i;

const PROVIDER_RATE_LIMIT_RE = /\b429\b|rate[\s_-]*limit/i;

const HARD_CLIENT_ERROR_RE =
  /\b(?:400|401|403|404|413|422)\b|unauthorized|forbidden|invalid(?:[\s_-]+(?:api|model|request|argument))?|context[\s_-]*(?:length|window)|is\s+not\s+available\s+on\s+the\s+google\s+ai\s+ultra\s+plan|failed\s+to\s+extract\s+accountid\s+from\s+token/i;

const NON_RETRYABLE_ERROR_RE =
  /\b(?:400|401|403|404|413|422|429|529)\b|rate[\s_-]*limit|quota|exhausted|insufficient|unauthorized|forbidden|invalid(?:[\s_-]+(?:api|model|request|argument))?|context[\s_-]*(?:length|window)|overloaded|reached\s+(?:your\s+)?(?:monthly|daily|today's)\s+.*?(?:allowance|limit)|monthly\s+google\s+ai\s+ultra\s+allowance\s+reached|is\s+not\s+available\s+on\s+the\s+google\s+ai\s+ultra\s+plan|insufficient_quota|out\s+of\s+budget|quota\s+exceeded|\bbilling\b|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded|GoUsageLimitError|FreeUsageLimitError|failed\s+to\s+extract\s+accountid\s+from\s+token/i;

const TRANSIENT_TRANSPORT_ERROR_RE =
  /\b1012\b|service restart|websocket\s+(?:stream\s+)?closed|econnreset|etimedout|epipe|econnrefused|socket hang up|other side closed|und_err_socket|fetch failed|connect\s+timeout|und_err_connect_timeout|client network socket disconnected|tls\s+connection|bad gateway|service unavailable|gateway timeout|\b50[234]\b/i;

const GOOGLE_INTERACTIONS_RE =
  /\binteraction ended with status\s+(?:failed|incomplete)\b|\bgoogle stream ended before interaction\.completed\b|^google stream error\b|\bgoogle stream error$/i;

const ALREADY_ANNOTATED_RETRYABLE_RE =
  /provider stopped with:\s*error|stream ended before a terminal response event/i;

/** Terminal stream errors omitted by pi-ai's default RETRYABLE_PROVIDER_ERROR_PATTERN. */
const PROVIDER_STREAM_FAILURE_RULES: readonly StreamFailureRule[] = [
  {
    pattern: /\binteraction ended with status\s+(?:failed|incomplete)\b/i,
    suffix: " (provider stopped with: error)",
    kind: "provider_stream_failure",
  },
  {
    pattern: /\bgoogle stream ended before interaction\.completed\b/i,
    suffix: " (stream ended before a terminal response event)",
    kind: "provider_stream_failure",
  },
  {
    pattern: /^google stream error\b|\bgoogle stream error$/i,
    suffix: " (provider stopped with: error)",
    kind: "provider_stream_failure",
  },
  {
    pattern: /\bopenai responses stream completed with an unfinished tool call\b/i,
    suffix: " (provider stopped with: error)",
    kind: "provider_stream_failure",
  },
  {
    pattern: /\bwebsocket stream closed before response\.completed\b/i,
    suffix: " (stream ended before a terminal response event)",
    kind: "transient_transport",
  },
];

/** Classify assistant error text once across router retry/failover and message annotation. */
export function classifyAssistantError(errorMessage?: string): AssistantErrorClass {
  const msg = (errorMessage || "").trim();
  if (!msg) return "other";
  if (COMPACTION_LIVELOCK_RE.test(msg)) return "compaction_livelock";
  if (NON_RETRYABLE_ERROR_RE.test(msg)) return "non_retryable";
  if (TRANSIENT_TRANSPORT_ERROR_RE.test(msg)) return "transient_transport";
  for (const rule of PROVIDER_STREAM_FAILURE_RULES) {
    if (rule.kind === "provider_stream_failure" && rule.pattern.test(msg)) {
      return "provider_stream_failure";
    }
  }
  return "other";
}

/** True only for transient transport drops (e.g. WebSocket 1012/stream close, ECONNRESET). */
export function isTransientTransportError(errorMessage?: string): boolean {
  return classifyAssistantError(errorMessage) === "transient_transport";
}

/** True for mid-turn provider stream failures that merit immediate cross-provider failover. */
export function isProviderStreamFailure(errorMessage?: string): boolean {
  return classifyAssistantError(errorMessage) === "provider_stream_failure";
}

/** Backward-compatible check for mid-turn Google Interactions stream failures. */
export function isGoogleInteractionsStreamFailure(errorMessage?: string): boolean {
  const msg = (errorMessage || "").trim();
  if (!msg || COMPACTION_LIVELOCK_RE.test(msg) || NON_RETRYABLE_ERROR_RE.test(msg)) return false;
  return GOOGLE_INTERACTIONS_RE.test(msg);
}

/** Suffix-tag missed stream errors idempotently so pi-ai's retry matcher triggers Pi's auto-retry. */
export function annotateRetryableStreamError<
  T extends { role?: string; stopReason?: string; errorMessage?: string },
>(
  message: T | undefined,
): { message: T; kind: "provider_stream_failure" | "transient_transport" } | undefined {
  if (!message || message.role !== "assistant" || message.stopReason !== "error") {
    return undefined;
  }
  const msg = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
  if (!msg || COMPACTION_LIVELOCK_RE.test(msg) || NON_RETRYABLE_ERROR_RE.test(msg)) return undefined;
  if (ALREADY_ANNOTATED_RETRYABLE_RE.test(msg)) return undefined;

  for (const rule of PROVIDER_STREAM_FAILURE_RULES) {
    if (rule.pattern.test(msg)) {
      return {
        message: { ...message, errorMessage: `${msg}${rule.suffix}` },
        kind: rule.kind,
      };
    }
  }
  return undefined;
}

/** Backward-compatible wrapper annotating Google Interactions failures in place. */
export function annotateGoogleInteractionsRetryableError<
  T extends { role?: string; stopReason?: string; errorMessage?: string },
>(message: T | undefined): T | undefined {
  const msg = typeof message?.errorMessage === "string" ? message.errorMessage.trim() : "";
  if (!isGoogleInteractionsStreamFailure(msg)) return undefined;
  return annotateRetryableStreamError(message)?.message;
}

/** Classify quota exhaustion vs transient rate limit for provider cooldown and cross-provider failover. */
export function classifyQuotaFailure(errorMessage?: string): "quota" | "rate_limit" | null {
  const msg = (errorMessage || "").trim();
  if (!msg || COMPACTION_LIVELOCK_RE.test(msg)) return null;
  if (PROVIDER_QUOTA_EXHAUSTED_RE.test(msg)) return "quota";
  if (HARD_CLIENT_ERROR_RE.test(msg)) return null;
  if (PROVIDER_RATE_LIMIT_RE.test(msg)) return "rate_limit";
  return null;
}

/** True when an error signals provider quota exhaustion or rate limiting that warrants failing over to another provider. */
export function isProviderQuotaExhaustedError(errorMessage?: string): boolean {
  return classifyQuotaFailure(errorMessage) !== null;
}

/** Suffix-tag quota/rate-limit errors idempotently so Pi invokes piaduct/auto route(reason="retry") for cross-provider failover. */
export function annotateQuotaFailoverError<
  T extends { role?: string; stopReason?: string; errorMessage?: string },
>(
  message: T | undefined,
): { message: T; kind: "quota" | "rate_limit" } | undefined {
  if (!message || message.role !== "assistant" || message.stopReason !== "error") {
    return undefined;
  }
  const msg = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
  if (!msg || ALREADY_ANNOTATED_RETRYABLE_RE.test(msg)) return undefined;
  const kind = classifyQuotaFailure(msg);
  if (!kind) return undefined;
  return {
    message: { ...message, errorMessage: `${msg} (provider stopped with: error)` },
    kind,
  };
}
