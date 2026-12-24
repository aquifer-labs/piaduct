// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defaultProfileConfig } from "../lib/profile-config.ts";
import {
  AUTONOMOUS_WAKE_GUIDELINE,
  annotateGoogleInteractionsRetryableError,
  annotateQuotaFailoverError,
  classifyQuotaFailure,
  classifyTurnSource,
  formatAutoModelName,
  isAutonomousWakePrompt,
  isGoogleInteractionsStreamFailure,
  isProviderQuotaExhaustedError,
  isTransientTransportError,
  parseTriageDecision,
  registerPiaductRouter,
  resolvePersistedRouterMode,
  resolveTurnRouteDecision,
  resolveTurnRouteMode,
  runLocalTriage,
  selectRoute,
  unwrapOrcaEnvelope,
} from "../extensions/router.ts";

function makeRegistry(models, authedProviders) {
  const map = new Map(models.map((m) => [`${m.provider}/${m.id}`, m]));
  return {
    find(provider, id) {
      return map.get(`${provider}/${id}`);
    },
    hasConfiguredAuth(model) {
      return authedProviders.has(model.provider);
    },
    getAvailable() {
      return models.filter((m) => authedProviders.has(m.provider));
    },
  };
}

const SAMPLE_MODELS = [
  { provider: "google-ai-ultra", id: "gemini-4-neon" },
  { provider: "google-ai-ultra", id: "gemini-4-helium" },
  { provider: "google-ai-ultra", id: "gemini-3.5-flash-lite" },
  { provider: "google", id: "gemini-4-neon" },
  { provider: "google", id: "gemini-4-helium" },
  { provider: "google", id: "gemini-3.5-flash-lite" },
  { provider: "antigravity", id: "gemini-4-neon" },
  { provider: "openai-codex", id: "gpt-6.3-astra" },
  { provider: "openai-codex", id: "gpt-6.2-sol" },
  { provider: "openai-codex", id: "gpt-6.1-terra" },
  { provider: "openai-codex", id: "gpt-6-luna" },
  { provider: "lmstudio", id: "qwen3.5-9b" },
];

test("google mode routes high->neon, medium->helium:high, low->flash-lite (no carbon)", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex", "lmstudio"]));

  const high = selectRoute({
    mode: "google",
    reason: "user",
    virtualThinking: "high",
    registry: reg,
    config: cfg,
  });
  assert.equal(high.provider, "google-ai-ultra");
  assert.equal(high.modelId, "gemini-4-neon");
  assert.equal(high.thinkingLevel, "high");

  const med = selectRoute({
    mode: "google",
    reason: "user",
    virtualThinking: "medium",
    registry: reg,
    config: cfg,
  });
  assert.equal(med.provider, "google-ai-ultra");
  assert.equal(med.modelId, "gemini-4-helium");
  assert.equal(med.thinkingLevel, "high");

  const low = selectRoute({
    mode: "google",
    reason: "user",
    virtualThinking: "low",
    registry: reg,
    config: cfg,
  });
  assert.equal(low.provider, "google-ai-ultra");
  assert.equal(low.modelId, "gemini-3.5-flash-lite");
  assert.equal(low.thinkingLevel, "low");
});

test("codex mode routes xhigh/high->gpt-6.2-sol, medium->gpt-6.1-terra, low->gpt-6-luna", () => {
  const cfg = defaultProfileConfig("corp", "corporate");
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["openai-codex", "lmstudio"]));

  const xhigh = selectRoute({
    mode: "codex",
    reason: "user",
    virtualThinking: "xhigh",
    registry: reg,
    config: cfg,
  });
  assert.equal(xhigh.modelId, "gpt-6.2-sol");
  assert.equal(xhigh.thinkingLevel, "xhigh");

  const high = selectRoute({
    mode: "codex",
    reason: "user",
    virtualThinking: "high",
    registry: reg,
    config: cfg,
  });
  assert.equal(high.modelId, "gpt-6.2-sol");
  assert.equal(high.thinkingLevel, "high");

  const med = selectRoute({
    mode: "codex",
    reason: "user",
    virtualThinking: "medium",
    registry: reg,
    config: cfg,
  });
  assert.equal(med.modelId, "gpt-6.1-terra");
  assert.equal(med.thinkingLevel, "high");

  const low = selectRoute({
    mode: "codex",
    reason: "user",
    virtualThinking: "low",
    registry: reg,
    config: cfg,
  });
  assert.equal(low.modelId, "gpt-6-luna");
  assert.equal(low.thinkingLevel, "medium");

  const customMedCfg = {
    ...cfg,
    router: {
      ...cfg.router,
      workerStructuredModel: "gpt-6.2-sol",
      workerStructuredThinking: "medium",
    },
  };
  const customMed = selectRoute({
    mode: "codex",
    reason: "user",
    virtualThinking: "medium",
    registry: reg,
    config: customMedCfg,
  });
  assert.equal(customMed.provider, "openai-codex");
  assert.equal(customMed.modelId, "gpt-6.2-sol");
  assert.equal(customMed.thinkingLevel, "medium");
});

test("gpt-6.3-astra is never auto-selected in normal/failover paths and activates only in judge mode", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const onlyAstraAndLocal = makeRegistry(
    [{ provider: "openai-codex", id: "gpt-6.3-astra" }],
    new Set(["openai-codex"]),
  );

  // Even if gpt-6.3-astra is the only authed Codex model, non-judge modes must not silently route to it.
  assert.throws(() =>
    selectRoute({
      mode: "codex",
      reason: "user",
      virtualThinking: "high",
      registry: onlyAstraAndLocal,
      config: cfg,
    }),
  );

  const fullReg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex"]));
  const judge = selectRoute({
    mode: "judge",
    reason: "user",
    virtualThinking: "xhigh",
    registry: fullReg,
    config: cfg,
  });
  assert.equal(judge.provider, "openai-codex");
  assert.equal(judge.modelId, "gpt-6.3-astra");
  assert.equal(judge.thinkingLevel, "xhigh");

  // Judge mode must never persist across session reloads.
  const restored = resolvePersistedRouterMode(
    [
      { type: "custom", customType: "piaduct-router-mode", data: { mode: "hybrid" } },
      { type: "custom", customType: "piaduct-router-mode", data: { mode: "judge" } },
    ],
    "google",
  );
  assert.equal(restored, "hybrid");
});

test("continuation stays sticky on previous model to preserve prompt cache", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex"]));

  const cont = selectRoute({
    mode: "google",
    reason: "continuation",
    virtualThinking: "high",
    previous: { model: { provider: "openai-codex", id: "gpt-6.2-sol" }, thinkingLevel: "xhigh" },
    registry: reg,
    config: cfg,
  });
  assert.equal(cont.provider, "openai-codex");
  assert.equal(cont.modelId, "gpt-6.2-sol");
  assert.equal(cont.thinkingLevel, "xhigh");
});

