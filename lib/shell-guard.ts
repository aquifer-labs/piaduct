// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTranslator, type TranslateFn } from "./i18n.ts";
import {
  expandEnvAndHome,
  type NativeGuardConfig,
  type PiaductProfileConfig,
} from "./profile-config.ts";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RULES_PATH = path.resolve(MODULE_DIR, "default-guard-rules.json");

export interface BashGuardRule {
  id: string;
  command?: string[];
  launcher?: string[];
  sub?: string[];
  sub2?: string[];
  sub_not?: string[];
  sub_regex?: string;
  flags_any?: string[];
  flags_all?: string[][];
  option_values_any?: Record<string, string[]>;
  arg_prefix_any?: string[];
  outside_scratchpad?: boolean;
  push_tags?: boolean;
  push_to_branches?: string[];
  push_url_regex?: string;
  require_user?: string[];
  sql?: boolean;
  sql_after_dashdash_with?: string;
  repo_name_any?: string[];
  why: string;
}

export interface McpGuardWhen {
  field?: string;
  equals?: unknown;
  default?: unknown;
  not_in?: string[];
  matches?: string;
  ignore?: string;
}

export interface McpGuardRule {
  id: string;
  tool: string;
  sql_field?: string;
  when?: McpGuardWhen;
  why: string;
}

export interface GuardRuleset {
  decision: "ask" | "deny";
  unknown_sql_decision: "ask" | "deny";
  sql_ask: "all" | "destructive";
  global_value_options: Record<string, string[]>;
  help_commands: string[];
  scratchpad_globs: string[];
  sql_read_statements: string[];
  sql_safe_statements: string[];
  tool_scripts: string[];
  launchers: string[];
  launcher_options_end: string[];
  bash: BashGuardRule[];
  mcp: McpGuardRule[];
}

export interface ParsedShellCommand {
  words: string[];
  quotedWords: boolean[];
  redirs: Array<{ op: string; target: string }>;
  pipeFrom?: ParsedShellCommand;
}

export interface NativeGuardVerdict {
  block: boolean;
  action: "allow" | "ask" | "deny";
  ruleKey?: string;
  reason?: string;
  askMode?: "block" | "confirm" | "select" | "allow";
  onceOnly?: boolean;
  hookToolName?: string;
}

const RESERVED_SHELL_WORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "in",
  "do",
  "done",
  "while",
  "until",
  "case",
  "esac",
  "select",
  "time",
  "!",
  "{",
  "}",
  "[[",
  "]]",
]);

const BASE_LAUNCHERS = new Set([
  "env",
  "command",
  "builtin",
  "nohup",
  "nice",
  "ionice",
  "stdbuf",
  "timeout",
  "time",
  "xargs",
  "sudo",
  "exec",
  "arch",
]);

