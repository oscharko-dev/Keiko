import { describe, expect, it } from "vitest";

import {
  CODING_SAFE_ACTIVITY_ANSWER_PAGE_MAX_CHARS,
  codingSafeActivityStateFailureOrigin,
  CODING_SAFE_ACTIVITY_MAX_TEXT_DELTA_CHARS,
  CODING_SAFE_ACTIVITY_GIT_ACTIONS,
  CODING_SAFE_ACTIVITY_GIT_OUTCOMES,
  CODING_SAFE_ACTIVITY_MAX_DROPPED_EVENT_COUNT,
  CODING_SAFE_ACTIVITY_MAX_MESSAGES_PER_TURN,
  CODING_SAFE_ACTIVITY_MAX_PLAN_STEPS,
  CODING_SAFE_ACTIVITY_MAX_PLAN_STEP_TEXT_CHARS,
  CODING_SAFE_ACTIVITY_MAX_REASONING_UTF8_BYTES,
  CODING_SAFE_ACTIVITY_MAX_RETAINED_ANSWER_CHARS,
  CODING_SAFE_ACTIVITY_MAX_SEGMENTS_PER_MESSAGE,
  CODING_SAFE_ACTIVITY_MAX_TEXT_SEGMENT_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOLS_PER_TURN,
  CODING_SAFE_ACTIVITY_MAX_TURNS,
  CODING_SAFE_ACTIVITY_PLAN_STEP_STATES,
  CODING_SAFE_ACTIVITY_TOOL_STATES,
  CODING_SAFE_ACTIVITY_VERIFICATION_OUTCOMES,
  CODING_SAFE_ACTIVITY_MAX_MCP_TOOL_CHARS,
  CODING_SAFE_ACTIVITY_PROGRAM_KINDS,
  isCodingSafeActivityToolPresentation,
  unavailableCodingSafeActivityFeed,
  validateCodingSafeActivityAnswerPage,
  isCodingSafeActivityMessageAttachments,
  validateCodingSafeActivityFeed,
  validateCodingSafeActivityTextDeltas,
  CODING_SAFE_ACTIVITY_MAX_TEXT_DELTAS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_INPUT_CHARS,
  CODING_SAFE_ACTIVITY_CONTRACT_VERSION,
  validateCodingSafeActivityToolDetail,
  type CodingSafeActivityFeed,
  type CodingSafeActivityPlan,
} from "./coding-safe-activity.js";

function availableFeed(): CodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-safe-activity-1",
    updatedAt: "2026-07-18T17:00:00.000Z",
    turns: [
      {
        turnId: "msg_user_1",
        messages: [
          {
            messageId: "msg_user_1",
            role: "user",
            occurredAt: "2026-07-18T17:00:00.000Z",
            segments: [{ kind: "text", text: "<script>untrusted</script>", truncated: false }],
            truncated: false,
          },
          {
            messageId: "msg_assistant_1",
            role: "assistant",
            occurredAt: "2026-07-18T17:00:00.001Z",
            segments: [{ kind: "text", text: "Rendered as text only.", truncated: false }],
            truncated: false,
          },
        ],
        tools: [
          {
            callId: "call_safe_1",
            tool: "keiko_workspace_read",
            state: "running",
            occurredAt: "2026-07-18T17:00:00.002Z",
          },
        ],
        truncated: false,
      },
    ],
    truncated: false,
    droppedEventCount: 0,
  };
}