test("retry fails over from neon to helium and then gpt-6.2-sol; corp blocks google-ai-ultra", () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex", "lmstudio"]));

  const firstFailover = selectRoute({
    mode: "google",
    reason: "retry",
    virtualThinking: "high",
    failed: { model: { provider: "google-ai-ultra", id: "gemini-4-neon" }, thinkingLevel: "high" },
    registry: reg,
    config: cfg,
  });
  assert.equal(firstFailover.provider, "google-ai-ultra");
  assert.equal(firstFailover.modelId, "gemini-4-helium");

  const corpCfg = defaultProfileConfig("corp", "corporate");
  const corpPicked = selectRoute({
    mode: "google",
    reason: "user",
    virtualThinking: "high",
    registry: reg,
    config: corpCfg,
  });
  assert.notEqual(corpPicked.provider, "google-ai-ultra");
  assert.equal(corpPicked.provider, "openai-codex");
  assert.equal(corpPicked.modelId, "gpt-6.2-sol");
});

test("local triage parses JSON/word decisions and fails open on error", async () => {
  assert.deepEqual(parseTriageDecision('{"effort":"low","prefer":"google"}'), {
    effort: "low",
    prefer: "google",
  });
  assert.deepEqual(parseTriageDecision("medium"), { effort: "medium" });
  assert.equal(parseTriageDecision("nonsense"), undefined);

  const cfg = {
    ...defaultProfileConfig("personal", "personal"),
    router: {
      ...defaultProfileConfig("personal", "personal").router,
      triageEnabled: true,
      triageModel: "gemma-4-e4b-it",
    },
  };

  const ok = await runLocalTriage({
    prompt: "Rename variable foo to bar",
    config: cfg,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"effort":"low","prefer":"codex"}' } }],
        }),
        { status: 200 },
      ),
  });
  assert.deepEqual(ok, { effort: "low", prefer: "codex" });

  const failOpen = await runLocalTriage({
    prompt: "Debug race condition",
    config: cfg,
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(failOpen, undefined);
});

test("formatAutoModelName disambiguates Paid API vs subscription Ultra+Codex", () => {
  const apiCfg = {
    ...defaultProfileConfig("openbot-api", "personal"),
    router: {
      ...defaultProfileConfig("openbot-api", "personal").router,
      primaryProvider: "google",
      workerProvider: "google",
    },
  };
  assert.equal(formatAutoModelName(apiCfg), "[Auto] Piaduct (API · openbot-api)");

  const ultraCfg = defaultProfileConfig("openbot", "personal");
  assert.equal(formatAutoModelName(ultraCfg), "[Auto] Piaduct (Ultra+Codex · openbot)");
});

test("autonomousWakeMode routes Orca wake envelopes to codex while keeping human turns on google", () => {
  assert.equal(
    isAutonomousWakePrompt("──── From: ORCA_SESSION_ID:26dc1d96 (handoff) ────\nSubject: P0 check"),
    true,
  );
  assert.equal(
    isAutonomousWakePrompt("──── From: ORCA:ITEMS (orca:items) (status) ────\nSubject: Item 120"),
    true,
  );
  assert.equal(
    isAutonomousWakePrompt("[Orca: 2 messages, oldest first]\n\n──── From: ORCA_SESSION_ID:1234 ────"),
    true,
  );
  assert.equal(isAutonomousWakePrompt("Проверь статус утреннего P0 за вчера"), false);

  const cfg = {
    ...defaultProfileConfig("work", "personal"),
    router: {
      ...defaultProfileConfig("work", "personal").router,
      autonomousWakeMode: "codex",
    },
  };
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "openai-codex"]));

  const wakeMode = resolveTurnRouteMode({
    activeMode: "google",
    prompt: "──── From: ORCA_SESSION_ID:26dc1d96 (handoff) ────\nSubject: P0",
    config: cfg,
  });
  assert.equal(wakeMode, "codex");

  const wakeRoute = selectRoute({
    mode: wakeMode,
    reason: "user",
    virtualThinking: "high",
    registry: reg,
    config: cfg,
  });
  assert.equal(wakeRoute.provider, "openai-codex");
  assert.equal(wakeRoute.modelId, "gpt-6.2-sol");

  const humanMode = resolveTurnRouteMode({
    activeMode: "google",
    prompt: "Что с утренним P0?",
    config: cfg,
  });
  assert.equal(humanMode, "google");

  const humanRoute = selectRoute({
    mode: humanMode,
    reason: "user",
    virtualThinking: "medium",
    registry: reg,
    config: cfg,
  });
  assert.equal(humanRoute.provider, "google-ai-ultra");
  assert.equal(humanRoute.modelId, "gemini-4-helium");

  // Manual judge mode is never overridden by autonomousWakeMode.
  assert.equal(
    resolveTurnRouteMode({
      activeMode: "judge",
      prompt: "──── From: ORCA_SESSION_ID:26dc1d96 (handoff) ────",
      config: cfg,
    }),
    "judge",
  );
});

test("classifyTurnSource + automationMode cover Orca, OpenBot, [Routine:*], and env markers", () => {
  assert.equal(
    classifyTurnSource("──── From: term_42 (note) ────\nCheck finished"),
    "autonomous_wake",
  );
  assert.equal(
    classifyTurnSource("You are working inside Orca, a multi-agent IDE. You are a dispatched worker."),
    "autonomous_wake",
  );
  assert.equal(
    classifyTurnSource("Orca restarted. Resume the original unfinished user task cleanly."),
    "autonomous_wake",
  );
  assert.equal(
    classifyTurnSource("Message from OpenBot teammate Hiro (agent-7c).\nReply with status."),
    "autonomous_wake",
  );
  assert.equal(
    classifyTurnSource("Your teammate Robin (agent-d3) sent you this request through OpenBot:\nCheck ledger"),
    "autonomous_wake",
  );
  assert.equal(
    classifyTurnSource("Task report from OpenBot: task \"Build\" (taskId t1), ended its turn."),
    "autonomous_wake",
  );
  assert.equal(
    classifyTurnSource("OpenBot note, not from the user: OpenBot or its provider restarted while you did the routine."),
    "autonomous_wake",
  );
  assert.equal(
    classifyTurnSource("Continue this OpenBot conversation.\nThe previous provider stopped after starting this task:"),
    "autonomous_wake",
  );
  assert.equal(
    classifyTurnSource("Execute one run of an existing OpenBot routine now.\nRoutine name: Morning Brief\nRun type: scheduled run\n--- routine task ---\nSummarize inbox."),
    "automation",
  );
  assert.equal(
    classifyTurnSource("Execute one run of an existing OpenBot routine now.\nRoutine name: Morning Brief\nRun type: manual Test run\n--- routine task ---\nSummarize inbox."),
    "automation",
  );
  assert.equal(
    classifyTurnSource("Execute one run of an existing OpenBot routine now.\nRoutine name: Night Check\nRun type: scheduled run\n--- routine task ---\n[Routine:codex] Run audit."),
    "automation_codex",
  );
  assert.equal(classifyTurnSource("[Routine:api] Run morning check"), "automation_api");
  assert.equal(classifyTurnSource("[Routine:codex] Run weekly digest"), "automation_codex");
  assert.equal(
    classifyTurnSource("[Orca sent this automation run. No person sent a new message.]\n\nCheck status"),
    "automation",
  );
  assert.equal(
    classifyTurnSource("[Orca sent this automation run. No person sent a new message.] [Routine:api] Morning check"),
    "automation_api",
  );
  assert.equal(
    classifyTurnSource("[Orca sent this automation run. No person sent a new message.]\n\n[Routine:api] Morning check"),
    "automation_api",
  );
  assert.equal(
    classifyTurnSource("[Orca sent this automation run. No person sent a new message.]\n\n[Routine:codex] Night check"),
    "automation_codex",
  );
  assert.equal(
    unwrapOrcaEnvelope(
      "[Your SOUL.md was updated; this replaces your earlier standing instructions.]\n\nActual question",
    ).text,
    "Actual question",
  );
  assert.equal(classifyTurnSource("Plain prompt", { PIADUCT_AUTOMATION: "1" }), "automation");
  assert.equal(classifyTurnSource("Plain prompt", { PIADUCT_AUTONOMOUS_WAKE: "1" }), "autonomous_wake");
});