const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/** Translate Python inline-flag syntax `(?i:...)` / `(?i)` into JS RegExp safely. */
export function compilePortableRegex(raw: string, baseFlags = ""): RegExp | undefined {
  if (!raw) return undefined;
  let pattern = raw;
  let flags = baseFlags;
  if (pattern.includes("(?i:")) {
    if (!flags.includes("i")) flags += "i";
    pattern = pattern.replace(/\(\?i:/g, "(?:");
  }
  if (/^\(\?[imsx]+\)/.test(pattern)) {
    const m = /^\(\?([imsx]+)\)/.exec(pattern);
    if (m) {
      for (const ch of m[1]) {
        if ((ch === "i" || ch === "m" || ch === "s") && !flags.includes(ch)) {
          flags += ch;
        }
      }
      pattern = pattern.slice(m[0].length);
    }
  }
  try {
    return new RegExp(pattern, flags);
  } catch {
    return undefined;
  }
}

function mergeById<T extends { id: string }>(baseList: readonly T[], overlayList: readonly T[]): T[] {
  const byId = new Map<string, T>();
  const order: string[] = [];
  for (const item of baseList) {
    if (!item?.id) continue;
    if (!byId.has(item.id)) order.push(item.id);
    byId.set(item.id, item);
  }
  for (const item of overlayList) {
    if (!item?.id) continue;
    if (!byId.has(item.id)) order.push(item.id);
    byId.set(item.id, item);
  }
  return order.map((id) => byId.get(id)!);
}

/** Load built-in portable guard rules merged with any configured external rule files. */
export function loadGuardRuleset(
  rulesFiles: readonly string[] | undefined,
  env: Record<string, string | undefined> = process.env,
  nativeCfg?: NativeGuardConfig,
): { ruleset: GuardRuleset; warnings: string[] } {
  const warnings: string[] = [];
  let base: GuardRuleset;
  try {
    base = JSON.parse(fs.readFileSync(DEFAULT_RULES_PATH, "utf8")) as GuardRuleset;
  } catch (err) {
    throw new Error(
      `Cannot read built-in guard rules: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let current: GuardRuleset = {
    decision: base.decision || "ask",
    unknown_sql_decision: base.unknown_sql_decision || "deny",
    sql_ask: base.sql_ask || "all",
    global_value_options: { ...(base.global_value_options || {}) },
    help_commands: [...(base.help_commands || [])],
    scratchpad_globs: [...(base.scratchpad_globs || [])],
    sql_read_statements: [...(base.sql_read_statements || [])],
    sql_safe_statements: [...(base.sql_safe_statements || [])],
    tool_scripts: [...(base.tool_scripts || [])],
    launchers: [...(base.launchers || [])],
    launcher_options_end: [...(base.launcher_options_end || [])],
    bash: [...(base.bash || [])],
    mcp: [...(base.mcp || [])],
  };

  for (const rawFile of rulesFiles || []) {
    const { value: resolved, missingVars } = expandEnvAndHome(rawFile, env);
    if (missingVars.length > 0 || !resolved || !fs.existsSync(resolved)) {
      continue;
    }
    try {
      const overlay = JSON.parse(fs.readFileSync(resolved, "utf8")) as Partial<GuardRuleset>;
      if (overlay.decision === "ask" || overlay.decision === "deny") {
        current.decision = overlay.decision;
      }
      if (overlay.unknown_sql_decision === "ask" || overlay.unknown_sql_decision === "deny") {
        current.unknown_sql_decision = overlay.unknown_sql_decision;
      }
      if (overlay.sql_ask === "all" || overlay.sql_ask === "destructive") {
        current.sql_ask = overlay.sql_ask;
      }
      if (overlay.global_value_options && typeof overlay.global_value_options === "object") {
        current.global_value_options = {
          ...current.global_value_options,
          ...overlay.global_value_options,
        };
      }
      for (const arrKey of [
        "help_commands",
        "scratchpad_globs",
        "sql_read_statements",
        "sql_safe_statements",
        "tool_scripts",
        "launchers",
        "launcher_options_end",
      ] as const) {
        if (Array.isArray(overlay[arrKey])) {
          current[arrKey] = Array.from(new Set([...current[arrKey], ...(overlay[arrKey] as string[])]));
        }
      }
      if (Array.isArray(overlay.bash)) {
        current.bash = mergeById(current.bash, overlay.bash);
      }
      if (Array.isArray(overlay.mcp)) {
        current.mcp = mergeById(current.mcp, overlay.mcp);
      }
    } catch (err) {
      warnings.push(
        `Invalid guard rules overlay ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (nativeCfg?.unknownSqlDecision) {
    current.unknown_sql_decision = nativeCfg.unknownSqlDecision;
  }
  if (nativeCfg?.sqlAskMode) {
    current.sql_ask = nativeCfg.sqlAskMode;
  }

  return { ruleset: current, warnings };
}

/**
 * Strip POSIX backslash-newline continuations (`\\\n`) outside single quotes and replace heredoc
 * bodies with placeholders so line continuations never corrupt shell tokenization.
 */
function preprocessShellText(raw: string): {
  text: string;
  heredocs: Map<string, string>;
} {
  const heredocs = new Map<string, string>();
  const unfoldedLines: string[] = [];
  const rawLines = raw.split(/\r?\n/);

  // 1. Fold heredocs first while preserving exact line boundaries outside heredoc bodies.
  const heredocStartRe = /<<(-?)\s*(?:(['"])([A-Za-z_][A-Za-z0-9_.-]*)\2|([A-Za-z_][A-Za-z0-9_.-]*))/;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const m = heredocStartRe.exec(line);
    if (m && !isInsideQuotesAt(line, m.index)) {
      const stripTabs = m[1] === "-";
      const delim = m[3] || m[4];
      const key = `__PIADUCT_HEREDOC_${heredocs.size}__`;
      const body: string[] = [];
      let j = i + 1;
      while (j < rawLines.length) {
        const candidate = stripTabs ? rawLines[j].replace(/^\t+/, "") : rawLines[j];
        if (candidate.trim() === delim) break;
        body.push(rawLines[j]);
        j += 1;
      }
      heredocs.set(key, body.join("\n"));
      unfoldedLines.push(`${line.slice(0, m.index)}<< ${key}${line.slice(m.index + m[0].length)}`);
      i = j;
    } else {
      unfoldedLines.push(line);
    }
  }

  // 2. Join POSIX backslash-newline continuations outside single quotes cleanly (`&& \\\n` -> `&& `).
  const joined = unfoldedLines.join("\n");
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < joined.length; i += 1) {
    const ch = joined[i];
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && joined[i + 1] === "\n") {
      // POSIX line continuation outside single quotes is completely removed.
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < joined.length) {
      out += ch + joined[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    }
    out += ch;
  }

  return { text: out, heredocs };
}

function isInsideQuotesAt(line: string, targetIdx: number): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < targetIdx && i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === "\\" && i + 1 < line.length) {
      i += 1;
    } else if (ch === '"' || ch === "'") {
      quote = quote === ch ? null : (quote ?? ch);
    } else if (ch === "#" && (i === 0 || /[\s;&|()<>]/.test(line[i - 1]))) {
      return true;
    }
  }
  return quote !== null;
}

interface ShellToken {
  value: string;
  op: boolean;
  quoted: boolean;
}

/** Tokenize preprocessed shell text respecting single/double quotes, escapes, comments, $(), and operators. */
function tokenizeShell(text: string): { tokens: ShellToken[]; subshells: string[] } {
  const tokens: ShellToken[] = [];
  const subshells: string[] = [];
  let cur = "";
  let hasCur = false;
  let curQuoted = false;
  let quote: "'" | '"' | null = null;

  const flush = () => {
    if (hasCur) {
      tokens.push({ value: cur, op: false, quoted: curQuoted });
      cur = "";
      hasCur = false;
      curQuoted = false;
    }
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        hasCur = true;
        curQuoted = true;
      } else {
        cur += ch;
        hasCur = true;
        curQuoted = true;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        hasCur = true;
        curQuoted = true;
      } else if (ch === "\\" && i + 1 < text.length) {
        const nxt = text[i + 1];
        cur += ['"', "\\", "$", "`"].includes(nxt) ? nxt : `\\${nxt}`;
        hasCur = true;
        curQuoted = true;
        i += 1;
      } else if (ch === "$" && text[i + 1] === "(") {
        const { inner, endIdx } = readBalancedParen(text, i + 2);
        subshells.push(inner);
        cur += `$(${inner})`;
        hasCur = true;
        curQuoted = true;
        i = endIdx;
      } else if (ch === "`") {
        const endTick = readBacktick(text, i + 1);
        const inner = text.slice(i + 1, endTick);
        subshells.push(inner);
        cur += `\`${inner}\``;
        hasCur = true;
        curQuoted = true;
        i = endTick;
      } else {
        cur += ch;
        hasCur = true;
        curQuoted = true;
      }
      continue;
    }

    // Outside quotes
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasCur = true;
      curQuoted = true;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      cur += text[i + 1];
      hasCur = true;
      curQuoted = true;
      i += 1;
      continue;
    }
    if (ch === "#" && !hasCur) {
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length && text[i] === "\n") {
        tokens.push({ value: "\n", op: true, quoted: false });
      }
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      const { inner, endIdx } = readBalancedParen(text, i + 2);
      subshells.push(inner);
      cur += `$(${inner})`;
      hasCur = true;
      i = endIdx;
      continue;
    }
    if (ch === "`") {
      const endTick = readBacktick(text, i + 1);
      const inner = text.slice(i + 1, endTick);
      subshells.push(inner);
      cur += `\`${inner}\``;
      hasCur = true;
      i = endTick;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flush();
      continue;
    }
    if (ch === "\n" || ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || ch === "<" || ch === ">") {
      flush();
      const two = text.slice(i, i + 2);
      const three = text.slice(i, i + 3);
      if (three === "<<<") {
        tokens.push({ value: "<<<", op: true, quoted: false });
        i += 2;
      } else if (["&&", "||", ";;", ">>", "<<", "|&", "&>", "<(", ">("].includes(two)) {
        if (two === "<(" || two === ">(") {
          const { inner, endIdx } = readBalancedParen(text, i + 2);
          subshells.push(inner);
          tokens.push({ value: `${two}${inner})`, op: false, quoted: false });
          i = endIdx;
        } else {
          tokens.push({ value: two, op: true, quoted: false });
          i += 1;
        }
      } else {
        tokens.push({ value: ch, op: true, quoted: false });
      }
      continue;
    }

    cur += ch;
    hasCur = true;
  }

  flush();
  return { tokens, subshells };
}

