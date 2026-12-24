// SPDX-License-Identifier: Apache-2.0

export type EvidenceGrade = "present" | "partial" | "missing" | "inconclusive";

export interface EvidenceRevision {
  head: string;
  worktreeDigest: string;
}

export interface EvidencePacket {
  rationale?: { problem?: string; decision?: string };
  scope?: { changes?: string; boundaries?: string };
  validation?: { command?: string; result?: string };
  stewardship?: { owner?: string; disposition?: string };
  revision?: Partial<EvidenceRevision>;
}

function gradePair(first?: string, second?: string): EvidenceGrade {
  const count = Number(Boolean(first?.trim())) + Number(Boolean(second?.trim()));
  return count === 2 ? "present" : count === 1 ? "partial" : "missing";
}

/** Grade evidence completeness against the caller's current head and worktree snapshot. */
export function gradeEvidence(packet: EvidencePacket, current?: Partial<EvidenceRevision>) {
  const head = packet.revision?.head?.trim();
  const worktreeDigest = packet.revision?.worktreeDigest?.trim();
  const revisionGrade = gradePair(head, worktreeDigest);
  const currentHead = current?.head?.trim();
  const currentDigest = current?.worktreeDigest?.trim();
  const differs = Boolean((head && currentHead && head !== currentHead) ||
    (worktreeDigest && currentDigest && worktreeDigest !== currentDigest));
  const stale = differs ? true : head && worktreeDigest && currentHead && currentDigest ? false : null;

  const validation = gradePair(packet.validation?.command, packet.validation?.result);
  const grades = {
    Rationale: gradePair(packet.rationale?.problem, packet.rationale?.decision),
    Scope: gradePair(packet.scope?.changes, packet.scope?.boundaries),
    Validation: stale === true && validation !== "missing" ? "inconclusive" as const : validation,
    Stewardship: gradePair(packet.stewardship?.owner, packet.stewardship?.disposition),
    "Evidence Health": stale === true || (revisionGrade === "present" && stale === null)
      ? "inconclusive" as const : revisionGrade,
  };
  return { grades, stale };
}