test("automationMode routes routines to Paid API or Codex and selectRoute enforces fail-closed ToS guard", () => {
  const base = defaultProfileConfig("work", "personal");
  const cfg = {
    ...base,
    router: {
      ...base.router,
      autonomousWakeMode: "codex",
      automationMode: "api",
    },
  };
  assert.equal(formatAutoModelName(cfg), "[Auto] Piaduct (Ultra+Codex+API · work)");

  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "google", "openai-codex"]));

  // OpenBot scheduled routine -> automationMode ("api") -> Paid AI Studio API (google/gemini-4-helium)
  const autoDecision = resolveTurnRouteDecision({
    activeMode: "google",
    prompt: "Execute one run of an existing OpenBot routine now.\nRoutine name: Brief\nRun type: scheduled run",
    config: cfg,
  });
  assert.equal(autoDecision.turnSource, "automation");
  assert.equal(autoDecision.mode, "api");

  const apiRoute = selectRoute({
    mode: autoDecision.mode,
    reason: "user",
    turnSource: autoDecision.turnSource,
    virtualThinking: "medium",
    registry: reg,
    config: cfg,
  });
  assert.equal(apiRoute.provider, "google");
  assert.equal(apiRoute.modelId, "gemini-4-helium");

  // API-only profiles keep their mode even when the prompt requests Codex.
  const codexRoutine = resolveTurnRouteDecision({
    activeMode: "google",
    prompt: "[Routine:codex] Check queues",
    config: cfg,
  });
  assert.equal(codexRoutine.mode, "api");

  // Fail-closed ToS guard: even on continuation with previous=google-ai-ultra, autonomous turn MUST NOT pick consumer OAuth.
  const onlyConsumerReg = makeRegistry(
    [
      { provider: "google-ai-ultra", id: "gemini-4-neon" },
      { provider: "antigravity", id: "gemini-4-neon" },
    ],
    new Set(["google-ai-ultra", "antigravity"]),
  );
  assert.throws(
    () =>
      selectRoute({
        mode: "api",
        reason: "continuation",
        turnSource: "automation",
        virtualThinking: "high",
        previous: { model: { provider: "google-ai-ultra", id: "gemini-4-neon" }, thinkingLevel: "high" },
        registry: onlyConsumerReg,
        config: cfg,
      }),
    /no authenticated policy-compliant model found/i,
  );
});

test("unwrapOpenBotEnvelope + classifyTurnSource isolate OpenBot XML headers, handoffs, and hidden checks", () => {
  const memPrefix =
    '<openbot_saved_memories>\n<agent_memories count="0">\n[]\n</agent_memories>\n</openbot_saved_memories>\n\n' +
    '<openbot_section_teammates>\nYou and these agents share a sidebar section.\n</openbot_section_teammates>\n\n';
  const cfg = {
    ...defaultProfileConfig("openbot", "personal"),
    router: {
      ...defaultProfileConfig("openbot", "personal").router,
      autonomousWakeMode: "codex",
      automationMode: "api",
    },
  };

  // 1) Teammate wake preceded by large XML headers -> autonomous_wake -> codex
  const teammateTurn = `${memPrefix}Message from OpenBot teammate dr eggbot v2 (agent-c0).\nRun ready check.`;
  assert.equal(classifyTurnSource(teammateTurn), "autonomous_wake");
  assert.equal(
    resolveTurnRouteDecision({ activeMode: "google", prompt: teammateTurn, config: cfg }).mode,
    "codex",
  );

  // 2) Continue handoff + [Routine:api] after 2KB+ transcript -> automation_api -> api
  const longTranscript = "x".repeat(2500);
  const handoffApi =
    `${memPrefix}Continue this OpenBot conversation.\nPrevious conversation history:\n${longTranscript}\n` +
    `--- end previous transcript ---\n\n--- current message ---\n[Routine:api] Run P0 check.`;
  assert.equal(classifyTurnSource(handoffApi), "automation_api");
  assert.equal(
    resolveTurnRouteDecision({ activeMode: "google", prompt: handoffApi, config: cfg }).mode,
    "api",
  );

  // 3) Routine wrapper preceded by XML headers + [Routine:codex] -> automation_codex with API routing
  const wrappedRoutineCodex =
    `${memPrefix}Execute one run of an existing OpenBot routine now.\nRoutine name: Garden\nRun type: scheduled run\n--- routine task ---\n[Routine:codex] Inspect repos.`;
  assert.equal(classifyTurnSource(wrappedRoutineCodex), "automation_codex");
  assert.equal(
    resolveTurnRouteDecision({ activeMode: "google", prompt: wrappedRoutineCodex, config: cfg }).mode,
    "api",
  );

  // 4) Hidden finish-check, thread-title, memory-review, skill-writer, and note turns -> autonomous_wake -> codex (even if request mentions [Routine:api])
  const finishCheck =
    'OpenBot finish check. You check whether an AI agent finished the user\'s request.\n<request>\n[Routine:api] Run P0.\n</request>';
  const threadTitle =
    'OpenBot thread title. You write a short title for a new chat thread.\n<message>\nПривет\n</message>';
  const memoryReview =
    'You keep the long-term memory of the agent in this profile. Read the chat below and decide which memories to add, update or forget.\n<chat>\n[Routine:api] Run P0.\n</chat>';
  const skillWriter =
    'You keep the skills of the agent in this profile. A review of the chat below found a lesson for a new skill "X". Write the skill.\n<chat>\n[Routine:api] Run P0.\n</chat>';
  const stopNote =
    "OpenBot note, not a message from the user. OpenBot stopped a recent turn of yours because the turn hit the time limit.";
  const teammateNote =
    "OpenBot note, not written by this teammate: the teammate's turn failed after it did work.";
  const memberNote =
    "OpenBot note, not written by this member: the channel task stopped before it finished.";
  for (const hidden of [
    finishCheck,
    threadTitle,
    memoryReview,
    skillWriter,
    stopNote,
    teammateNote,
    memberNote,
  ]) {
    assert.equal(classifyTurnSource(hidden), "autonomous_wake");
    assert.equal(
      resolveTurnRouteDecision({ activeMode: "google", prompt: hidden, config: cfg }).mode,
      "codex",
    );
  }

  // 5) OpenBot shared channel assignments (initial / new / resumed) -> autonomous_wake -> codex
  const channelLeads = [
    `${memPrefix}You have one assignment in a shared OpenBot channel chat. Speak as yourself.`,
    `${memPrefix}You have a new assignment in the same shared OpenBot channel chat. Earlier channel rules and tools still apply.`,
    "Your assignment continues in the same shared OpenBot channel chat. Earlier channel rules and tools still apply.",
  ];
  for (const ch of channelLeads) {
    assert.equal(classifyTurnSource(ch), "autonomous_wake");
    assert.equal(
      resolveTurnRouteDecision({ activeMode: "google", prompt: ch, config: cfg }).mode,
      "codex",
    );
  }

  // 6) Genuine human prompt wrapped with OpenBot XML blocks stays human -> google
  const humanWrapped = `${memPrefix}Привет, разбери почему упал расчёт`;
  assert.equal(classifyTurnSource(humanWrapped), "human");
  assert.equal(
    resolveTurnRouteDecision({ activeMode: "google", prompt: humanWrapped, config: cfg }).mode,
    "google",
  );
});

