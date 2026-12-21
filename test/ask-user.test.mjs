// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { executeAskUserQuestion, formatSelectOptions } from "../extensions/ask-user.ts";

test("formatSelectOptions formats recommended and localized Other choices", () => {
  const { choices, labelByChoice, otherChoice } = formatSelectOptions(
    [
      { label: "Fast A/B", description: "5 min in sandbox", recommended: true },
      { label: "Skip A/B", description: "Go straight to v2" },
    ],
    { recommended: "рекомендуется", other: "Другое (отвечу в чате)" },
  );
  assert.equal(choices.length, 3);
  assert.equal(choices[0], "1. Fast A/B (рекомендуется) — 5 min in sandbox");
  assert.equal(labelByChoice.get(choices[0]), "Fast A/B");
  assert.equal(otherChoice, "Другое (отвечу в чате)");
});

test("executeAskUserQuestion calls ctx.ui.select on human turns and handles Other/cancel", async () => {
  const seen = [];
  const params = {
    questions: [
      {
        header: "Rollout",
        question: "Which path should we take?",
        options: [
          { label: "Option A", description: "Safe sandbox check", recommended: true },
          { label: "Option B", description: "Direct publish" },
        ],
      },
    ],
  };

  // Pick option 1
  const res1 = await executeAskUserQuestion(
    params,
    {
      hasUI: true,
      ui: {
        select: async (title, choices) => {
          seen.push({ title, choices });
          return choices[0];
        },
      },
    },
    { turnSource: "human" },
    "en",
  );
  assert.equal(res1.answered, true);
  assert.equal(res1.mode, "inline");
  assert.equal(res1.answers[0].selected, "Option A");
  assert.equal(res1.answers[0].isOther, false);
  assert.equal(res1.answers[0].cancelled, false);
  assert.equal(seen[0].title, "Rollout: Which path should we take?");

  // Pick Other
  const resOther = await executeAskUserQuestion(
    params,
    { hasUI: true, ui: { select: async (_t, choices) => choices[choices.length - 1] } },
    { turnSource: "human" },
    "en",
  );
  assert.equal(resOther.answered, true);
  assert.equal(resOther.answers[0].isOther, true);
  assert.equal(resOther.answers[0].selected, null);

  // Cancel
  const resCancel = await executeAskUserQuestion(
    params,
    { hasUI: true, ui: { select: async () => undefined } },
    { turnSource: "human" },
    "en",
  );
  assert.equal(resCancel.answered, false);
  assert.equal(resCancel.answers[0].cancelled, true);
});

test("executeAskUserQuestion returns async_required without calling select on non-human turns", async () => {
  let called = 0;
  const ctx = { hasUI: true, ui: { select: async () => (++called, "x") } };
  const params = {
    questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
  };
  for (const src of ["autonomous_wake", "automation_api", "automation_codex"]) {
    const res = await executeAskUserQuestion(params, ctx, { turnSource: src }, "en");
    assert.equal(res.answered, false);
    assert.equal(res.mode, "async_required");
    assert.match(res.guidance, /needs-you/);
  }
  assert.equal(called, 0);
});
