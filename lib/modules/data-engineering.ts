// SPDX-License-Identifier: Apache-2.0

import type { DomainModule, ModuleSqlExtractContext } from "./types.ts";

const SQL_COMMENTS_AND_STRINGS_RE =
  /(--[^\n]*|\/\*[\s\S]*?\*\/)|'(?:\\.|''|[^'\\])*'|"(?:\\.|""|[^"\\])*"/g;
const SQL_WRITE_RE =
  /\b(?:insert|update|delete|drop|alter|truncate|create|merge|grant|revoke|optimize|attach|detach|rename|kill)\b|\breplace\s+(?:into|table|partition)\b/i;
const SQL_DESTRUCTIVE_RE = /\b(?:drop|truncate|delete|alter|detach|kill)\b/i;
const SQL_OVERWRITE_RE = /\b(?:overwrite)\b|\breplace\s+(?:into|table|partition)\b/i;

export interface SqlWritePolicy {
  sql_read_statements?: readonly string[];
  sql_safe_statements?: readonly string[];
  sql_ask?: "all" | "destructive";
}

/** Detect mutating SQL statements statically; ignores comments, string literals, and read-only queries. */
export function sqlHasWrite(sql: string, ruleset: SqlWritePolicy): boolean {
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

function extractYTsaurusQueryTexts(ctx: ModuleSqlExtractContext): { texts: string[]; unknown: boolean } {
  if (ctx.head !== "yt" || (ctx.pos[0] !== "start-query" && ctx.pos[0] !== "query")) {
    return { texts: [], unknown: false };
  }
  const engines = new Set(["yql", "ql", "chyt", "spyt", "sql"]);
  const dashIdx = ctx.cmd.words.indexOf("--", ctx.headIdx + 1);
  const tail = dashIdx !== -1 ? ctx.cmd.words.slice(dashIdx + 1) : [];
  const named = [...ctx.pos, ...tail];
  const engineIdx = named.findIndex((w, idx) => idx > 0 && engines.has(w));
  const qArg = engineIdx !== -1 ? named[engineIdx + 1] : named[2];
  if (!qArg) return { texts: [], unknown: false };

  if (/^\$\{?\w+\}?$|^\$\(.*\)$/s.test(qArg)) {
    const exp = ctx.expandVar(qArg);
    return exp === null ? { texts: [], unknown: true } : { texts: [exp], unknown: false };
  }
  return { texts: [qArg], unknown: false };
}

/** Data engineering & analytics guards (SQL write detection + open-source ClickHouse / YTsaurus CLI). */
export const dataEngineeringModule: DomainModule = {
  id: "data-engineering",
  description: "Static SQL write analysis and open-source ClickHouse / YTsaurus CLI query guards",
  globalValueOptions: {
    clickhouse: [
      "-q", "--query", "-h", "--host", "--port", "-u", "--user", "--password",
      "-d", "--database", "-f", "--format", "-C", "--config-file", "--queries-file",
    ],
    "clickhouse-client": [
      "-q", "--query", "-h", "--host", "--port", "-u", "--user", "--password",
      "-d", "--database", "-f", "--format", "-C", "--config-file", "--queries-file",
    ],
  },
  sqlReadStatements: [
    "SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "EXISTS",
    "USE", "SET", "CHECK", "WATCH", "VALUES", "PRAGMA", "DECLARE",
    "DEFINE", "END", "COMMIT", "DISCARD", "PROCESS", "REDUCE", "IMPORT",
    "EVALUATE", "DO",
  ],
  sqlSafeStatements: ["SYSTEM FLUSH LOGS"],
  bashRules: [
    {
      id: "clickhouse-client-write-sql",
      command: ["clickhouse"],
      sub: ["client"],
      sql: true,
      why: "writes or changes data/schema in ClickHouse",
    },
    {
      id: "clickhouse-client-binary-write-sql",
      command: ["clickhouse-client"],
      sql: true,
      why: "writes or changes data/schema in ClickHouse",
    },
  ],
  extractSqlTexts: extractYTsaurusQueryTexts,
};