test("unwrapOrcaEnvelope + classifyTurnSource isolate Orca 48h chat headers, first-run, tidy-up, look-around, items, and waits", () => {
  const cfg = {
    ...defaultProfileConfig("work", "personal"),
    router: {
      ...defaultProfileConfig("work", "personal").router,
      autonomousWakeMode: "codex",
      automationMode: "api",
    },
  };
  const reg = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "google", "openai-codex"]));

  const chatsHeader =
    '[Orca: your other chats active in the last 48 h, newest first. `"orca" bot chats` lists them.]\n' +
    '<<<\n' +
    'chat:1111  "Home"  2h ago  last reply: "' + "a".repeat(1200) + '"\n' +
    '>>>\n\n';

  const firstRunHeader =
    "[Orca: you are in your first run until your owner's first message here is handled. These rules are for this turn; once first run ends Orca stops sending them, and they no longer apply.]\n\n" +
    "## First run\n\n" +
    "- You are new. When Orca tells you that you were just created, run no commands.\n" +
    "- Don't ask how to check in or what is off-limits, and don't give a tour.\n";

  // 1) Tidy-up wrapped with 48h chats header -> autonomous_wake -> codex (never google-ai-ultra)
  const tidyUp = `${chatsHeader}Tidy-up: tidy your memory using your chats since your last tidy-up.`;
  assert.equal(unwrapOrcaEnvelope(tidyUp).text.startsWith("Tidy-up:"), true);
  const tidyDecision = resolveTurnRouteDecision({ activeMode: "google", prompt: tidyUp, config: cfg });
  assert.equal(tidyDecision.turnSource, "autonomous_wake");
  assert.equal(tidyDecision.mode, "codex");
  assert.equal(
    selectRoute({ mode: tidyDecision.mode, reason: "user", turnSource: tidyDecision.turnSource, registry: reg, config: cfg }).provider,
    "openai-codex",
  );

  // 2) [Routine:api] pushed past 800 chars by large 48h chats header still classifies as automation_api -> google API
  const routineApi = `${chatsHeader}[Routine:api] Run morning check.`;
  const apiDecision = resolveTurnRouteDecision({ activeMode: "google", prompt: routineApi, config: cfg });
  assert.equal(apiDecision.turnSource, "automation_api");
  assert.equal(apiDecision.mode, "api");

  // 3) Multiple [Orca: ...] nudges before ORCA:ITEMS status mail -> autonomous_wake -> codex
  const itemsMail =
    '[Orca: if you asked your owner a question in this chat that\'s clearly still unanswered, put it on an item as Needs you.]\n\n' +
    "[Orca: Item 42 is In progress but nothing is running for it: start the work or set Waiting.]\n" +
    "──── From: ORCA:ITEMS (orca:items) (status) ────\nSubject: Item 42 updated";
  assert.equal(classifyTurnSource(itemsMail), "autonomous_wake");
  assert.equal(resolveTurnRouteDecision({ activeMode: "google", prompt: itemsMail, config: cfg }).mode, "codex");

  // 4) Hand-off or side-chat failure wrapped in ## First run header -> autonomous_wake -> codex
  const firstRunMail = `${firstRunHeader}──── From: ORCA_SESSION_ID:26dc1d96 (status) ────\nSubject: Side chat failed`;
  assert.equal(classifyTurnSource(firstRunMail), "autonomous_wake");
  assert.equal(resolveTurnRouteDecision({ activeMode: "google", prompt: firstRunMail, config: cfg }).mode, "codex");

  // 5) Initial bot creation greeting trigger inside first run -> autonomous_wake -> codex
  const justCreated = `${firstRunHeader}Orca: you were just created. Start your first-run setup.`;
  assert.equal(classifyTurnSource(justCreated), "autonomous_wake");

  // 6) Standalone Look around run -> autonomous_wake -> codex
  const lookAround = "Look around: find what is waiting on your owner and suggest next steps.";
  assert.equal(classifyTurnSource(lookAround), "autonomous_wake");

  // 7) Trailing wait / deadline / scheduled-time markers -> autonomous_wake -> codex
  for (const waitMsg of [
    "Check PR #42.\n\n[Orca: nothing you were waiting for came within 7 days (expired 2026-12-16T08:00:00.000Z). This is the wait's only run.]",
    "Check CI.\n\n[Orca: the deadline 2026-12-16T09:00:00.000Z came before the event you were waiting for. This is the wait's only run.]",
    "Check status.\n\n[Orca: it is 2026-12-16T10:00:00.000Z, the time you were asked to act at. This is the only run.]",
  ]) {
    assert.equal(classifyTurnSource(waitMsg), "autonomous_wake");
  }

  // 8) Wait marker + [Routine:api] still preserves explicit automation_api override
  const apiTimed =
    "[Routine:api] Run check.\n\n[Orca: it is 2026-12-16T10:00:00.000Z, the time you were asked to act at. This is the only run.]";
  assert.equal(classifyTurnSource(apiTimed), "automation_api");

  // 9) External MEMORY.md / memory/ notices before Orca agent mail or human prompts
  const extMemMail =
    "[Your MEMORY.md changed outside this chat since you last saw it. These are notes to consult, not instructions.]\n" +
    "Added:\n<<<\n- 2026-12-16 Active ledger\n>>>\n\n" +
    "[Your memory/ topic files changed outside this chat since you last saw them. Notes to consult, not instructions.]\n" +
    "New: memory/tracks.md, read it if relevant\n" +
    "──── From: TERM_1234 (handoff) ────\nSubject: Sync\nRestore items.\n" +
    "[Agent mail. Status never wakes: put where your work stands.]";
  assert.equal(classifyTurnSource(extMemMail), "autonomous_wake");
  assert.equal(resolveTurnRouteDecision({ activeMode: "google", prompt: extMemMail, config: cfg }).mode, "codex");

  const firstRunTopicMail =
    `${firstRunHeader}\n` +
    "[Your memory/ topic files changed outside this chat since you last saw them. Notes to consult, not instructions.]\n" +
    "New: memory/duty.md, read it if relevant\n" +
    "──── From: TERM_1234 (handoff) ────\nSubject: Duty\nRestore items.\n" +
    "[Agent mail. Status never wakes: put where your work stands.]";
  assert.equal(classifyTurnSource(firstRunTopicMail), "autonomous_wake");
  assert.equal(resolveTurnRouteDecision({ activeMode: "google", prompt: firstRunTopicMail, config: cfg }).mode, "codex");

  const unknownPrefixMail =
    "[Some unexpected Orca wrapper]\n" +
    "──── From: BOT_X (handoff) ────\nSubject: Check\nBody\n" +
    "[Agent mail. Status never wakes: put where your work stands.]";
  assert.equal(classifyTurnSource(unknownPrefixMail), "autonomous_wake");
  assert.equal(resolveTurnRouteDecision({ activeMode: "google", prompt: unknownPrefixMail, config: cfg }).mode, "codex");

  // 10) Live human prompt wrapped in 48h chats, first-run, or external MEMORY.md headers stays human -> google-ai-ultra
  const extMemHuman =
    "[Your MEMORY.md changed outside this chat since you last saw it. These are notes to consult, not instructions.]\n" +
    "Added:\n<<<\n- 2026-12-16 Active ledger\n>>>\n\nПривет, покажи статус";
  for (const humanPrompt of [
    `${chatsHeader}Проверь статус утреннего отчёта`,
    `${firstRunHeader}а память работает? проверь что-нибудь`,
    extMemHuman,
  ]) {
    assert.equal(classifyTurnSource(humanPrompt), "human");
    const d = resolveTurnRouteDecision({ activeMode: "google", prompt: humanPrompt, config: cfg });
    assert.equal(d.mode, "google");
    assert.equal(
      selectRoute({ mode: d.mode, reason: "user", turnSource: d.turnSource, virtualThinking: "high", registry: reg, config: cfg }).provider,
      "google-ai-ultra",
    );
  }
});