function readBalancedParen(text: string, start: number): { inner: string; endIdx: number } {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  let i = start;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === "\\" && i + 1 < text.length) {
      i += 1;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return { inner: text.slice(start, i), endIdx: i };
      }
    }
  }
  return { inner: text.slice(start), endIdx: text.length - 1 };
}

function readBacktick(text: string, start: number): number {
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (text[i] === "`") return i;
  }
  return text.length - 1;
}

/** Parse preprocessed shell command into simple commands plus recursively parsed subshells. */
export function parseShellCommands(raw: string): {
  commands: ParsedShellCommand[];
  heredocs: Map<string, string>;
  rawHeads: Set<string>;
} {
  const { text, heredocs } = preprocessShellText(raw);
  const commands: ParsedShellCommand[] = [];
  const rawHeads = new Set<string>();

  const parseSegmentText = (segText: string) => {
    const { tokens, subshells } = tokenizeShell(segText);
    for (const sub of subshells) {
      parseSegmentText(sub);
    }

    let cur: ParsedShellCommand = { words: [], quotedWords: [], redirs: [] };
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.op) {
        if (["<", "<<", "<<<", ">", ">>", "&>"].includes(tok.value)) {
          const nxt = tokens[i + 1];
          if (nxt && !nxt.op) {
            const resolvedTarget = tok.value === "<<" ? heredocs.get(nxt.value) ?? nxt.value : nxt.value;
            cur.redirs.push({ op: tok.value, target: resolvedTarget });
            i += 1;
          }
          continue;
        }
        if (cur.words.length > 0 || cur.redirs.length > 0) {
          commands.push(cur);
          const piped = tok.value === "|" || tok.value === "|&" ? cur : undefined;
          cur = { words: [], quotedWords: [], redirs: [], ...(piped ? { pipeFrom: piped } : {}) };
        } else {
          cur = { words: [], quotedWords: [], redirs: [] };
        }
        continue;
      }
      cur.words.push(tok.value);
      cur.quotedWords.push(tok.quoted);
    }
    if (cur.words.length > 0 || cur.redirs.length > 0) {
      commands.push(cur);
    }
  };

  parseSegmentText(text);

  // Extract raw command heads independently outside quotes/comments as fail-closed safety net.
  const blanked = blankQuotesAndComments(text);
  for (const seg of blanked.split(/\$\(|[;&|()`\n]/)) {
    const words = seg.trim().split(/\s+/).filter(Boolean);
    const idx = findCommandHeadIndex(words);
    if (idx < words.length) {
      rawHeads.add(path.posix.basename(words[idx]));
    }
  }

  return { commands, heredocs, rawHeads };
}

function blankQuotesAndComments(text: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        out += "Q";
      }
    } else if (quote === '"') {
      if (ch === "\\" && i + 1 < text.length) {
        i += 1;
      } else if (ch === '"') {
        quote = null;
        out += "Q";
      }
    } else if (ch === "\\" && i + 1 < text.length) {
      out += ch + text[i + 1];
      i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /[\s;&|()<>]/.test(text[i - 1]))) {
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) out += "\n";
    } else {
      out += ch;
    }
  }
  return out;
}

function findCommandHeadIndex(
  words: readonly string[],
  ruleset?: Pick<GuardRuleset, "launchers" | "launcher_options_end">,
): number {
  const launchers = new Set([...BASE_LAUNCHERS, ...(ruleset?.launchers || [])]);
  const dashDashLaunchers = new Set(["xargs", ...(ruleset?.launcher_options_end || [])]);

  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (
      RESERVED_SHELL_WORDS.has(w) ||
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) ||
      (i > 0 && (w.startsWith("-") || /^\d+(?:\.\d+)?[smhd]?$/.test(w)))
    ) {
      i += 1;
      continue;
    }
    const b = path.posix.basename(w);
    if (b === "command" && (words[i + 1] === "-v" || words[i + 1] === "-V")) {
      return words.length;
    }
    if (launchers.has(b) && i + 1 < words.length) {
      i += 1;
      if (dashDashLaunchers.has(b)) {
        while (i < words.length && words[i] !== "--") i += 1;
        i += 1;
      }
      continue;
    }
    return i;
  }
  return words.length;
}

function splitCommandArgs(
  head: string,
  args: readonly string[],
  ruleset: GuardRuleset,
): { pos: string[]; opts: Set<string>; values: Record<string, string> } {
  const takes = new Set(ruleset.global_value_options[head] || []);
  const pos: string[] = [];
  const opts = new Set<string>();
  const values: Record<string, string> = {};

  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (word === "--") break;
    if (!word.startsWith("-") || word === "-") {
      pos.push(word);
      continue;
    }
    const eqIdx = word.indexOf("=");
    const name = eqIdx === -1 ? word : word.slice(0, eqIdx);
    opts.add(name);
    if (!name.startsWith("--") && name.length > 2) {
      for (const ch of name.slice(1)) {
        opts.add(`-${ch}`);
      }
    }
    if (eqIdx !== -1) {
      values[name] = word.slice(eqIdx + 1);
    } else if (takes.has(name) && i + 1 < args.length) {
      values[name] = args[i + 1];
      i += 1;
    }
  }

  return { pos, opts, values };
}

function resolveLexicalRealpath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function collectScratchRoots(
  ruleset: GuardRuleset,
  env: Record<string, string | undefined>,
  extraDirs: readonly string[] = [],
): string[] {
  const roots: string[] = [];
  for (const cand of [
    env.ORCA_CHAT_SCRATCH_DIR,
    env.PIADUCT_SCRATCHPAD_DIR,
    ...extraDirs,
  ]) {
    const trimmed = cand?.trim();
    if (trimmed) {
      roots.push(resolveLexicalRealpath(expandEnvAndHome(trimmed, env).value));
    }
  }
  const sessionId = env.ORCA_SESSION_ID?.trim() || "";
  if (/^[A-Za-z0-9-]+$/.test(sessionId) && typeof process.getuid === "function") {
    const uid = String(process.getuid());
    for (const rawGlob of ruleset.scratchpad_globs || []) {
      const filled = rawGlob.replace(/\{uid\}/g, uid).replace(/\{session_id\}/g, sessionId);
      // Fast non-glob wildcard expansion for trailing `*` segments (`tmp/claude-502/*/<sess>`).
      const starIdx = filled.indexOf("*");
      if (starIdx === -1) {
        if (fs.existsSync(filled)) roots.push(resolveLexicalRealpath(filled));
      } else {
        const prefix = path.dirname(filled.slice(0, starIdx));
        const suffix = filled.slice(starIdx + 1).replace(/^\/+/, "");
        try {
          for (const sub of fs.readdirSync(prefix)) {
            const full = path.join(prefix, sub, suffix);
            if (fs.existsSync(full)) roots.push(resolveLexicalRealpath(full));
          }
        } catch {
          // ignore unreadable parent dir
        }
      }
    }
  }
  return Array.from(new Set(roots));
}

function expandShellVars(
  rawValue: string,
  vars: ReadonlyMap<string, string>,
  env: Record<string, string | undefined>,
): string | null {
  let unresolved = false;
  const expanded = rawValue.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, k1, k2) => {
    const key = k1 || k2;
    if (vars.has(key)) return vars.get(key)!;
    const ev = env[key];
    if (ev !== undefined && ev !== "") return ev;
    unresolved = true;
    return "";
  });
  if (unresolved || /\$\(|`/.test(expanded)) return null;
  if (expanded.startsWith("~/")) {
    return path.join(env.HOME || path.dirname("~"), expanded.slice(2));
  }
  return expanded;
}

function isPathOutsideScratchpad(
  rawArg: string,
  vars: ReadonlyMap<string, string>,
  roots: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
): boolean {
  const expanded = expandShellVars(rawArg, vars, env);
  if (expanded === null) return true;
  if (!expanded) return false;
  let cleaned = expanded;
  const wild = /[*?\[]/.exec(cleaned);
  if (wild) {
    cleaned = path.dirname(cleaned.slice(0, wild.index)) || ".";
  }
  const abs = path.isAbsolute(cleaned) ? cleaned : path.join(cwd || "/", cleaned);
  const real = resolveLexicalRealpath(abs);
  return !roots.some((root) => real === root || real.startsWith(`${root}${path.sep}`));
}

const SQL_COMMENTS_AND_STRINGS_RE =
  /(--[^\n]*|\/\*[\s\S]*?\*\/)|'(?:\\.|''|[^'\\])*'|"(?:\\.|""|[^"\\])*"/g;
const SQL_WRITE_RE =
  /\b(?:insert|update|delete|drop|alter|truncate|create|replace|merge|grant|revoke|optimize|attach|detach|rename|kill|system)\b/i;
const SQL_DESTRUCTIVE_RE =
  /\b(?:drop|truncate|delete|alter|detach|kill|system)\b/i;
const SQL_OVERWRITE_RE = /\b(?:overwrite|replace)\b/i;

/** Detect mutating SQL statements statically; ignores comments, string literals, and read-only queries. */
export function sqlHasWrite(sql: string, ruleset: Pick<GuardRuleset, "sql_read_statements" | "sql_safe_statements" | "sql_ask">): boolean {
  const stripped = sql
    .replace(SQL_COMMENTS_AND_STRINGS_RE, (_m, isComment) => (isComment ? " " : "''"))
    .replace(/\s+/g, " ");
  const reads = new Set((ruleset.sql_read_statements || []).map((s) => s.toUpperCase()));
  const safe = new Set((ruleset.sql_safe_statements || []).map((s) => s.toUpperCase()));
  const lenient = ruleset.sql_ask === "destructive";
  const tempTables = new Set<string>();

  for (const rawStmt of stripped.split(";")) {
    const stmt = rawStmt.trim();
    if (!stmt || safe.has(stmt.toUpperCase()) || /^insert\s+(?:into|overwrite)\s+@/i.test(stmt)) {
      continue;
    }

    const madeTemp = /^create\s+temporary\s+table\s+(?:if\s+not\s+exists\s+)?([A-Za-z_]\w*)(?!\s*\.)/i.exec(stmt);
    const fillTemp = /^insert\s+into\s+([A-Za-z_]\w*)(?!\s*\.)/i.exec(stmt);
    const dropTemp = /^drop\s+temporary\s+table\s+(?:if\s+exists\s+)?([A-Za-z_]\w*)(?:\s+sync|\s+no\s+delay)?$/i.exec(stmt);
    const engines = [...stmt.matchAll(/\bengine\s*=?\s*([A-Za-z_]\w*)/gi)].map((m) => m[1].toLowerCase());
    if (madeTemp && engines.every((e) => e === "memory")) {
      tempTables.add(madeTemp[1]);
      continue;
    }
    if (fillTemp && tempTables.has(fillTemp[1])) continue;
    if (dropTemp && tempTables.has(dropTemp[1])) {
      tempTables.delete(dropTemp[1]);
      continue;
    }

    const headMatch = /^[\s(]*([A-Za-z$][A-Za-z0-9_$]*)/.exec(stmt);
    const headWord = headMatch ? headMatch[1].toUpperCase() : "";
    if (["EXPLAIN", "SHOW", "DESCRIBE", "DESC", "EXISTS"].includes(headWord)) {
      continue;
    }

    const hasWriteKeyword = lenient
      ? SQL_DESTRUCTIVE_RE.test(stmt) || (SQL_OVERWRITE_RE.test(stmt) && /\binsert\s+into\s+(?!@)/i.test(stmt))
      : SQL_WRITE_RE.test(stmt);

    if ((headWord && !headWord.startsWith("$") && !reads.has(headWord)) || hasWriteKeyword) {
      return true;
    }
  }
  return false;
}

function collectSqlTexts(
  rule: BashGuardRule,
  cmd: ParsedShellCommand,
  headIdx: number,
  pos: string[],
  vars: ReadonlyMap<string, string>,
  cwd: string,
  env: Record<string, string | undefined>,
): { texts: string[]; unknown: boolean } {
  const words = cmd.words;
  const found: string[] = [];
  let unknown = false;

  for (let i = headIdx + 1; i < words.length; i += 1) {
    const w = words[i];
    if ((w === "--query" || w === "-q") && i + 1 < words.length) {
      const val = words[i + 1];
      if (/^\$\{?\w+\}?$|^\$\(.*\)$/s.test(val)) {
        const exp = expandShellVars(val, vars, env);
        if (exp === null) unknown = true;
        else found.push(exp);
      } else {
        found.push(val);
      }
    } else if (w.startsWith("--query=")) {
      const val = w.slice("--query=".length);
      const exp = /^\$\{?\w+\}?$|^\$\(.*\)$/s.test(val) ? expandShellVars(val, vars, env) : val;
      if (exp === null) unknown = true;
      else found.push(exp);
    } else if (w === "--queries-file" && i + 1 < words.length || w.startsWith("--queries-file=")) {
      const rawPath = w.includes("=") ? w.slice(w.indexOf("=") + 1) : words[i + 1];
      const exp = expandShellVars(rawPath, vars, env);
      if (!exp) {
        unknown = true;
      } else {
        try {
          found.push(fs.readFileSync(path.resolve(cwd, exp), "utf8"));
        } catch {
          unknown = true;
        }
      }
    }
  }

  const head = path.posix.basename(words[headIdx]);
  if (head === "yt" && (pos[0] === "start-query" || pos[0] === "query")) {
    const engines = new Set(["yql", "ql", "chyt", "spyt", "sql"]);
    const dashIdx = words.indexOf("--", headIdx + 1);
    const tail = dashIdx !== -1 ? words.slice(dashIdx + 1) : [];
    const named = [...pos, ...tail];
    const engineIdx = named.findIndex((w, idx) => idx > 0 && engines.has(w));
    const qArg = engineIdx !== -1 ? named[engineIdx + 1] : named[2];
    if (qArg) {
      if (/^\$\{?\w+\}?$|^\$\(.*\)$/s.test(qArg)) {
        const exp = expandShellVars(qArg, vars, env);
        if (exp === null) unknown = true;
        else found.push(exp);
      } else {
        found.push(qArg);
      }
    }
  }

  if (rule.sql_after_dashdash_with && words.includes(rule.sql_after_dashdash_with) && words.includes("--")) {
    const dash = words.indexOf("--");
    for (const w of words.slice(dash + 1)) {
      if (!w.startsWith("-")) found.push(w);
    }
  }

  const hasGiven = found.some((t) => t.trim().length > 0) || unknown;
  if (!hasGiven) {
    for (const r of cmd.redirs) {
      if (r.op === "<<" || r.op === "<<<") {
        found.push(r.target);
      } else if (r.op === "<") {
        const exp = expandShellVars(r.target, vars, env);
        if (!exp) unknown = true;
        else {
          try {
            found.push(fs.readFileSync(path.resolve(cwd, exp), "utf8"));
          } catch {
            unknown = true;
          }
        }
      }
    }
    if (cmd.pipeFrom && cmd.pipeFrom.words.length > 0) {
      const pHead = path.posix.basename(cmd.pipeFrom.words[findCommandHeadIndex(cmd.pipeFrom.words)] || "");
      if ((pHead === "echo" || pHead === "printf") && cmd.pipeFrom.words.length > 1) {
        found.push(cmd.pipeFrom.words.slice(1).join(" "));
      } else if (pHead === "cat" && cmd.pipeFrom.words.length === 2 && !cmd.pipeFrom.words[1].startsWith("-")) {
        try {
          found.push(fs.readFileSync(path.resolve(cwd, cmd.pipeFrom.words[1]), "utf8"));
        } catch {
          unknown = true;
        }
      } else {
        unknown = true;
      }
    }
  }

  return { texts: found.filter((t) => t.trim().length > 0), unknown };
}

function inspectGitPush(
  words: readonly string[],
  headIdx: number,
  ruleset: GuardRuleset,
  cwd: string,
): { dests: Set<string>; specs: string[]; tags: boolean; url: string; repo: string } {
  const gitTakes = new Set(ruleset.global_value_options.git || []);
  let repoDir = cwd;
  let k = headIdx + 1;
  while (k < words.length && words[k] !== "push") {
    const w = words[k];
    const eq = w.indexOf("=");
    const name = eq === -1 ? w : w.slice(0, eq);
    const val = eq === -1 ? words[k + 1] || "" : w.slice(eq + 1);
    if (gitTakes.has(name)) {
      if (name === "-C" && val) repoDir = path.resolve(repoDir, val);
      if (eq === -1) k += 1;
    }
    k += 1;
  }

  const pushTakes = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"]);
  let tags = false;
  const pos: string[] = [];
  for (let i = k + 1; i < words.length; i += 1) {
    const w = words[i];
    if (w === "--tags" || w === "--follow-tags" || w === "--mirror") tags = true;
    if (w === "--all") pos.push("*");
    if (w.startsWith("-")) {
      const name = w.split("=")[0];
      if (!w.includes("=") && pushTakes.has(name)) i += 1;
      continue;
    }
    pos.push(w);
  }

  const remote = pos[0] || "origin";
  const specs = pos.slice(1);
  const dests = new Set<string>();
  if (specs.includes("*")) dests.add("*");
  for (const s of specs) {
    const target = s.includes(":") ? s.split(":").slice(1).join(":") : s;
    const clean = target.replace(/^refs\/heads\//, "").replace(/^\+/, "");
    if (clean) dests.add(clean);
  }
  if (specs.length === 0) {
    // Unknown destination branch (`git push` / `git push origin` without refspec): inspect current branch if available.
    try {
      const br = execFileSync("git", ["-C", repoDir, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
        timeout: 1500,
      }).trim();
      if (br && br !== "HEAD") dests.add(br);
    } catch {
      dests.add("?");
    }
  }

  let url = remote.includes("://") || remote.startsWith("git@") ? remote : "";
  if (!url) {
    try {
      url = execFileSync("git", ["-C", repoDir, "config", "--get", `remote.${remote}.url`], {
        encoding: "utf8",
        timeout: 1500,
      }).trim();
    } catch {
      url = "";
    }
  }

  return { dests, specs, tags, url, repo: repoDir };
}

function matchesBashRule(
  rule: BashGuardRule,
  cmd: ParsedShellCommand,
  headIdx: number,
  ruleset: GuardRuleset,
  vars: ReadonlyMap<string, string>,
  roots: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
): "match" | "unknown_sql" | false {
  const words = cmd.words;
  if (rule.launcher) {
    return words.slice(0, headIdx).some((w) => rule.launcher!.includes(path.posix.basename(w)))
      ? "match"
      : false;
  }
  if (headIdx >= words.length) return false;
  const head = path.posix.basename(words[headIdx]);
  if (!rule.command?.includes(head)) return false;

  const afterHead = words.slice(headIdx + 1);
  const dashIdx = afterHead.indexOf("--");
  const preDash = dashIdx === -1 ? afterHead : afterHead.slice(0, dashIdx);
  if ((ruleset.help_commands || []).includes(head) && preDash.includes("--help")) {
    return false;
  }

  const { pos, opts, values } = splitCommandArgs(head, afterHead, ruleset);
  if (rule.sub || rule.sub_regex) {
    const first = pos[0] || "";
    const subOk = rule.sub?.includes(first) || false;
    const regexOk = rule.sub_regex ? compilePortableRegex(rule.sub_regex)?.test(first) || false : false;
    if (!subOk && !regexOk) return false;
  }
  if (rule.sub_not && pos[0] && rule.sub_not.includes(pos[0])) return false;
  if (rule.sub2 && (!pos[1] || !rule.sub2.includes(pos[1]))) return false;
  if (rule.flags_any && !rule.flags_any.some((f) => opts.has(f))) return false;
  if (rule.flags_all && rule.flags_all.some((grp) => !grp.some((f) => opts.has(f)))) return false;

  const push = head === "git" && pos[0] === "push" ? inspectGitPush(words, headIdx, ruleset, cwd) : null;
  if (rule.arg_prefix_any) {
    const checkArgs = push ? push.specs : pos.length > 1 ? pos.slice(1) : pos;
    if (!checkArgs.some((p) => rule.arg_prefix_any!.some((pref) => p.startsWith(pref)))) return false;
  }
  if (rule.require_user) {
    let userVal = values["-u"] ?? values["--user"];
    if (userVal === undefined) {
      for (let idx = 0; idx < afterHead.length; idx += 1) {
        const w = afterHead[idx];
        if (w === "--") break;
        if ((w === "-u" || w === "--user") && idx + 1 < afterHead.length) {
          userVal = afterHead[idx + 1];
          break;
        }
        if (w.startsWith("--user=")) {
          userVal = w.slice("--user=".length);
          break;
        }
        if (w.startsWith("-u=")) {
          userVal = w.slice("-u=".length);
          break;
        }
      }
    }
    if (userVal && rule.require_user.includes(userVal)) return false;
  }
  if (rule.option_values_any) {
    const matchedOpt = Object.entries(rule.option_values_any).some(([opt, wanted]) => {
      const actual = values[opt];
      return actual !== undefined && wanted.includes(actual);
    });
    if (!matchedOpt) return false;
  }
  if (rule.push_url_regex) {
    const urlRe = compilePortableRegex(rule.push_url_regex);
    if (!push || !urlRe || !urlRe.test(push.url)) return false;
  }
  if (rule.repo_name_any) {
    const repoTarget = resolveLexicalRealpath(
      path.resolve(cwd || "/", expandShellVars(values["-C"] || ".", vars, env) || "."),
    );
    const hitRepo = rule.repo_name_any.some(
      (n) => repoTarget.includes(n) || (push && `${push.repo} ${push.url}`.includes(n)),
    );
    if (!hitRepo) return false;
  }
  if (rule.push_to_branches) {
    if (!push) return false;
    const wanted = new Set([...rule.push_to_branches, "*", "?"]);
    if (![...push.dests].some((d) => wanted.has(d))) return false;
  }
  if (rule.push_tags && !(push && push.tags)) return false;

  if (rule.outside_scratchpad) {
    let paths: string[] = [];
    if (head === "find") {
      for (const w of afterHead) {
        if (w.startsWith("-") || w === "(" || w === "!") break;
        paths.push(w);
      }
      if (paths.length === 0) paths = ["."];
    } else {
      paths = pos;
    }
    if (!paths.some((p) => isPathOutsideScratchpad(p, vars, roots, cwd, env))) return false;
  }

  if (rule.sql) {
    const { texts, unknown } = collectSqlTexts(rule, cmd, headIdx, pos, vars, cwd, env);
    if (!texts.some((t) => sqlHasWrite(t, ruleset))) {
      return unknown ? "unknown_sql" : false;
    }
  }

  return "match";
}

function getNestedField(obj: Record<string, unknown>, dottedField: string): unknown {
  let cur: unknown = obj;
  for (const seg of dottedField.split(".")) {
    if (cur && typeof cur === "object" && seg in cur) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

function collectAllStrings(val: unknown, out: string[] = []): string[] {
  if (typeof val === "string") {
    out.push(val);
  } else if (Array.isArray(val)) {
    for (const item of val) collectAllStrings(item, out);
  } else if (val && typeof val === "object") {
    for (const v of Object.values(val)) collectAllStrings(v, out);
  }
  return out;
}

function matchesMcpWhen(when: McpGuardWhen, input: Record<string, unknown>): boolean {
  if (when.field) {
    const raw = getNestedField(input, when.field);
    const val = raw === undefined && "default" in when ? when.default : raw;
    if ("equals" in when) return val === when.equals;
    if (when.not_in) return typeof val !== "string" || !when.not_in.includes(val);
    return false;
  }
  if (when.matches) {
    const wanted = compilePortableRegex(when.matches);
    if (!wanted) return true;
    const cut = when.ignore ? compilePortableRegex(when.ignore, "g") : undefined;
    const texts = collectAllStrings(input).map((s) => (cut ? s.replace(cut, (m) => (m ? " " : "")) : s));
    return texts.some((s) => wanted.test(s));
  }
  return true;
}

function formatRuleReason(ruleId: string, defaultWhy: string, t: TranslateFn): string {
  const key = `rule.${ruleId}`;
  const localized = t(key);
  return localized !== key ? localized : defaultWhy;
}

/**
 * Evaluate bash / MCP / terminal calls purely in-process using loaded guard rules + i18n locale.
 * Supports multi-line commands (`&& \`, heredocs, quotes), scratchpad containment, SQL read/write
 * inspection, and git push remote/branch guards without spawning Python subprocesses.
 */
export function evaluateNativeGuard(params: {
  toolName: string;
  input: Record<string, unknown>;
  config: PiaductProfileConfig;
  ruleset: GuardRuleset;
  cwd?: string;
  env?: Record<string, string | undefined>;
}): NativeGuardVerdict {
  const { toolName, input, config, ruleset } = params;
  const env = params.env || process.env;
  const cwd = params.cwd || process.cwd();
  const nativeCfg = config.nativeGuard;
  const askMode = nativeCfg?.askBehavior ?? "select";
  const locale = config.locale || "en";
  const t = createTranslator(locale, config.localeDir);

  const normalizedTool = toolName === "bash" || toolName === "powershell" ? "Bash" : toolName;
  let matchedId: string | undefined;
  let matchedWhy: string | undefined;
  let matchedWhat = normalizedTool;
  let isUnknownSql = false;

  if (normalizedTool === "Bash") {
    const command = typeof input.command === "string" ? input.command : "";
    if (!command.trim()) return { block: false, action: "allow" };

    const roots = collectScratchRoots(ruleset, env, nativeCfg?.extraScratchpadDirs);
    const { commands, rawHeads } = parseShellCommands(command);
    const parsedHeads = new Set<string>();
    const vars = new Map<string, string>();

    for (const cmd of commands) {
      // Track simple shell variable assignments (`d=...` or `d=$(mktemp -d "$base/...")`).
      for (const w of cmd.words) {
        const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(w);
        if (!assign) break;
        const [, varName, rawVal] = assign;
        const mk = /^\$\(mktemp\s+(?:-[dtq]+\s+)*(?:"([^"]+)"|'([^']+)'|([^\s)]+))/.exec(rawVal);
        if (mk) {
          const tplRaw = mk[1] ?? mk[2] ?? mk[3] ?? "";
          const tpl = expandShellVars(tplRaw, vars, env);
          if (tpl) vars.set(varName, tpl.replace(/X+$/, "mktemp"));
        } else {
          const exp = expandShellVars(rawVal, vars, env);
          if (exp !== null) vars.set(varName, exp);
        }
      }

      const headIdx = findCommandHeadIndex(cmd.words, ruleset);
      if (headIdx >= cmd.words.length) continue;
      const head = path.posix.basename(cmd.words[headIdx]);
      parsedHeads.add(head);

      // Inspect inline shell sub-invocations (`bash -c '...'`, `sh -c '...'`).
      if (SHELL_WRAPPERS.has(head)) {
        const cIdx = cmd.words.indexOf("-c", headIdx + 1);
        if (cIdx !== -1 && cmd.words[cIdx + 1]) {
          const nested = evaluateNativeGuard({
            toolName: "bash",
            input: { command: cmd.words[cIdx + 1] },
            config,
            ruleset,
            cwd,
            env,
          });
          if (nested.block) return nested;
        }
      }

      for (const rule of ruleset.bash) {
        const hit = matchesBashRule(rule, cmd, headIdx, ruleset, vars, roots, cwd, env);
        if (hit) {
          matchedId = rule.id;
          matchedWhy = formatRuleReason(rule.id, rule.why, t);
          matchedWhat = cmd.words.slice(headIdx).join(" ").slice(0, 200);
          isUnknownSql = hit === "unknown_sql";
          break;
        }
      }
      if (matchedId) break;
    }

    if (!matchedId) {
      const watched = new Set<string>(["codex"]);
      for (const r of ruleset.bash) {
        for (const h of [...(r.command || []), ...(r.launcher || [])]) watched.add(h);
      }
      const missed = [...rawHeads].filter((h) => watched.has(h) && !parsedHeads.has(h)).sort();
      if (missed.length > 0) {
        matchedId = "unparsed-command";
        matchedWhy = t("guard.unparsed_command", { heads: missed.join(", ") });
        matchedWhat = command.slice(0, 200);
      }
    }
  } else if (normalizedTool.startsWith("mcp__")) {
    // Support Pi/Codex server names normalized with underscores against hyphenated rule regexes.
    const splitIdx = normalizedTool.indexOf("__", 5);
    const toolCandidates = [normalizedTool];
    if (splitIdx !== -1) {
      const serverName = normalizedTool.slice(5, splitIdx);
      const toolSuffix = normalizedTool.slice(splitIdx + 2);
      const altHyphen = `mcp__${serverName.replace(/_/g, "-")}__${toolSuffix}`;
      const altUnder = `mcp__${serverName.replace(/-/g, "_")}__${toolSuffix}`;
      if (!toolCandidates.includes(altHyphen)) toolCandidates.push(altHyphen);
      if (!toolCandidates.includes(altUnder)) toolCandidates.push(altUnder);
    }
    for (const rule of ruleset.mcp) {
      const re = compilePortableRegex(rule.tool);
      if (!re || !toolCandidates.some((cand) => re.test(cand))) continue;
      if (rule.when && !matchesMcpWhen(rule.when, input)) continue;
      if (rule.sql_field) {
        const q = getNestedField(input, rule.sql_field);
        if (typeof q === "string" && !sqlHasWrite(q, ruleset)) continue;
      }
      matchedId = rule.id;
      matchedWhy = formatRuleReason(rule.id, rule.why, t);
      matchedWhat = normalizedTool;
      break;
    }
  }

  if (!matchedId) {
    return { block: false, action: "allow" };
  }

  const hardDeny = nativeCfg?.hardDenyPatterns || [];
  const isHardDeny =
    hardDeny.some((p) => matchedId === p || matchedId?.includes(p) || matchedWhy?.includes(p)) ||
    (isUnknownSql && ruleset.unknown_sql_decision === "deny");

  const summary = t("guard.approve_summary", {
    rule: matchedId,
    why: matchedWhy || matchedId,
    what: matchedWhat,
  });

  if (isHardDeny) {
    return {
      block: true,
      action: "deny",
      ruleKey: matchedId,
      reason: isUnknownSql ? t("guard.unknown_sql") : summary,
      hookToolName: normalizedTool,
    };
  }

  if (askMode === "allow") {
    return { block: false, action: "allow" };
  }

  const onceOnlyList = nativeCfg?.onceOnlyPatterns || [];
  const onceOnly = onceOnlyList.some((p) => matchedId === p || matchedId?.includes(p));

  if (askMode === "block") {
    return {
      block: true,
      action: "deny",
      ruleKey: matchedId,
      reason: summary,
      hookToolName: normalizedTool,
    };
  }

  return {
    block: true,
    action: "ask",
    ruleKey: matchedId,
    reason: t("guard.approve_body", {
      tool: normalizedTool,
      rule: matchedId,
      why: matchedWhy || matchedId,
      what: matchedWhat,
    }),
    askMode,
    onceOnly,
    hookToolName: normalizedTool,
  };
}
