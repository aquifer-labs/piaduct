// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { orcaHostAdapter } from "../lib/hosts/orca.ts";
import { resolveLocale } from "../lib/i18n.ts";
import type { PiaductProfileConfig } from "../lib/profile-config.ts";
import type { PiaductTurnContext } from "./router.ts";

export interface AskUserOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface AskUserQuestionItem {
  question: string;
  header?: string;
  options: AskUserOption[];
}

export interface AskUserParams {
  questions: AskUserQuestionItem[];
  itemId?: number;
}

export interface AskUserAnswer {
  question: string;
  selected: string | null;
  isOther: boolean;
  cancelled: boolean;
}

export interface AskUserResult {
  answered: boolean;
  mode: "inline" | "async_required";
  answers?: AskUserAnswer[];
  syncedItemId?: number;
  guidance?: string;
}

export type SyncItemDecisionFn = (itemId: number, comment: string) => Promise<boolean>;

function defaultSyncOrcaItemDecision(itemId: number, comment: string): Promise<boolean> {
  const orcaBin = process.env.ORCA_CLI_COMMAND?.trim() || "orca";
  return new Promise((resolve) => {
    try {
      execFile(
        orcaBin,
        ["bot", "item", "comment", String(itemId), "--text", comment],
        { timeout: 5000, encoding: "utf8" },
        (error) => resolve(!error),
      );
    } catch {
      resolve(false);
    }
  });
}

function formatInlineDecisionComment(answers: readonly AskUserAnswer[]): string {
  const lines = answers
    .filter((a) => !a.cancelled)
    .map((a) => {
      const value = a.isOther ? "Other (reply in chat)" : a.selected ?? "";
      return `Inline decision: ${a.question} -> ${value}`;
    });
  return lines.join("\n").slice(0, 600);
}

function getAskLabels(locale?: string): { recommended: string; other: string } {
  const loc = resolveLocale(locale);
  if (loc === "ru") {
    return {
      recommended: "рекомендуется",
      other: "Другое (отвечу в чате)",
    };
  }
  return {
    recommended: "recommended",
    other: "Other (reply in chat)",
  };
}

/** Format structured options into concise clickable labels for `ctx.ui.select`. */
export function formatSelectOptions(
  options: readonly AskUserOption[],
  labels: { recommended: string; other: string },
): { choices: string[]; labelByChoice: Map<string, string>; otherChoice: string } {
  const choices: string[] = [];
  const labelByChoice = new Map<string, string>();
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    const rec = opt.recommended ? ` (${labels.recommended})` : "";
    const desc = opt.description ? ` — ${opt.description}` : "";
    const rendered = `${i + 1}. ${opt.label}${rec}${desc}`;
    choices.push(rendered);
    labelByChoice.set(rendered, opt.label);
  }
  choices.push(labels.other);
  return { choices, labelByChoice, otherChoice: labels.other };
}

/** Execute `ask_user_question` via inline `ctx.ui.select` on human turns, or return async guidance otherwise. */
export async function executeAskUserQuestion(
  params: AskUserParams,
  ctx: Pick<ExtensionContext, "hasUI" | "ui"> | undefined,
  turnCtx: Pick<PiaductTurnContext, "turnSource">,
  locale?: string,
  opts?: { syncItemDecision?: SyncItemDecisionFn; orcaActive?: boolean },
): Promise<AskUserResult> {
  const questions = Array.isArray(params?.questions) ? params.questions.slice(0, 4) : [];
  if (questions.length === 0) {
    return {
      answered: false,
      mode: "async_required",
      guidance: "Provide at least one question with options.",
    };
  }

  const canSelectInline =
    turnCtx.turnSource === "human" &&
    ctx?.hasUI !== false &&
    typeof ctx?.ui?.select === "function";

  if (!canSelectInline) {
    return {
      answered: false,
      mode: "async_required",
      guidance:
        "Inline selection is unavailable on non-human or headless turns. Post the clickable decision card on the item (for example: `orca bot item set <id> --status needs-you --comment '<context>' --ask '<question?>' --option '<label> | <detail>' --recommended 1`) AND post a short 2–3 line chat summary pointing to the clickable Needs you card.",
    };
  }

  const labels = getAskLabels(locale);
  const answers: AskUserAnswer[] = [];
  for (const item of questions) {
    const title = item.header ? `${item.header}: ${item.question}` : item.question;
    const { choices, labelByChoice, otherChoice } = formatSelectOptions(item.options || [], labels);
    const picked = await ctx!.ui!.select!(title, choices);
    if (picked === undefined || picked === null) {
      answers.push({ question: item.question, selected: null, isOther: false, cancelled: true });
    } else if (picked === otherChoice) {
      answers.push({ question: item.question, selected: null, isOther: true, cancelled: false });
    } else {
      answers.push({
        question: item.question,
        selected: labelByChoice.get(picked) ?? picked,
        isOther: false,
        cancelled: false,
      });
    }
  }

  const answered = answers.some((a) => !a.cancelled);
  const rawItemId = params.itemId;
  const itemId =
    typeof rawItemId === "number" && Number.isInteger(rawItemId) && rawItemId > 0
      ? rawItemId
      : undefined;
  let syncedItemId: number | undefined;
  if (answered && itemId && opts?.orcaActive && opts.syncItemDecision) {
    try {
      const ok = await opts.syncItemDecision(itemId, formatInlineDecisionComment(answers));
      if (ok) syncedItemId = itemId;
    } catch {
      // Fail-open: never block inline user decision flow if host comment sync fails.
    }
  }

  return {
    answered,
    mode: "inline",
    answers,
    ...(syncedItemId !== undefined ? { syncedItemId } : {}),
  };
}

/** Register native `ask_user_question` tool for inline clickable choices in Pi-compatible hosts (e.g. Orca). */
export function registerPiaductAskUser(
  pi: ExtensionAPI,
  config: PiaductProfileConfig,
  turnCtx: PiaductTurnContext,
): void {
  if (typeof pi.registerTool !== "function") return;
  if (process.env.PIADUCT_SUBAGENT === "1") return;

  pi.registerTool({
    name: "ask_user_question",
    label: "Ask user",
    description:
      "Show clickable inline choice cards directly in chat during interactive human turns (`ctx.ui.select`). " +
      "On unattended/autonomous turns, returns `mode: \"async_required\"` so you fall back to the host's async gate (e.g. Orca `needs-you --ask`).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["questions"],
      properties: {
        itemId: {
          type: "integer",
          minimum: 1,
          description:
            "Optional host item/ticket ID (e.g. Orca item number) to append the chosen decision as an audit comment after inline selection.",
        },
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["question", "options"],
            properties: {
              question: { type: "string", minLength: 1 },
              header: { type: "string" },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 5,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["label"],
                  properties: {
                    label: { type: "string", minLength: 1 },
                    description: { type: "string" },
                    recommended: { type: "boolean" },
                  },
                },
              },
            },
          },
        },
      },
    } as any,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await executeAskUserQuestion(
        params as AskUserParams,
        ctx,
        turnCtx,
        config.locale,
        {
          orcaActive: orcaHostAdapter.isActive(config),
          syncItemDecision: defaultSyncOrcaItemDecision,
        },
      );
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });
}