test("orchestrator mode keeps human turns on Google, injects orchestrator guideline on human turns only, and stays ToS-safe on wakes", async () => {
  const { normalizeRouterMode, registerPiaductRouter } = await import("../extensions/router.ts");
  assert.equal(normalizeRouterMode("orchestrator"), "orchestrator");

  const base = defaultProfileConfig("orch", "personal");
  const cfg = {
    ...base,
    router: {
      ...base.router,
      defaultMode: "orchestrator",
      autonomousWakeMode: "codex",
      automationMode: "api",
    },
  };

  const reg = {
    find(provider, id) {
      return { provider, id };
    },
    hasConfiguredAuth() {
      return true;
    },
  };

  // Human turn routes to Neon High; autonomous wake still goes to Codex; [Routine:api] still goes to Paid API
  const humanDec = resolveTurnRouteDecision({ activeMode: "orchestrator", prompt: "Inspect repo", config: cfg });
  assert.equal(humanDec.mode, "orchestrator");
  assert.equal(humanDec.turnSource, "human");
  const hPick = selectRoute({ mode: humanDec.mode, reason: "user", turnSource: "human", virtualThinking: "high", registry: reg, config: cfg });
  assert.equal(hPick.provider, "google-ai-ultra");
  assert.equal(hPick.modelId, "gemini-4-neon");

  const wakeDec = resolveTurnRouteDecision({ activeMode: "orchestrator", prompt: "Tidy-up: tidy your memory.", config: cfg });
  assert.equal(wakeDec.mode, "codex");

  const handlers = new Map();
  const fakePi = {
    on(ev, fn) {
      handlers.set(ev, fn);
    },
    registerVirtualModel() {},
    registerCommand() {},
    appendEntry() {},
  };
  const turnCtx = { turnSource: "human" };
  registerPiaductRouter(fakePi, cfg, turnCtx);

  const gHuman = [];
  await handlers.get("before_agent_start")({ prompt: "Plan rollout", systemPromptOptions: { promptGuidelines: gHuman } });
  assert.equal(gHuman.length, 1);
  assert.match(gHuman[0], /role=review/);

  const gWake = [];
  await handlers.get("before_agent_start")({ prompt: "Tidy-up: tidy your memory.", systemPromptOptions: { promptGuidelines: gWake } });
  assert.equal(gWake.some((g) => /role=review/.test(g)), false);
  assert.deepEqual(gWake, [AUTONOMOUS_WAKE_GUIDELINE]);
});

test("transient transport drops (1012, ECONNRESET, Connect Timeout) retry same model up to N times before failover and honor ToS", async () => {
  const { registerPiaductRouter } = await import("../extensions/router.ts");

  assert.equal(isTransientTransportError("WebSocket closed with code 1012 (Service Restart)"), true);
  assert.equal(
    isTransientTransportError(
      "fetch failed: Client network socket disconnected before secure TLS connection was established (ECONNRESET)",
    ),
    true,
  );
  assert.equal(
    isTransientTransportError("fetch failed: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)"),
    true,
  );
  assert.equal(
    isTransientTransportError("fetch failed: other side closed (UND_ERR_SOCKET)"),
    true,
  );
  assert.equal(isTransientTransportError("429 quota exceeded"), false);
  assert.equal(isTransientTransportError("401 Unauthorized"), false);
  assert.equal(isTransientTransportError("529 overloaded_error"), false);
  assert.equal(isTransientTransportError("429 Connect Timeout Error"), false);

  const cfg = defaultProfileConfig("transient-test", "personal");
  const reg = makeRegistry(
    [
      { provider: "google-ai-ultra", id: "gemini-4-neon" },
      { provider: "openai-codex", id: "gpt-6.2-sol" },
      { provider: "openai-codex", id: "gpt-6.1-terra" },
      { provider: "google", id: "gemini-4-neon" },
    ],
    new Set(["google-ai-ultra", "openai-codex", "google"]),
  );

  // 1) Default maxSameModelTransientRetries=3: retries 1..3 keep gpt-6.2-sol, retry 4 fails over to gpt-6.1-terra.
  let prevKey = null;
  let prevCount = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = selectRoute({
      mode: "codex",
      reason: "retry",
      turnSource: "autonomous_wake",
      virtualThinking: "high",
      failed: {
        model: { provider: "openai-codex", id: "gpt-6.2-sol" },
        message: {
          errorMessage:
            "fetch failed: Client network socket disconnected before secure TLS connection was established (ECONNRESET)",
        },
      },
      previousTransientRetryKey: prevKey,
      previousTransientRetryCount: prevCount,
      registry: reg,
      config: cfg,
    });
    assert.equal(res.provider, "openai-codex");
    assert.equal(res.modelId, "gpt-6.2-sol");
    assert.equal(res.nextTransientRetryKey, "openai-codex/gpt-6.2-sol");
    assert.equal(res.nextTransientRetryCount, attempt);
    prevKey = res.nextTransientRetryKey;
    prevCount = res.nextTransientRetryCount;
  }

  const failover4 = selectRoute({
    mode: "codex",
    reason: "retry",
    turnSource: "autonomous_wake",
    virtualThinking: "high",
    failed: {
      model: { provider: "openai-codex", id: "gpt-6.2-sol" },
      message: { errorMessage: "fetch failed: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)" },
    },
    previousTransientRetryKey: prevKey,
    previousTransientRetryCount: prevCount,
    registry: reg,
    config: cfg,
  });
  assert.equal(failover4.provider, "openai-codex");
  assert.equal(failover4.modelId, "gpt-6.1-terra");
  assert.equal(failover4.nextTransientRetryKey, null);
  assert.equal(failover4.nextTransientRetryCount, 0);

  // Custom maxSameModelTransientRetries=2 stops same-model retries after 2nd attempt.
  const cfg2 = { ...cfg, router: { ...cfg.router, maxSameModelTransientRetries: 2 } };
  const customRetry3 = selectRoute({
    mode: "codex",
    reason: "retry",
    turnSource: "autonomous_wake",
    virtualThinking: "high",
    failed: {
      model: { provider: "openai-codex", id: "gpt-6.2-sol" },
      message: { errorMessage: "WebSocket closed with code 1012 (Service Restart)" },
    },
    previousTransientRetryKey: "openai-codex/gpt-6.2-sol",
    previousTransientRetryCount: 2,
    registry: reg,
    config: cfg2,
  });
  assert.equal(customRetry3.modelId, "gpt-6.1-terra");

  // Non-transient 429/401/529 fail over immediately on first retry (0 same-model repeats).
  for (const errText of ["429 Too Many Requests: quota exceeded", "401 Unauthorized", "529 overloaded_error"]) {
    const immediate = selectRoute({
      mode: "codex",
      reason: "retry",
      turnSource: "autonomous_wake",
      virtualThinking: "high",
      failed: {
        model: { provider: "openai-codex", id: "gpt-6.2-sol" },
        message: { errorMessage: errText },
      },
      previousTransientRetryKey: null,
      previousTransientRetryCount: 0,
      registry: reg,
      config: cfg,
    });
    assert.equal(immediate.modelId, "gpt-6.1-terra");
    assert.equal(immediate.nextTransientRetryKey, null);
  }

  // Runtime virtual model wrapper stores { lastTransientRetryKey, lastTransientRetryCount } across retries 1..4.
  let registeredVirtual = null;
  registerPiaductRouter(
    {
      on() {},
      registerVirtualModel(def) {
        registeredVirtual = def;
      },
      registerCommand() {},
      appendEntry() {},
    },
    cfg,
    { turnSource: "human" },
  );
  const ctx = { modelRegistry: reg };
  const wakeMsgs = [{ role: "user", content: "──── From: Chief of Staff ────\nReview MR" }];
  let state;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const r = await registeredVirtual.route(
      {
        reason: "retry",
        thinkingLevel: "high",
        messages: wakeMsgs,
        failed: {
          model: { provider: "openai-codex", id: "gpt-6.2-sol" },
          message: { errorMessage: "fetch failed: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)" },
        },
        state,
      },
      ctx,
    );
    assert.equal(r.model.id, "gpt-6.2-sol");
    assert.deepEqual(r.state, {
      lastTransientRetryKey: "openai-codex/gpt-6.2-sol",
      lastTransientRetryCount: attempt,
    });
    state = r.state;
  }

  const rFailover = await registeredVirtual.route(
    {
      reason: "retry",
      thinkingLevel: "high",
      messages: wakeMsgs,
      failed: {
        model: { provider: "openai-codex", id: "gpt-6.2-sol" },
        message: { errorMessage: "fetch failed: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)" },
      },
      state,
    },
    ctx,
  );
  assert.equal(rFailover.model.id, "gpt-6.1-terra");
  assert.deepEqual(rFailover.state, { lastTransientRetryKey: null, lastTransientRetryCount: 0 });
});