describe("coding safe-activity contract", () => {
  it("admits only bounded canonical tool presentation facts", () => {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new Error("expected available fixture");
    const turn = feed.turns[0];
    const tool = turn?.tools[0];
    if (turn === undefined || tool === undefined) throw new Error("expected tool fixture");
    const presentation = {
      bridgeDurationMs: 120,
      relativePath: "packages/ui/src/deep/Component.tsx",
      readByteCount: 80,
      totalFileLines: 400,
    };
    const withPresentation = (value: unknown): unknown => ({
      ...feed,
      turns: [{ ...turn, tools: [{ ...tool, presentation: value }] }],
    });
    expect(validateCodingSafeActivityFeed(withPresentation(presentation)).ok).toBe(true);
    expect(
      validateCodingSafeActivityFeed(
        withPresentation({ bridgeDurationMs: 2, returnedPathCount: 0 }),
      ).ok,
    ).toBe(true);
    expect(
      validateCodingSafeActivityFeed(
        withPresentation({ bridgeDurationMs: 3, refusalReason: "CONTENT_HASH_MISMATCH" }),
      ).ok,
    ).toBe(true);
    for (const exitCode of [
      0,
      1,
      127,
      -1073741819,
      Number.MIN_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
    ]) {
      expect(validateCodingSafeActivityFeed(withPresentation({ exitCode })).ok).toBe(true);
    }
    for (const invalid of [
      { ...presentation, stdout: "RAW_OUTPUT_SENTINEL" },
      { ...presentation, relativePath: "/private/absolute.ts" },
      { ...presentation, relativePath: "../escape.ts" },
      { ...presentation, relativePath: "unsafe\u202e.ts" },
      { ...presentation, bridgeDurationMs: Number.NaN },
      { ...presentation, bridgeDurationMs: Number.POSITIVE_INFINITY },
      { ...presentation, bridgeDurationMs: -1 },
      { ...presentation, readByteCount: 0.5 },
      { ...presentation, returnedPathCount: -1 },
      { ...presentation, refusalReason: "arbitrary provider text" },
      { ...presentation, exitCode: 1.5 },
      { ...presentation, exitCode: "1" },
      { ...presentation, exitCode: Number.NaN },
      { ...presentation, exitCode: Number.MIN_SAFE_INTEGER - 1 },
      { ...presentation, exitCode: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(validateCodingSafeActivityFeed(withPresentation(invalid)).ok).toBe(false);
    }
  });

  // Lab T37 (#4271): a refused Git step must not read as a succeeded call, so the card gets how it
  // really ended as a closed word; nothing outside the vocabulary may reach it.
  it("admits only the closed Git outcome vocabulary on a tool presentation", () => {
    expect([...CODING_SAFE_ACTIVITY_GIT_OUTCOMES]).toEqual([
      "completed",
      "waiting-for-approval",
      "prepared",
      "verification-failed",
      "verification-missing",
      "not-staged",
      "unsaved-changes",
      "blocked",
      "commit-protected-branch",
      "branch-invalid-name",
      "branch-protected-name",
      "branch-exists",
      "branch-not-on-base",
      "branch-not-local-checkout",
      "branch-executable-filters",
      "branch-preflight",
      "verified-commit-required",
      "remote-required",
      "github-origin-required",
      "github-connection-required",
      "changed",
      "not-done",
    ]);
    for (const gitOutcome of CODING_SAFE_ACTIVITY_GIT_OUTCOMES) {
      expect(isCodingSafeActivityToolPresentation({ gitOutcome })).toBe(true);
    }
    for (const gitOutcome of ["committed", "failed", "", null, 1, ["blocked"], "Blocked"]) {
      expect(isCodingSafeActivityToolPresentation({ gitOutcome })).toBe(false);
    }
  });

  it("accepts only closed preparation facts on the corresponding edit refusal", () => {
    const read = {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "not-text",
    };
    expect(isCodingSafeActivityToolPresentation(read)).toBe(true);
    expect(isCodingSafeActivityToolPresentation({ refusalReason: "EDIT_REVIEW_FAILED" })).toBe(
      true,
    );
    for (const invalid of [
      { ...read, refusalReason: "EDIT_REVIEW_FAILED" },
      { ...read, editPrepareCause: "guard-denied" },
      { ...read, editPrepareCause: "unknown" },
      { ...read, editReadReason: "unknown" },
      { refusalReason: "EDIT_PREPARE_FAILED", editReadReason: "denied" },
      { editPrepareCause: "binding-unavailable" },
    ]) {
      expect(isCodingSafeActivityToolPresentation(invalid)).toBe(false);
    }
  });

  it("admits only a closed program kind on a tool presentation", () => {
    for (const programKind of CODING_SAFE_ACTIVITY_PROGRAM_KINDS) {
      expect(isCodingSafeActivityToolPresentation({ programKind })).toBe(true);
    }
    for (const programKind of ["bash", "Schedule", "", null, 1, ["tool"]]) {
      expect(isCodingSafeActivityToolPresentation({ programKind })).toBe(false);
    }
  });

  it("accepts only a bounded MCP tool label", () => {
    const named = (text: unknown, truncated: unknown = false): unknown => ({
      mcpTool: { text, truncated },
    });
    expect(isCodingSafeActivityToolPresentation(named("docs_lookup"))).toBe(true);
    expect(
      isCodingSafeActivityToolPresentation(
        named("d".repeat(CODING_SAFE_ACTIVITY_MAX_MCP_TOOL_CHARS), true),
      ),
    ).toBe(true);
    for (const invalid of [
      named(""),
      named("d".repeat(CODING_SAFE_ACTIVITY_MAX_MCP_TOOL_CHARS + 1)),
      named("docs\u202elookup"),
      named("docs_lookup", "no"),
      { mcpTool: "docs_lookup" },
    ]) {
      expect(isCodingSafeActivityToolPresentation(invalid)).toBe(false);
    }
  });

  it("admits only a closed stage or unstage as the Git action of a tool presentation", () => {
    for (const gitAction of CODING_SAFE_ACTIVITY_GIT_ACTIONS) {
      expect(isCodingSafeActivityToolPresentation({ gitAction })).toBe(true);
    }
    for (const gitAction of ["commit", "Unstage", "", null, 1, ["stage"]]) {
      expect(isCodingSafeActivityToolPresentation({ gitAction })).toBe(false);
    }
  });

  it("admits a subagent's bounded texts and never beside a shed prompt (U-52)", () => {
    const text = (value: string): { text: string; truncated: boolean } => ({
      text: value,
      truncated: false,
    });
    expect(
      isCodingSafeActivityToolPresentation({
        agentName: text("explore"),
        taskDescription: text("Count test files"),
        taskPrompt: text("Count them."),
      }),
    ).toBe(true);
    expect(isCodingSafeActivityToolPresentation({ agentName: text("a".repeat(81)) })).toBe(false);
    expect(
      isCodingSafeActivityToolPresentation({ agentName: { text: "", truncated: false } }),
    ).toBe(false);
    expect(
      isCodingSafeActivityToolPresentation({ taskPrompt: text("x"), detailOmitted: true }),
    ).toBe(false);
  });

  // #4586: every call carries the arguments the model sent it, bounded, never beside a shed row.
  it("admits a call's bounded arguments, in a row and in a shed call's detail", () => {
    const input = { text: '{\n  "filePath": "src/a.ts"\n}', truncated: false };
    expect(isCodingSafeActivityToolPresentation({ input })).toBe(true);
    const longest = {
      text: "x".repeat(CODING_SAFE_ACTIVITY_MAX_TOOL_INPUT_CHARS),
      truncated: true,
    };
    expect(isCodingSafeActivityToolPresentation({ input: longest })).toBe(true);
    expect(
      isCodingSafeActivityToolPresentation({ input: { ...longest, text: `${longest.text}x` } }),
    ).toBe(false);
    expect(isCodingSafeActivityToolPresentation({ input: { text: "", truncated: false } })).toBe(
      false,
    );
    expect(isCodingSafeActivityToolPresentation({ input, detailOmitted: true })).toBe(false);
    const detail = {
      schemaVersion: CODING_SAFE_ACTIVITY_CONTRACT_VERSION,
      runId: "run-1",
      callId: "call-1",
    };
    expect(validateCodingSafeActivityToolDetail({ ...detail, input }).ok).toBe(true);
    expect(validateCodingSafeActivityToolDetail({ ...detail, input: longest, extra: 1 }).ok).toBe(
      false,
    );
    expect(validateCodingSafeActivityToolDetail({ ...detail, input: { text: 1 } }).ok).toBe(false);
  });

  it("admits only an opaque 16-hex reference as the Git proposal reference of a presentation", () => {
    expect(isCodingSafeActivityToolPresentation({ gitProposalRef: "0123456789abcdef" })).toBe(true);
    for (const gitProposalRef of ["stage-7", "0123456789ABCDEF", "0123", "", null, 1]) {
      expect(isCodingSafeActivityToolPresentation({ gitProposalRef })).toBe(false);
    }
  });

  // PERF-2: a result the runtime shortened for the model carries counts only; the lines are both
  // present or both absent, and the model cannot have kept as many lines as the output had.
  it("admits only counts as the shortened-output fact of a tool presentation", () => {
    for (const outputShortened of [
      { keptBytes: 51_200 },
      { keptBytes: 51_200, keptLines: 380, totalLines: 200_000 },
      { keptBytes: 0, keptLines: 0, totalLines: 1 },
    ]) {
      expect(isCodingSafeActivityToolPresentation({ outputShortened })).toBe(true);
    }
    for (const outputShortened of [
      true,
      {},
      { keptBytes: -1 },
      { keptBytes: 1.5 },
      { keptBytes: "1" },
      { keptBytes: 1, keptLines: 2 },
      { keptBytes: 1, totalLines: 2 },
      { keptBytes: 1, keptLines: 5, totalLines: 5 },
      { keptBytes: 1, path: "/tmp/x" },
    ]) {
      expect(isCodingSafeActivityToolPresentation({ outputShortened })).toBe(false);
    }
  });

  // #3579: a verification that could not check anything must not read as a failed one, so the card
  // gets its reason as a closed word. Nothing outside the vocabulary may reach it.
  it("admits only the closed verification outcome vocabulary on a tool presentation", () => {
    expect([...CODING_SAFE_ACTIVITY_VERIFICATION_OUTCOMES]).toEqual([
      "passed",
      "failed-check",
      "waiting-for-trust",
      "no-runnable-steps",
      "not-run",
      "isolation-unavailable",
      "runner-unavailable",
      "runner-refused",
      "scripts-refused",
      "dependencies-unavailable",
    ]);
    const feed = availableFeed();
    if (feed.availability !== "available") throw new Error("expected available fixture");
    const turn = feed.turns[0];
    const tool = turn?.tools[0];
    if (turn === undefined || tool === undefined) throw new Error("expected tool fixture");
    const withPresentation = (value: unknown): unknown => ({
      ...feed,
      turns: [{ ...turn, tools: [{ ...tool, presentation: value }] }],
    });
    for (const verificationOutcome of CODING_SAFE_ACTIVITY_VERIFICATION_OUTCOMES) {
      expect(isCodingSafeActivityToolPresentation({ verificationOutcome })).toBe(true);
      expect(
        validateCodingSafeActivityFeed(
          withPresentation({ bridgeDurationMs: 4, verificationOutcome }),
        ).ok,
      ).toBe(true);
    }
    for (const verificationOutcome of [
      "arbitrary provider text",
      "WAITING-FOR-TRUST",
      "failed",
      "succeeded",
      "",
      null,
      1,
      true,
      ["passed"],
      { outcome: "passed" },
    ]) {
      expect(isCodingSafeActivityToolPresentation({ verificationOutcome })).toBe(false);
      expect(
        validateCodingSafeActivityFeed(
          withPresentation({ bridgeDurationMs: 4, verificationOutcome }),
        ).ok,
      ).toBe(false);
    }
    // The outcome joins the closed key set; it opens no door for any other key.
    expect(
      isCodingSafeActivityToolPresentation({
        verificationOutcome: "passed",
        stdout: "RAW_OUTPUT_SENTINEL",
      }),
    ).toBe(false);
  });

  it("accepts typed turns and the complete closed tool-state vocabulary", () => {
    for (const state of CODING_SAFE_ACTIVITY_TOOL_STATES) {
      const feed = availableFeed();
      const tool = feed.availability === "available" ? feed.turns[0]?.tools[0] : undefined;
      expect(tool).toBeDefined();
      expect(
        validateCodingSafeActivityFeed({
          ...feed,
          turns:
            feed.availability === "available" && tool !== undefined
              ? [{ ...feed.turns[0], tools: [{ ...tool, state }] }]
              : [],
        }).ok,
      ).toBe(true);
    }
  });

  it("keeps hostile display text as bounded untrusted text without interpreting it", () => {
    const feed = availableFeed();
    expect(validateCodingSafeActivityFeed(feed)).toEqual({ ok: true, value: feed });
  });

  it("rejects unsafe format characters at the wire boundary", () => {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new Error("expected available fixture");
    const turn = feed.turns[0];
    const message = turn?.messages[0];
    const segment = message?.segments[0];
    if (turn === undefined || message === undefined || segment === undefined) {
      throw new Error("expected nested fixture");
    }
    for (const text of ["\u202e", "safe\u200btext"]) {
      expect(
        validateCodingSafeActivityFeed({
          ...feed,
          turns: [
            {
              ...turn,
              messages: [{ ...message, segments: [{ ...segment, text }] }],
            },
          ],
        }).ok,
      ).toBe(false);
    }
  });

  it("requires explicit truncation marks and enforces message, text, counter, and exact-key bounds", () => {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new Error("expected available fixture");
    const turn = feed.turns[0];
    const message = turn?.messages[0];
    const segment = message?.segments[0];
    expect(turn).toBeDefined();
    expect(message).toBeDefined();
    expect(segment).toBeDefined();
    if (turn === undefined || message === undefined || segment === undefined) return;

    const invalid = [
      { ...feed, unexpected: true },
      { ...feed, droppedEventCount: CODING_SAFE_ACTIVITY_MAX_DROPPED_EVENT_COUNT + 1 },
      {
        ...feed,
        turns: [
          {
            ...turn,
            messages: Array.from(
              { length: CODING_SAFE_ACTIVITY_MAX_MESSAGES_PER_TURN + 1 },
              () => message,
            ),
          },
        ],
      },
      {
        ...feed,
        turns: [
          {
            ...turn,
            messages: [
              {
                ...message,
                segments: [
                  { ...segment, text: "x".repeat(CODING_SAFE_ACTIVITY_MAX_TEXT_SEGMENT_CHARS + 1) },
                ],
              },
            ],
          },
        ],
      },
      {
        ...feed,
        turns: [
          {
            ...turn,
            messages: [{ ...message, segments: [{ kind: "text", text: "missing mark" }] }],
          },
        ],
      },
      { ...feed, updatedAt: "2026-07-18T17:00:00Z" },
    ];

    for (const value of invalid) expect(validateCodingSafeActivityFeed(value).ok).toBe(false);
  });

  it("represents restart/crash unavailability without reconstructing any turn content", () => {
    const unavailable = unavailableCodingSafeActivityFeed(
      "run-safe-activity-1",
      "2026-07-18T17:00:00.000Z",
    );
    expect(unavailable).toEqual({
      schemaVersion: "1",
      availability: "unavailable",
      runId: "run-safe-activity-1",
      updatedAt: "2026-07-18T17:00:00.000Z",
      droppedEventCount: 0,
    });
    expect(validateCodingSafeActivityFeed(unavailable).ok).toBe(true);
    expect(JSON.stringify(unavailable)).not.toMatch(/turns|messages|segments|tools/u);
  });

  it("rejects malformed feed and turn envelopes at every closed boundary", () => {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new Error("expected available fixture");
    const turn = feed.turns[0];
    if (turn === undefined) throw new Error("expected turn fixture");
    const duplicateTurn = { ...turn, messages: [], tools: [] };
    const invalid = [
      null,
      { ...feed, schemaVersion: "2" },
      { ...feed, availability: "future" },
      { ...feed, runId: "unsafe id" },
      { ...feed, droppedEventCount: -1 },
      { ...feed, droppedEventCount: 1.5 },
      { ...feed, turns: "not-an-array" },
      { ...feed, turns: Array.from({ length: CODING_SAFE_ACTIVITY_MAX_TURNS + 1 }, () => turn) },
      { ...feed, truncated: "false" },
      { ...feed, turns: [null] },
      { ...feed, turns: [{ ...turn, unexpected: true }] },
      { ...feed, turns: [{ ...turn, truncated: "false" }] },
      { ...feed, turns: [{ ...turn, messages: [{ ...turn.messages[0], truncated: true }] }] },
      { ...feed, turns: [duplicateTurn, { ...duplicateTurn }] },
    ];
    for (const value of invalid) expect(validateCodingSafeActivityFeed(value).ok).toBe(false);
  });

  it("rejects malformed messages, segments, and duplicate identities", () => {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new Error("expected available fixture");
    const turn = feed.turns[0];
    const message = turn?.messages[0];
    const segment = message?.segments[0];
    if (turn === undefined || message === undefined || segment === undefined) {
      throw new Error("expected nested fixture");
    }
    const messages = (value: unknown): CodingSafeActivityFeed => ({
      ...feed,
      turns: [{ ...turn, messages: value as never }],
    });
    const invalid = [
      messages("not-an-array"),
      messages([null]),
      messages([{ ...message, unexpected: true }]),
      messages([{ ...message, role: "system" }]),
      messages([{ ...message, occurredAt: "2026-02-30T00:00:00.000Z" }]),
      messages([{ ...message, truncated: "false" }]),
      messages([{ ...message, segments: [{ ...segment, truncated: true }] }]),
      messages([{ ...message }, { ...message }]),
      messages([{ ...message, segments: "not-an-array" }]),
      messages([
        {
          ...message,
          segments: Array.from(
            { length: CODING_SAFE_ACTIVITY_MAX_SEGMENTS_PER_MESSAGE + 1 },
            () => segment,
          ),
        },
      ]),
      messages([{ ...message, segments: [null] }]),
      messages([{ ...message, segments: [{ ...segment, unexpected: true }] }]),
      messages([{ ...message, segments: [{ ...segment, kind: "markup" }] }]),
      messages([{ ...message, segments: [{ ...segment, text: "" }] }]),
      messages([{ ...message, segments: [{ ...segment, truncated: "false" }] }]),
      messages([
        {
          ...message,
          segments: Array.from({ length: 4 }, () => ({
            ...segment,
            text: "x".repeat(CODING_SAFE_ACTIVITY_MAX_TEXT_SEGMENT_CHARS),
          })),
        },
      ]),
    ];
    for (const value of invalid) expect(validateCodingSafeActivityFeed(value).ok).toBe(false);
  });

  it("rejects malformed tools and aggregate byte-budget overflow", () => {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new Error("expected available fixture");
    const turn = feed.turns[0];
    const tool = turn?.tools[0];
    if (turn === undefined || tool === undefined) throw new Error("expected tool fixture");
    const tools = (value: unknown): CodingSafeActivityFeed => ({
      ...feed,
      turns: [{ ...turn, tools: value as never }],
    });
    const invalidTools = [
      tools("not-an-array"),
      tools(Array.from({ length: CODING_SAFE_ACTIVITY_MAX_TOOLS_PER_TURN + 1 }, () => tool)),
      tools([null]),
      tools([{ ...tool, unexpected: true }]),
      tools([{ ...tool, callId: "unsafe id" }]),
      tools([{ ...tool, tool: "x".repeat(129) }]),
      tools([{ ...tool, state: "complete" }]),
      tools([{ ...tool, occurredAt: "invalid" }]),
      tools([{ ...tool }, { ...tool }]),
    ];
    for (const value of invalidTools) {
      expect(validateCodingSafeActivityFeed(value).ok).toBe(false);
    }

    const oversizedTurns = Array.from({ length: 5 }, (_, turnIndex) => ({
      turnId: `turn_${String(turnIndex)}`,
      messages: [
        {
          messageId: `message_${String(turnIndex)}`,
          role: "assistant" as const,
          occurredAt: "2026-07-18T17:00:00.000Z",
          segments: Array.from({ length: 4 }, () => ({
            kind: "text" as const,
            text: "x".repeat(3_500),
            truncated: false,
          })),
          truncated: false,
        },
      ],
      tools: [],
      truncated: false,
    }));
    expect(validateCodingSafeActivityFeed({ ...feed, turns: oversizedTurns }).ok).toBe(false);
  });

  it("accepts a plan snapshot across the complete closed step-state vocabulary", () => {
    for (const state of CODING_SAFE_ACTIVITY_PLAN_STEP_STATES) {
      const feed = { ...availableFeed(), plan: { ...plan(), steps: [planStep({ state })] } };
      expect(validateCodingSafeActivityFeed(feed)).toEqual({ ok: true, value: feed });
    }
    const marked = {
      ...availableFeed(),
      plan: { ...plan(), steps: [planStep({ truncated: true })], truncated: true },
    };
    expect(validateCodingSafeActivityFeed(marked).ok).toBe(true);
  });

  it("rejects malformed, oversized, and inconsistently truncated plan snapshots", () => {
    const feed = availableFeed();
    const oversizedSteps = Array.from({ length: 40 }, (_, index) =>
      planStep({ text: `${String(index)}_${"x".repeat(250)}` }),
    );
    const invalidPlans: unknown[] = [
      undefined,
      { ...plan(), unexpected: true },
      { ...plan(), revision: 0 },
      { ...plan(), revision: 1.5 },
      { ...plan(), anchorMessageId: "not safe!" },
      { ...plan(), updatedAt: "2026-07-18T17:00:00Z" },
      { ...plan(), steps: {} },
      { ...plan(), steps: Array.from({ length: CODING_SAFE_ACTIVITY_MAX_PLAN_STEPS + 1 }, plan) },
      { ...plan(), steps: [planStep({ text: "" })] },
      {
        ...plan(),
        steps: [planStep({ text: "x".repeat(CODING_SAFE_ACTIVITY_MAX_PLAN_STEP_TEXT_CHARS + 1) })],
      },
      { ...plan(), steps: [planStep({ text: "hidden\u200btext" })] },
      { ...plan(), steps: [planStep({ state: "in_progress" })] },
      { ...plan(), steps: [{ ...planStep({}), unexpected: true }] },
      { ...plan(), steps: [planStep({ truncated: true })], truncated: false },
      { ...plan(), steps: oversizedSteps },
    ];
    for (const value of invalidPlans) {
      expect(validateCodingSafeActivityFeed({ ...feed, plan: value }).ok).toBe(false);
    }
  });

  // KEIKO-0749: validatePlan / validateTurn / validateMessage each call `serializedBytes` (a
  // full JSON.stringify traversal) to check the deep byte budget. Before the fix they ran that
  // call even when the structure had already failed shape validation — wasting a deep
  // traversal on a value the caller is going to reject anyway. Prove the fix skips it by
  // spying on JSON.stringify and asserting a single already-invalid message produces no
  // deep-serialise call.
  it("skips the deep JSON.stringify call when the structure has already failed (KEIKO-0749)", async () => {
    const { vi } = await import("vitest");
    const spy = vi.spyOn(JSON, "stringify");
    try {
      const invalidFeed = {
        availability: "available",
        turns: [
          {
            turnId: "turn_1",
            messages: [
              // Missing `role` → validateMessage's exactKeys / role checks fire, so the byte-budget
              // branch must be skipped (was invoked pre-fix regardless).
              {
                messageId: "msg_1",
                occurredAt: "2026-07-18T17:00:00.003Z",
                segments: [],
                truncated: false,
              },
            ],
            tools: [],
            truncated: false,
          },
        ],
        truncated: false,
      };
      const result = validateCodingSafeActivityFeed(invalidFeed);
      expect(result.ok).toBe(false);
      // JSON.stringify may still be called once at the whole-feed byte check when the shape errors
      // are gathered into an array; the KEIKO-0749 fix skips the deep serialise calls PER MESSAGE
      // when that message already failed. A pre-fix run stringified the invalid message
      // separately during validateMessage; the post-fix path emits fewer calls than the input has
      // messages+turns+plans (3 potential nested calls in this fixture).
      expect(spy.mock.calls.length).toBeLessThan(3);
    } finally {
      spy.mockRestore();
    }
  });
});

// #3878: the model's reasoning rides beside an assistant message as bounded, untrusted text.
describe("coding safe-activity contract — model reasoning", () => {
  function withAssistantReasoning(reasoning: unknown, role = "assistant"): unknown {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new TypeError("expected an available feed");
    const [turn] = feed.turns;
    if (turn === undefined) throw new TypeError("expected a turn");
    const [user, assistant] = turn.messages;
    return {
      ...feed,
      turns: [{ ...turn, messages: [user, { ...assistant, role, reasoning }] }],
    };
  }

  it("accepts bounded reasoning beside an assistant message, shortened or whole", () => {
    for (const truncated of [false, true]) {
      const feed = withAssistantReasoning({ text: "Weigh the edge case first.", truncated });
      expect(validateCodingSafeActivityFeed(feed).ok).toBe(true);
    }
    const atBound = "é".repeat(CODING_SAFE_ACTIVITY_MAX_REASONING_UTF8_BYTES / 2);
    expect(
      validateCodingSafeActivityFeed(withAssistantReasoning({ text: atBound, truncated: true })).ok,
    ).toBe(true);
  });

  it.each([
    ["on a user message", { text: "x", truncated: false }, "user"],
    ["empty", { text: "", truncated: false }, "assistant"],
    [
      "beyond its UTF-8 bound",
      { text: "é".repeat(CODING_SAFE_ACTIVITY_MAX_REASONING_UTF8_BYTES / 2 + 1), truncated: true },
      "assistant",
    ],
    ["with unsafe format characters", { text: "a\u202Eb", truncated: false }, "assistant"],
    ["with an extra key", { text: "x", truncated: false, raw: "private" }, "assistant"],
    ["without its truncation flag", { text: "x" }, "assistant"],
    ["as a bare string", "x", "assistant"],
  ] as const)("rejects reasoning %s", (_label, reasoning, role) => {
    expect(validateCodingSafeActivityFeed(withAssistantReasoning(reasoning, role)).ok).toBe(false);
  });
});

// A long answer is never cut to fit the feed: the feed names it and its pages carry it whole.
describe("coding safe-activity contract — full answer", () => {
  function withFullAnswer(fullAnswer: unknown, role = "assistant", truncated = false): unknown {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new TypeError("expected an available feed");
    const [turn] = feed.turns;
    if (turn === undefined) throw new TypeError("expected a turn");
    const [user, assistant] = turn.messages;
    return {
      ...feed,
      turns: [
        {
          ...turn,
          truncated: truncated || turn.truncated,
          messages: [user, { ...assistant, role, fullAnswer, truncated }],
        },
      ],
    };
  }

  it("accepts a whole or retention-cut full answer on an assistant message", () => {
    expect(
      validateCodingSafeActivityFeed(withFullAnswer({ length: 120_000, truncated: false })).ok,
    ).toBe(true);
    expect(
      validateCodingSafeActivityFeed(
        withFullAnswer(
          { length: CODING_SAFE_ACTIVITY_MAX_RETAINED_ANSWER_CHARS, truncated: true },
          "assistant",
          true,
        ),
      ).ok,
    ).toBe(true);
  });

  it.each([
    ["on a user message", { length: 10, truncated: false }, "user", false],
    ["of zero length", { length: 0, truncated: false }, "assistant", false],
    [
      "beyond the retention bound",
      { length: CODING_SAFE_ACTIVITY_MAX_RETAINED_ANSWER_CHARS + 1, truncated: false },
      "assistant",
      false,
    ],
    ["of fractional length", { length: 1.5, truncated: false }, "assistant", false],
    ["with an extra key", { length: 10, truncated: false, text: "raw" }, "assistant", false],
    ["without its truncation flag", { length: 10 }, "assistant", false],
    ["cut while the message claims it whole", { length: 10, truncated: true }, "assistant", false],
    ["as a bare number", 10, "assistant", false],
  ] as const)("rejects a full answer %s", (_label, fullAnswer, role, truncated) => {
    expect(validateCodingSafeActivityFeed(withFullAnswer(fullAnswer, role, truncated)).ok).toBe(
      false,
    );
  });

  function page(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      schemaVersion: "1",
      runId: "run-safe-activity-1",
      messageId: "msg_assistant_1",
      part: "answer",
      offset: 0,
      text: "## Review\n",
      length: 100,
      truncated: false,
      ...overrides,
    };
  }

  it("accepts a bounded page inside the answer and the empty page at its end", () => {
    expect(validateCodingSafeActivityAnswerPage(page({})).ok).toBe(true);
    const full = "x".repeat(CODING_SAFE_ACTIVITY_ANSWER_PAGE_MAX_CHARS);
    const length = 2 * CODING_SAFE_ACTIVITY_ANSWER_PAGE_MAX_CHARS;
    expect(validateCodingSafeActivityAnswerPage(page({ text: full, length })).ok).toBe(true);
    expect(validateCodingSafeActivityAnswerPage(page({ offset: 100, text: "" })).ok).toBe(true);
  });

  it.each([
    [
      "longer than a page",
      {
        text: "x".repeat(CODING_SAFE_ACTIVITY_ANSWER_PAGE_MAX_CHARS + 1),
        length: 2 * CODING_SAFE_ACTIVITY_ANSWER_PAGE_MAX_CHARS,
      },
    ],
    ["beyond the answer's end", { offset: 95, text: "0123456789" }],
    ["empty before the end", { offset: 10, text: "" }],
    ["at a negative offset", { offset: -1 }],
    ["with unsafe format characters", { text: "a\u202Eb" }],
    ["with an unsafe run id", { runId: "../run" }],
    ["with an extra key", { raw: "private" }],
    ["without its truncation flag", { truncated: undefined }],
    ["of another schema version", { schemaVersion: "2" }],
    ["of an unknown part", { part: "prompt" }],
    ["without its part", { part: undefined }],
  ] as const)("rejects a page %s", (_label, overrides) => {
    expect(validateCodingSafeActivityAnswerPage(page(overrides)).ok).toBe(false);
  });

  it("accepts a reasoning page", () => {
    expect(validateCodingSafeActivityAnswerPage(page({ part: "reasoning" })).ok).toBe(true);
  });

  function withFullReasoning(fullReasoning: unknown, role = "assistant"): unknown {
    const feed = withFullAnswer(undefined) as { turns: { messages: Record<string, unknown>[] }[] };
    const [turn] = feed.turns;
    const assistant = turn?.messages[1];
    if (turn === undefined || assistant === undefined) throw new TypeError("expected a message");
    const { fullAnswer: _omitted, ...rest } = assistant;
    turn.messages[1] = { ...rest, role, fullReasoning };
    return feed;
  }

  it("names whole or memory-cut reasoning on an assistant message", () => {
    expect(
      validateCodingSafeActivityFeed(withFullReasoning({ length: 20_000, truncated: false })).ok,
    ).toBe(true);
    expect(
      validateCodingSafeActivityFeed(withFullReasoning({ length: 20_000, truncated: true })).ok,
    ).toBe(true);
    expect(
      validateCodingSafeActivityFeed(withFullReasoning({ length: 10, truncated: false }, "user"))
        .ok,
    ).toBe(false);
    expect(
      validateCodingSafeActivityFeed(withFullReasoning({ length: 0, truncated: false })).ok,
    ).toBe(false);
    // A reasoning the memory bound left no room for is named empty and cut.
    expect(
      validateCodingSafeActivityFeed(withFullReasoning({ length: 0, truncated: true })).ok,
    ).toBe(true);
    expect(
      validateCodingSafeActivityFeed(withFullReasoning({ length: -1, truncated: true })).ok,
    ).toBe(false);
    expect(
      validateCodingSafeActivityFeed(
        withFullReasoning({ length: 10, text: "raw", truncated: false }),
      ).ok,
    ).toBe(false);
  });
});

// A live update carries what each model text gained as append-only deltas.
describe("coding safe-activity contract — text deltas", () => {
  const delta = { messageId: "msg_assistant_1", part: "answer", offset: 0, text: "Hello" };
  function valid(value: unknown): boolean {
    const errors: string[] = [];
    validateCodingSafeActivityTextDeltas(value, "textDeltas", errors);
    return errors.length === 0;
  }

  it("accepts bounded deltas of either part", () => {
    expect(valid([])).toBe(true);
    expect(valid([delta, { ...delta, part: "reasoning", offset: 7 }])).toBe(true);
    expect(valid(Array.from({ length: CODING_SAFE_ACTIVITY_MAX_TEXT_DELTAS }, () => delta))).toBe(
      true,
    );
  });

  it.each([
    ["too many", Array.from({ length: CODING_SAFE_ACTIVITY_MAX_TEXT_DELTAS + 1 }, () => delta)],
    ["of an unknown part", [{ ...delta, part: "prompt" }]],
    ["with empty text", [{ ...delta, text: "" }]],
    [
      "longer than a delta's bound",
      [{ ...delta, text: "x".repeat(CODING_SAFE_ACTIVITY_MAX_TEXT_DELTA_CHARS + 1) }],
    ],
    ["at a negative offset", [{ ...delta, offset: -1 }]],
    [
      "past the retention bound",
      [{ ...delta, offset: CODING_SAFE_ACTIVITY_MAX_RETAINED_ANSWER_CHARS }],
    ],
    ["with unsafe format characters", [{ ...delta, text: "a\u202Eb" }]],
    ["with an unsafe message id", [{ ...delta, messageId: "../m" }]],
    ["with an extra key", [{ ...delta, raw: 1 }]],
    ["as an object", delta],
  ] as const)("rejects deltas %s", (_label, value) => {
    expect(valid(value)).toBe(false);
  });
});

// #4491: a turn Keiko dispatched itself says so by a closed origin on its user message.
describe("coding safe-activity contract — message origin", () => {
  function withUserOrigin(origin: unknown, role = "user"): unknown {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new TypeError("expected an available feed");
    const [turn] = feed.turns;
    if (turn === undefined) throw new TypeError("expected a turn");
    const [user, assistant] = turn.messages;
    return {
      ...feed,
      turns: [{ ...turn, messages: [{ ...user, role, origin }, assistant] }],
    };
  }

  it("accepts the closed Keiko origin on a user message", () => {
    expect(validateCodingSafeActivityFeed(withUserOrigin("keiko")).ok).toBe(true);
  });

  it.each([
    ["an unknown word", "scheduler", "user"],
    ["a person-looking word", "user", "user"],
    ["on an assistant message", "keiko", "assistant"],
    ["a non-string", 1, "user"],
  ] as const)("rejects an origin that is %s", (_label, origin, role) => {
    expect(validateCodingSafeActivityFeed(withUserOrigin(origin, role)).ok).toBe(false);
  });
});

// 2026-11-29: a user message names the images and PDFs sent with it, by name and closed kind.
describe("coding safe-activity contract — message attachments", () => {
  function withAttachments(attachments: unknown, role = "user"): unknown {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new TypeError("expected an available feed");
    const [turn] = feed.turns;
    if (turn === undefined) throw new TypeError("expected a turn");
    const [user, assistant] = turn.messages;
    return {
      ...feed,
      turns: [{ ...turn, messages: [{ ...user, role, attachments }, assistant] }],
    };
  }

  it("accepts named images and PDFs on a user message", () => {
    const attachments = [
      { name: "diagram.png", kind: "image" },
      { name: "spec.pdf", kind: "document" },
    ];
    expect(validateCodingSafeActivityFeed(withAttachments(attachments)).ok).toBe(true);
    expect(isCodingSafeActivityMessageAttachments(attachments)).toBe(true);
  });

  const one = (name: unknown, kind: unknown = "image"): unknown => [{ name, kind }];
  it.each([
    ["on an assistant message", one("a.png"), "assistant"],
    ["an empty list", [], "user"],
    [
      "more than one prompt's files",
      Array.from({ length: 17 }, () => ({ name: "a", kind: "image" })),
      "user",
    ],
    ["an unknown kind", one("a.png", "video"), "user"],
    ["an empty name", one(""), "user"],
    ["a name with a line break", one("a\nb"), "user"],
    ["an overlong name", one("x".repeat(121)), "user"],
    ["a name that is not text", one(7), "user"],
    ["an extra field", [{ name: "a", kind: "image", data: "AAAA" }], "user"],
  ] as const)("rejects attachments that are %s", (_label, attachments, role) => {
    expect(validateCodingSafeActivityFeed(withAttachments(attachments, role)).ok).toBe(false);
  });
});

// The runtime's output-limit finish of an assistant turn rides on the message as the closed `true`.
describe("coding safe-activity contract — output limit", () => {
  function withFlag(value: unknown, which: 0 | 1): unknown {
    const feed = availableFeed();
    if (feed.availability !== "available") throw new TypeError("expected an available feed");
    const [turn] = feed.turns;
    if (turn === undefined) throw new TypeError("expected a turn");
    const messages = turn.messages.map((message, index) =>
      index === which ? { ...message, outputLimitReached: value } : message,
    );
    return { ...feed, turns: [{ ...turn, messages }] };
  }

  it("accepts the flag on an assistant message", () => {
    expect(validateCodingSafeActivityFeed(withFlag(true, 1)).ok).toBe(true);
  });

  it.each([
    ["false", false, 1],
    ["a string", "true", 1],
    ["on a user message", true, 0],
  ] as const)("rejects the flag when it is %s", (_label, value, which) => {
    expect(validateCodingSafeActivityFeed(withFlag(value, which)).ok).toBe(false);
  });
});

function plan(): CodingSafeActivityPlan {
  return {
    revision: 1,
    anchorMessageId: "msg_assistant_1",
    updatedAt: "2026-07-18T17:00:00.003Z",
    steps: [planStep({})],
    truncated: false,
  };
}

function planStep(
  overrides: Partial<Record<"text" | "state" | "truncated", unknown>>,
): CodingSafeActivityPlan["steps"][number] {
  return {
    text: "Read the workspace entry point",
    state: "active",
    truncated: false,
    ...overrides,
  } as CodingSafeActivityPlan["steps"][number];
}

describe("a failed call's origin from its closed state", () => {
  it("falls back to the closed state for a producer that named none", () => {
    expect(codingSafeActivityStateFailureOrigin("failed", 1)).toBe("command-failed");
    expect(codingSafeActivityStateFailureOrigin("failed", 0)).toBe("tool-error");
    expect(codingSafeActivityStateFailureOrigin("failed", undefined)).toBe("tool-error");
    expect(codingSafeActivityStateFailureOrigin("denied", undefined)).toBe("keiko-refused");
    expect(codingSafeActivityStateFailureOrigin("cancelled", undefined)).toBe("cancelled");
    expect(codingSafeActivityStateFailureOrigin("succeeded", undefined)).toBeUndefined();
  });
});
