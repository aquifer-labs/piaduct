// SPDX-License-Identifier: Apache-2.0

const BUILTIN_FILE_OR_SHELL_TOOLS = new Set([
  "bash",
  "powershell",
  "read",
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "grep",
  "find",
  "ls",
  "apply_patch",
  "agent",
  "task",
]);

export interface ExternalToolRef {
  server: string;
  tool: string;
}

/** Parse external tool identifiers (`mcp__<server>__<tool>`, `<server>/<tool>`, or `<server>:<tool>`). */
export function parseExternalToolName(toolName: string): ExternalToolRef | undefined {
  const trimmed = (toolName || "").trim();
  if (!trimmed) return undefined;

  const mcpMatch = /^mcp__([a-zA-Z0-9._-]+)__([a-zA-Z0-9._-]+)$/.exec(trimmed);
  if (mcpMatch) {
    return { server: mcpMatch[1], tool: mcpMatch[2] };
  }

  const sepMatch = /^([a-zA-Z0-9._-]+)[/:]([a-zA-Z0-9._-]+)$/.exec(trimmed);
  if (sepMatch) {
    return { server: sepMatch[1], tool: sepMatch[2] };
  }

  return undefined;
}

/** True for built-in local file/shell/subagent tools rather than external integration tools. */
export function isBuiltinFileOrShellTool(toolName: string): boolean {
  return BUILTIN_FILE_OR_SHELL_TOOLS.has((toolName || "").trim().toLowerCase());
}

/** Expand external tool name variants so hyphen/underscore server names match portable rules uniformly. */
export function expandToolNameCandidates(toolName: string): string[] {
  const normalized = (toolName || "").trim();
  if (!normalized) return [];

  const candidates = new Set<string>([normalized]);
  const ref = parseExternalToolName(normalized);
  if (ref) {
    const hyphen = ref.server.replace(/_/g, "-");
    const under = ref.server.replace(/-/g, "_");
    candidates.add(`mcp__${ref.server}__${ref.tool}`);
    candidates.add(`mcp__${hyphen}__${ref.tool}`);
    candidates.add(`mcp__${under}__${ref.tool}`);
    candidates.add(`${ref.server}/${ref.tool}`);
  }
  return Array.from(candidates);
}