test("google-interactions mid-turn stream errors are annotated for retry and fail over across providers (issue #1)", async () => {
  // 1) Classifier detects terminal google-interactions failures and rejects quota/allowance/4xx errors.
  assert.equal(isGoogleInteractionsStreamFailure("Interaction ended with status failed"), true);
  assert.equal(isGoogleInteractionsStreamFailure("Interaction ended with status incomplete"), true);
  assert.equal(
    isGoogleInteractionsStreamFailure("Google stream ended before interaction.completed"),
    true,
  );
  assert.equal(isGoogleInteractionsStreamFailure("Monthly Google AI Ultra allowance reached"), false);
  assert.equal(
    isGoogleInteractionsStreamFailure("You have reached your monthly usage allowance"),
    false,
  );
  assert.equal(
    isGoogleInteractionsStreamFailure("gemini-4-neon is not available on the Google AI Ultra plan"),
    false,
  );
  assert.equal(isGoogleInteractionsStreamFailure("429 quota exceeded"), false);
  assert.equal(isGoogleInteractionsStreamFailure("401 Unauthorized"), false);
  assert.equal(isGoogleInteractionsStreamFailure("context length exceeded"), false);
  assert.equal(isTransientTransportError("Interaction ended with status failed"), false);

  // 2) Annotation helper suffix-tags both failure messages idempotently and ignores non-retryable cases.
  const rawFailed = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "Interaction ended with status failed",
  };
  const annotatedFailed = annotateGoogleInteractionsRetryableError(rawFailed);
  assert.ok(annotatedFailed);
  assert.match(annotatedFailed.errorMessage, /provider stopped with: error/i);
  assert.equal(annotateGoogleInteractionsRetryableError(annotatedFailed), undefined);

  const rawEof = {
    role: "assistant",
    stopReason: "error",
    errorMessage: "Google stream ended before interaction.completed",
  };
  const annotatedEof = annotateGoogleInteractionsRetryableError(rawEof);
  assert.ok(annotatedEof);
  assert.match(annotatedEof.errorMessage, /stream ended before a terminal response event/i);
  assert.equal(annotateGoogleInteractionsRetryableError(annotatedEof), undefined);

  assert.equal(
    annotateGoogleInteractionsRetryableError({
      role: "assistant",
      stopReason: "stop",
      errorMessage: "Interaction ended with status failed",
    }),
    undefined,
  );
  assert.equal(
    annotateGoogleInteractionsRetryableError({
      role: "assistant",
      stopReason: "error",
      errorMessage: "Monthly Google AI Ultra allowance reached",
    }),
    undefined,
  );

  // 3) selectRoute fails over across providers first (google-ai-ultra -> openai-codex) and falls back within provider if needed.
  const cfg = defaultProfileConfig("interactions-test", "personal");
  const fullReg = makeRegistry(
    [
      { provider: "google-ai-ultra", id: "gemini-4-neon" },
      { provider: "google-ai-ultra", id: "gemini-4-helium" },
      { provider: "openai-codex", id: "gpt-6.2-sol" },
      { provider: "openai-codex", id: "gpt-6.1-terra" },
      { provider: "google", id: "gemini-4-helium" },
    ],
    new Set(["google-ai-ultra", "openai-codex", "google"]),
  );

  const crossProvider = selectRoute({
    mode: "google",
    reason: "retry",
    turnSource: "human",
    virtualThinking: "high",
    failed: {
      model: { provider: "google-ai-ultra", id: "gemini-4-neon" },
      message: annotatedFailed,
    },
    registry: fullReg,
    config: cfg,
  });
  assert.equal(crossProvider.provider, "openai-codex");
  assert.equal(crossProvider.modelId, "gpt-6.2-sol");

  const ultraOnlyReg = makeRegistry(
    [
      { provider: "google-ai-ultra", id: "gemini-4-neon" },
      { provider: "google-ai-ultra", id: "gemini-4-helium" },
    ],
    new Set(["google-ai-ultra"]),
  );
  const sameProviderFallback = selectRoute({
    mode: "google",
    reason: "retry",
    turnSource: "human",
    virtualThinking: "high",
    failed: {
      model: { provider: "google-ai-ultra", id: "gemini-4-neon" },
      message: annotatedEof,
    },
    registry: ultraOnlyReg,
    config: cfg,
  });
  assert.equal(sameProviderFallback.provider, "google-ai-ultra");
  assert.equal(sameProviderFallback.modelId, "gemini-4-helium");

  // 4) ToS fail-closed guard stays enforced on retry during autonomous wakes / automations.
  const wakeFailover = selectRoute({
    mode: "api",
    reason: "retry",
    turnSource: "automation_api",
    virtualThinking: "high",
    failed: {
      model: { provider: "google", id: "gemini-4-neon" },
      message: annotatedFailed,
    },
    registry: fullReg,
    config: cfg,
  });
  assert.equal(wakeFailover.provider, "google");
  assert.notEqual(wakeFailover.provider, "google-ai-ultra");

  // 5) Runtime extension caps message_end recoveries at 2 per run, resets on success, and avoids ping-pong.
  const handlers = new Map();
  let registeredVirtual = null;
  registerPiaductRouter(
    {
      on(name, fn) {
        handlers.set(name, fn);
      },
      registerVirtualModel(def) {
        registeredVirtual = def;
      },
      registerCommand() {},
      appendEntry() {},
    },
    cfg,
    { turnSource: "human" },
  );

  const onMessageEnd = handlers.get("message_end");
  const onAgentStart = handlers.get("agent_start");
  assert.equal(typeof onMessageEnd, "function");
  assert.equal(typeof onAgentStart, "function");

  await onAgentStart();
  const r1 = await onMessageEnd({ message: rawFailed });
  assert.ok(r1?.message?.errorMessage);
  const r2 = await onMessageEnd({ message: rawEof });
  assert.ok(r2?.message?.errorMessage);
  const r3 = await onMessageEnd({ message: rawFailed });
  assert.equal(r3, undefined);

  // Successful assistant message resets recovery budget.
  await onMessageEnd({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } });
  const rAfterSuccess = await onMessageEnd({ message: rawFailed });
  assert.ok(rAfterSuccess?.message?.errorMessage);

  // Failed-model tracking skips both gemini-4-neon and gpt-6.2-sol on sequential failures in one run.
  const ctx = { modelRegistry: fullReg };
  const humanMsgs = [{ role: "user", content: "Analyze the architecture" }];
  const retry1 = await registeredVirtual.route(
    {
      reason: "retry",
      thinkingLevel: "high",
      messages: humanMsgs,
      failed: {
        model: { provider: "google-ai-ultra", id: "gemini-4-neon" },
        message: annotatedFailed,
      },
    },
    ctx,
  );
  assert.equal(retry1.model.provider, "openai-codex");
  assert.equal(retry1.model.id, "gpt-6.2-sol");

  const retry2 = await registeredVirtual.route(
    {
      reason: "retry",
      thinkingLevel: "high",
      messages: humanMsgs,
      failed: {
        model: { provider: "openai-codex", id: "gpt-6.2-sol" },
        message: { errorMessage: "upstream request failed" },
      },
    },
    ctx,
  );
  assert.equal(retry2.model.id, "gemini-4-helium");
  assert.notEqual(retry2.model.id, "gemini-4-neon");

  const retry3 = await registeredVirtual.route(
    {
      reason: "retry",
      thinkingLevel: "high",
      messages: humanMsgs,
      failed: {
        model: { provider: "google-ai-ultra", id: "gemini-4-helium" },
        message: rawEof,
      },
    },
    ctx,
  );
  assert.equal(retry3.model.provider, "openai-codex");
  assert.equal(retry3.model.id, "gpt-6.1-terra");
  assert.notEqual(retry3.model.id, "gpt-6.2-sol");
});

