// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { gradeEvidence } from "../lib/evidence-grader.ts";

const revision = { head: "head-a", worktreeDigest: "tree-a" };

test("evidence grader evaluates all five dimensions without external services", () => {
  const packet = {
    rationale: { problem: "Provider mismatch", decision: "Require an allowed route" },
    scope: { changes: "Automation dispatch" },
    validation: { command: "npm test", result: "All tests passed" },
    stewardship: { owner: " ", disposition: "" },
    revision,
  };
  assert.deepEqual(gradeEvidence(packet, revision), {
    grades: { Rationale: "present", Scope: "partial", Validation: "present",
      Stewardship: "missing", "Evidence Health": "present" },
    stale: false,
  });
  assert.equal(gradeEvidence({}, revision).grades["Evidence Health"], "missing");
  assert.equal(gradeEvidence({ revision: { head: revision.head } }, revision).grades["Evidence Health"], "partial");
  assert.equal(gradeEvidence(packet).grades["Evidence Health"], "inconclusive");
});

test("either a changed head or a changed worktree digest makes validation stale", () => {
  const packet = { validation: { command: "npm test", result: "Pass" }, revision };
  for (const change of [{ head: "head-b" }, { worktreeDigest: "tree-b" }]) {
    const { stale, grades } = gradeEvidence(packet, { ...revision, ...change });
    assert.equal(stale, true);
    assert.equal(grades.Validation, "inconclusive");
    assert.equal(grades["Evidence Health"], "inconclusive");
  }
  assert.equal(gradeEvidence(packet, { head: revision.head }).stale, null);
});