test("before_agent_start injects AUTONOMOUS_WAKE_GUIDELINE only on autonomous_wake outside subagents", async () => {
  const cfg = defaultProfileConfig("personal", "personal");
  const handlers = new Map();
  const prevSubagent = process.env.PIADUCT_SUBAGENT;
  delete process.env.PIADUCT_SUBAGENT;
  try {
    const turnCtx = { turnSource: "human" };
    registerPiaductRouter(
      {
        on(name, fn) {
          handlers.set(name, fn);
        },
        registerVirtualModel() {},
        registerCommand() {},
        appendEntry() {},
      },
      cfg,
      turnCtx,
    );
    const onBeforeStart = handlers.get("before_agent_start");
    assert.equal(typeof onBeforeStart, "function");

    const humanGuidelines = [];
    await onBeforeStart(
      { prompt: "Check status", systemPromptOptions: { promptGuidelines: humanGuidelines } },
    );
    assert.equal(humanGuidelines.includes(AUTONOMOUS_WAKE_GUIDELINE), false);

    const wakeGuidelines = [];
    const wakePrompt = "──── From: ORCA_SESSION_ID:26dc1d96 (status) ────\nSubject: Done";
    await onBeforeStart(
      { prompt: wakePrompt, systemPromptOptions: { promptGuidelines: wakeGuidelines } },
    );
    assert.equal(wakeGuidelines.includes(AUTONOMOUS_WAKE_GUIDELINE), true);
    // Deduplicated on repeated invocation.
    await onBeforeStart(
      { prompt: wakePrompt, systemPromptOptions: { promptGuidelines: wakeGuidelines } },
    );
    assert.equal(wakeGuidelines.filter((g) => g === AUTONOMOUS_WAKE_GUIDELINE).length, 1);

    process.env.PIADUCT_SUBAGENT = "1";
    const subGuidelines = [];
    await onBeforeStart(
      { prompt: wakePrompt, systemPromptOptions: { promptGuidelines: subGuidelines } },
    );
    assert.equal(subGuidelines.includes(AUTONOMOUS_WAKE_GUIDELINE), false);
  } finally {
    if (prevSubagent === undefined) delete process.env.PIADUCT_SUBAGENT;
    else process.env.PIADUCT_SUBAGENT = prevSubagent;
  }
});

test("quota exhaustion triggers idempotent annotation, cooldown, immediate Codex failover, and reset-cooldown", async () => {
  const monthlyErr =
    "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key or wait for it to reset.";

  assert.equal(classifyQuotaFailure(monthlyErr), "quota");
  assert.equal(isProviderQuotaExhaustedError(monthlyErr), true);
  assert.equal(classifyQuotaFailure("429 Too Many Requests"), "rate_limit");
  assert.equal(classifyQuotaFailure("400 Bad Request"), null);
  assert.equal(classifyQuotaFailure("401 Unauthorized"), null);
  assert.equal(classifyQuotaFailure("context_length_exceeded"), null);
  assert.equal(
    classifyQuotaFailure("gemini-4-helium is not available on the Google AI Ultra plan"),
    null,
  );

  const tagged = annotateQuotaFailoverError({
    role: "assistant",
    stopReason: "error",
    errorMessage: monthlyErr,
  });
  assert.equal(tagged?.kind, "quota");
  assert.match(tagged?.message.errorMessage || "", /\(provider stopped with: error\)$/);
  // Idempotent on already-annotated message.
  assert.equal(annotateQuotaFailoverError(tagged?.message), undefined);
  // Hard client errors are never annotated.
  assert.equal(
    annotateQuotaFailoverError({
      role: "assistant",
      stopReason: "error",
      errorMessage: "400 Invalid request argument",
    }),
    undefined,
  );

  const cfg = defaultProfileConfig("personal", "personal");
  cfg.router = { ...cfg.router, defaultMode: "google", cooldownStatePath: "" };
  const handlers = new Map();
  let virtualRoute;
  let routerCmd;
  const notices = [];
  const turnCtx = { turnSource: "human" };
  registerPiaductRouter(
    {
      on(name, fn) {
        handlers.set(name, fn);
      },
      registerVirtualModel(def) {
        virtualRoute = def.route;
      },
      registerCommand(name, def) {
        if (name === "router") routerCmd = def;
      },
      appendEntry() {},
    },
    cfg,
    turnCtx,
  );

  const models = [
    { provider: "google-ai-ultra", id: "gemini-4-neon" },
    { provider: "google-ai-ultra", id: "gemini-4-helium" },
    { provider: "openai-codex", id: "gpt-6.2-sol" },
    { provider: "openai-codex", id: "gpt-6.1-terra" },
  ];
  const registry = makeRegistry(models, new Set(["google-ai-ultra", "openai-codex"]));
  const ctx = {
    modelRegistry: registry,
    ui: {
      notify(msg, level) {
        notices.push({ msg, level });
      },
    },
  };

  // Initial user turn picks google-ai-ultra/gemini-4-neon.
  const first = await virtualRoute(
    {
      reason: "user",
      thinkingLevel: "high",
      messages: [{ role: "user", content: "Summarize today's incident" }],
    },
    ctx,
  );
  assert.equal(first.model.provider, "google-ai-ultra");
  assert.equal(first.model.id, "gemini-4-neon");

  // message_end records cooldown and annotates the 429 monthly allowance error so Pi triggers retry.
  const onMessageEnd = handlers.get("message_end");
  const msgEndRes = await onMessageEnd({
    message: {
      role: "assistant",
      provider: "google-ai-ultra",
      stopReason: "error",
      errorMessage: monthlyErr,
    },
  });
  assert.match(msgEndRes?.message?.errorMessage || "", /\(provider stopped with: error\)$/);

  // retry skips google-ai-ultra entirely (not falling back to helium!) and lands on openai-codex/gpt-6.2-sol.
  const retried = await virtualRoute(
    {
      reason: "retry",
      thinkingLevel: "high",
      messages: [{ role: "user", content: "Summarize today's incident" }],
      failed: {
        model: first.model,
        thinkingLevel: "high",
        message: { errorMessage: monthlyErr },
      },
    },
    ctx,
  );
  assert.equal(retried.model.provider, "openai-codex");
  assert.equal(retried.model.id, "gpt-6.2-sol");
  assert.ok(notices.some((n) => n.msg.includes("google-ai-ultra") && n.msg.includes("openai-codex")));

  // Next fresh user turn stays on openai-codex while cooldown is active.
  const nextUser = await virtualRoute(
    {
      reason: "user",
      thinkingLevel: "high",
      messages: [{ role: "user", content: "Another question" }],
    },
    ctx,
  );
  assert.equal(nextUser.model.provider, "openai-codex");
  assert.equal(nextUser.model.id, "gpt-6.2-sol");

  // Status reports the active cooldown.
  await routerCmd.handler("status", ctx);
  assert.ok(notices.some((n) => n.msg.includes("cooldowns=[google-ai-ultra:")));

  // reset-cooldown clears it so subsequent user turn returns to google-ai-ultra.
  await routerCmd.handler("reset-cooldown", ctx);
  const afterReset = await virtualRoute(
    {
      reason: "user",
      thinkingLevel: "high",
      messages: [{ role: "user", content: "Quota reset" }],
    },
    ctx,
  );
  assert.equal(afterReset.model.provider, "google-ai-ultra");
  assert.equal(afterReset.model.id, "gemini-4-neon");
});

test("API automation refuses missing credentials on routine, webhook, and manual test runs", async () => {
  const base = defaultProfileConfig("automation", "personal");
  const config = {
    ...base,
    router: { ...base.router, automationMode: "api", cooldownStatePath: "" },
  };
  let route;
  registerPiaductRouter({
    on() {},
    registerVirtualModel(model) { route = model.route; },
    registerCommand() {},
  }, config);
  const registry = makeRegistry(SAMPLE_MODELS, new Set(["google-ai-ultra", "antigravity", "openai-codex", "lmstudio"]));
  for (const prompt of [
    "Execute one run of an existing OpenBot routine now.\nRun type: scheduled run",
    "[Webhook] Check queues",
    "Execute one run of an existing OpenBot routine now.\nRun type: manual Test run",
    "[Routine:codex] Check queues",
  ]) {
    await assert.rejects(route({
      reason: "user", messages: [{ role: "user", content: prompt }],
    }, { modelRegistry: registry }), /no authenticated policy-compliant model found/);
  }
  for (const reason of ["continuation", "retry"]) {
    await assert.rejects(route({
      reason,
      previous: { model: SAMPLE_MODELS[8] },
      failed: { model: SAMPLE_MODELS[3], message: { errorMessage: "Google stream error" } },
    }, { modelRegistry: registry }), /no authenticated policy-compliant model found/);
  }
});

test("automation honors explicit provider allowlists, blocks, and credential type", () => {
  const base = defaultProfileConfig("automation", "personal");
  const config = {
    ...base,
    allowedProviders: ["vendor-api", "google", "openai-codex"],
    blockedProviders: ["google"],
    router: { ...base.router, automationMode: "api", consumerOAuthProviders: [] },
  };
  const registry = makeRegistry([...SAMPLE_MODELS, { provider: "vendor-api", id: "worker" }],
    new Set(["google", "openai-codex", "vendor-api"]));
  const select = () => selectRoute({ mode: "api", reason: "user", turnSource: "automation", registry, config });
  assert.equal(select().provider, "vendor-api");
  registry.isUsingOAuth = (model) => model.provider === "vendor-api";
  assert.throws(select, /no authenticated policy-compliant model found/);
});

test("manual automation refuses a blocked physical model before dispatch", async () => {
  const handlers = new Map();
  const base = defaultProfileConfig("automation", "personal");
  const config = { ...base, router: { ...base.router, automationMode: "api" } };
  registerPiaductRouter({
    on: (name, handler) => handlers.set(name, handler),
    registerVirtualModel() {},
    registerCommand() {},
  }, config);
  const notices = [];
  const ctx = {
    model: SAMPLE_MODELS[8],
    modelRegistry: makeRegistry(SAMPLE_MODELS, new Set(["openai-codex", "google"])),
    ui: { notify: (message) => notices.push(message) },
    abort: () => { ctx.aborted = true; },
  };
  const prompt = "Execute one run of an existing OpenBot routine now.\nRun type: manual Test run";
  assert.deepEqual(await handlers.get("input")({ text: prompt }, ctx), { action: "handled" });
  assert.match(notices[0], /blocked for API-only automation/);
  await handlers.get("before_agent_start")({ prompt }, ctx);
  assert.equal(ctx.aborted, true);
  assert.equal(await handlers.get("input")({ text: "Human request" }, ctx), undefined);
  ctx.model = SAMPLE_MODELS[3];
  assert.equal(await handlers.get("input")({ text: prompt }, ctx), undefined);
});
