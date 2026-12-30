import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
// Registry-linked executable proofs (#3532) for every Activity Log operation `chat-activity.ts`
// emits. There is no pre-existing co-located test file for this module (one is created here,
// following the repository's `foo.ts` -> `foo.test.ts` convention) — every proof drives the real
// exported emitter function with either the real process logger (captured via a buffered sink) or
// the module's own explicit-sink parameter, then reads back the production-computed event through
// `formatActivityLogProofLine` (this task's rule 1: no hand-built event or registration object).

import { afterEach, describe, expect, it } from "vitest";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  logGroundedToolRound,
  logChatCreationRejectionEvent,
  logChatRejectionEvent,
  logChatTurnStartedEvent,
  logChatContextSelection,
  logChatResponse,
  logGitChangeApply,
  logGitChangeDescriptionTargetDenied,
  logGitChangeTurnAuthorityEvent,
} from "./chat-activity.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { selectGatewayPromptAssembly } from "./chat-prompt-budget.js";
import { DEFAULT_CONTEXT_PROFILE } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";

function captureServerLog(): BufferedServerLogSink {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "debug" }));
  return sink;
}

afterEach(() => {
  resetServerLogger();
});

describe("chat-activity.ts Activity Log proofs (#3532)", () => {
  it("records selected skill identity and estimated contribution without instruction contents", () => {
    const sink = captureServerLog();
    const protectedSkill = {
      id: "msk_00000000-0000-4000-8000-000000000001",
      revision: 1,
      digest: "a".repeat(64),
      name: "Private synthetic name",
      body: "# Private synthetic method\nVerify the boundary.",
      byteCount: 59,
      createdAt: 1,
    };
    const assembly = selectGatewayPromptAssembly({
      protectedSkill,
      historyPrefix: [],
      historyTurnCount: 0,
      request: { content: "Synthetic request", discussionMode: undefined },
      profile: DEFAULT_CONTEXT_PROFILE,
      memoryEntries: [],
      documentContext: [],
      redactionSecrets: [],
    });
    if (assembly === undefined) throw new Error("Missing fixture assembly");
    logChatContextSelection("skill-context-proof", assembly, 0);
    const line = formatActivityLogProofLine(sink.events[0] ?? {});
    const persisted = expectActivityLogProof("chat.context.selected.budget", line);
    expect(persisted).toMatchObject({
      skillId: protectedSkill.id,
      skillRevision: 1,
      skillDigest: protectedSkill.digest,
      skillInstructionTokens: assembly.protectedSkill?.estimatedTokens,
    });
    expect(line).not.toContain(protectedSkill.name);
    expect(line).not.toContain("Verify the boundary");
  });

  it("records the standing profile and retrieved memory as counts only (#4228)", () => {
    const sink = captureServerLog();
    const assembly = selectGatewayPromptAssembly({
      historyPrefix: [],
      historyTurnCount: 0,
      request: { content: "Fasse die Quartalsergebnisse zusammen", discussionMode: undefined },
      profile: DEFAULT_CONTEXT_PROFILE,
      memoryEntries: [],
      documentContext: [],
      redactionSecrets: [],
    });
    if (assembly === undefined) throw new Error("Missing fixture assembly");
    logChatContextSelection("profile-proof", assembly, 0, undefined, {
      context: {
        enabled: true,
        text: "",
        memories: [],
        budget: { tokens: 1_200, used: 0 },
        profile: {
          entries: [
            { memoryId: "m-tables", text: "Bevorzugt Tabellen mit Rahmen." },
            { memoryId: "m-role", text: "Arbeitet als Kreditsachbearbeiterin." },
          ],
          tokens: 9,
        },
        belowFloorCount: 3,
        lexicalEvidence: { poolSize: 9, commonQueryWords: 2, floorDrops: 4 },
        profileRetrievedCount: 1,
      },
      actions: [],
    });
    const line = formatActivityLogProofLine(sink.events[0] ?? {});
    const persisted = expectActivityLogProof("chat.context.selected.budget", line);
    expect(persisted).toMatchObject({
      profileEntryCount: 2,
      profileTokens: 9,
      profileRetrievedCount: 1,
      retrievedMemoryCount: 0,
      belowFloorMemoryCount: 3,
      lexicalPoolCount: 9,
      commonQueryWordCount: 2,
      lexicalFloorDropCount: 4,
    });
    expect(line).not.toContain("Tabellen");
    expect(line).not.toContain("Kreditsachbearbeiterin");
    expect(line).not.toContain("m-tables");
  });

  it("sends a memory's earlier values to the model and logs only their count (#4223)", () => {
    const sink = captureServerLog();
    const entry = {
      memoryId: "m-now",
      bodyExcerpt: "Ich bevorzuge Tabellen mit Summenzeile.",
      inclusionReason: "semantic similarity to query",
      sourceKind: "explicit-user-instruction",
      sensitivity: "public",
      confidence: 0.8,
      status: "accepted",
      capturedAt: 1_000,
      earlierValues: ["Ab jetzt bevorzuge ich Listen mit Nummerierung."],
    } as const;
    const assembly = selectGatewayPromptAssembly({
      historyPrefix: [],
      historyTurnCount: 0,
      request: { content: "Was habe ich dir vorher genannt?", discussionMode: undefined },
      profile: DEFAULT_CONTEXT_PROFILE,
      memoryEntries: [entry],
      documentContext: [],
      redactionSecrets: [],
    });
    if (assembly === undefined) throw new Error("Missing fixture assembly");
    expect(assembly.messages.at(-1)?.content).toContain(
      "  - earlier value, since replaced: Ab jetzt bevorzuge ich Listen mit Nummerierung.",
    );
    logChatContextSelection("earlier-proof", assembly, 0, undefined, {
      context: {
        enabled: true,
        text: "",
        memories: [entry],
        budget: { tokens: 1_200, used: 0 },
      },
      actions: [],
    });
    const line = formatActivityLogProofLine(sink.events[0] ?? {});
    const persisted = expectActivityLogProof("chat.context.selected.budget", line);
    expect(persisted).toMatchObject({ retrievedMemoryCount: 1, earlierValueCount: 1 });
    expect(line).not.toContain("Listen");
    expect(line).not.toContain("Tabellen");
  });

  it("records the semantic floor only when semantic scores were used (#4228)", () => {
    const assembly = selectGatewayPromptAssembly({
      historyPrefix: [],
      historyTurnCount: 0,
      request: { content: "Wie heißt mein Team?", discussionMode: undefined },
      profile: DEFAULT_CONTEXT_PROFILE,
      memoryEntries: [],
      documentContext: [],
      redactionSecrets: [],
    });
    if (assembly === undefined) throw new Error("Missing fixture assembly");
    const context = { enabled: true, text: "", memories: [], budget: { tokens: 1_200, used: 0 } };
    const lines = [{ semanticFloor: 0.4 }, {}].map((extra) => {
      const sink = captureServerLog();
      logChatContextSelection("floor-proof", assembly, 0, undefined, {
        context: { ...context, ...extra },
        actions: [],
      });
      return expectActivityLogProof(
        "chat.context.selected.budget",
        formatActivityLogProofLine(sink.events[0] ?? {}),
      );
    });
    expect(lines[0]).toMatchObject({ semanticFloor: 0.4 });
    expect("semanticFloor" in (lines[1] ?? {})).toBe(false);
  });

  it("records no memory counts when memory was off for the turn", () => {
    const sink = captureServerLog();
    const assembly = selectGatewayPromptAssembly({
      historyPrefix: [],
      historyTurnCount: 0,
      request: { content: "private prompt", discussionMode: undefined },
      profile: DEFAULT_CONTEXT_PROFILE,
      memoryEntries: [],
      documentContext: [],
      redactionSecrets: [],
    });
    if (assembly === undefined) throw new Error("Missing fixture assembly");
    logChatContextSelection("memory-off-proof", assembly, 0, undefined, {
      context: { enabled: false, text: "", memories: [], budget: { tokens: 0, used: 0 } },
      actions: [],
    });
    const line = formatActivityLogProofLine(sink.events[0] ?? {});
    expect(expectActivityLogProof("chat.context.selected.budget", line)).not.toHaveProperty(
      "profileEntryCount",
    );
  });

  it("records a verbatim context selection with zero compaction and image costs", () => {
    const sink = captureServerLog();
    const assembly = selectGatewayPromptAssembly({
      historyPrefix: [],
      historyTurnCount: 0,
      request: { content: "private prompt", discussionMode: undefined },
      profile: DEFAULT_CONTEXT_PROFILE,
      memoryEntries: [],
      documentContext: [],
      redactionSecrets: [],
    });
    if (assembly === undefined) throw new Error("Missing fixture assembly");
    logChatContextSelection(undefined, assembly, 0, 2);
    const line = formatActivityLogProofLine(sink.events[0] ?? {});
    const persisted = expectActivityLogProof("chat.context.selected.budget", line);
    expect(persisted).toMatchObject({
      state: "verbatim",
      compactedHistoryMessages: 0,
      retainedHistoryMessages: 0,
      historyDocumentCandidates: 2,
      tokensBefore: 0,
      tokensAfter: 0,
      tokensSaved: 0,
      imageCount: 0,
      imageReserveTokens: 0,
      promptTokens: assembly.diagnostics.totalEstimatedTokens,
      inputBudget: assembly.diagnostics.profile.effectiveInputBudget,
    });
    expect(line).not.toContain("private prompt");
  });

  it("chat.creation.rejected — persists the readiness rejection reason and model kind", () => {
    const sink = captureServerLog();

    logChatCreationRejectionEvent({
      correlationId: "corr-chat-create-rejected-01",
      status: 503,
      reason: "readiness",
      modelKind: "chat",
    });

    const [event] = sink.events;
    const line = formatActivityLogProofLine(event ?? {});
    const persisted = expectActivityLogProof("chat.creation.rejected.reason", line);
    expect(persisted).toMatchObject({
      category: "gateway",
      correlationId: "corr-chat-create-rejected-01",
      status: 503,
      errorKind: "unavailable",
      reason: "readiness",
      modelKind: "chat",
      completeness: "complete",
      loss: "none",
    });
  });

  it("chat.send.rejected — persists the grounding-scope rejection reason", () => {
    const sink = captureServerLog();

    logChatRejectionEvent("chat.send.rejected", {
      correlationId: "corr-chat-send-rejected-01",
      status: 400,
      reason: "grounding-scope",
      modelKind: "chat",
    });

    const [event] = sink.events;
    const line = formatActivityLogProofLine(event ?? {});
    const persisted = expectActivityLogProof("chat.send.rejected.reason", line);
    expect(persisted).toMatchObject({
      category: "gateway",
      correlationId: "corr-chat-send-rejected-01",
      status: 400,
      errorKind: "invalid-request",
      reason: "grounding-scope",
      modelKind: "chat",
    });
  });

  it("chat.regeneration.rejected — persists the generation-failure rejection reason", () => {
    const sink = captureServerLog();

    logChatRejectionEvent("chat.regeneration.rejected", {
      correlationId: "corr-chat-regen-rejected-01",
      status: 502,
      reason: "generation",
      modelKind: "unknown",
    });

    const [event] = sink.events;
    const line = formatActivityLogProofLine(event ?? {});
    const persisted = expectActivityLogProof("chat.regeneration.rejected.reason", line);
    expect(persisted).toMatchObject({
      category: "gateway",
      correlationId: "corr-chat-regen-rejected-01",
      status: 502,
      errorKind: "internal",
      reason: "generation",
      modelKind: "unknown",
    });
  });

  it("chat.turn.started — persists the per-role message shape counts", () => {
    const sink = captureServerLog();

    logChatTurnStartedEvent("corr-chat-turn-started-01", {
      messageCount: 5,
      systemCount: 1,
      userCount: 2,
      assistantCount: 2,
      toolCount: 0,
      imageAttachmentCount: 1,
      imageAttachmentBytes: 2_048,
    });

    const [event] = sink.events;
    const line = formatActivityLogProofLine(event ?? {});
    const persisted = expectActivityLogProof("chat.turn.started.shape", line);
    expect(persisted).toMatchObject({
      category: "gateway",
      correlationId: "corr-chat-turn-started-01",
      messageCount: 5,
      systemCount: 1,
      userCount: 2,
      assistantCount: 2,
      toolCount: 0,
      imageAttachmentCount: 1,
      imageAttachmentBytes: 2_048,
    });
  });

  it("chat.response.message — links a rendered assistant to its originating request", () => {
    const sink = captureServerLog();
    const response = {
      status: 200,
      body: {
        messages: [
          { id: "user-message", role: "user", content: "private question" },
          { id: "assistant-message", role: "assistant", content: "private answer" },
        ],
      },
    };
    expect(logChatResponse(response, "chat-request")).toBe(response);
    const [event] = sink.events;
    const line = formatActivityLogProofLine(event ?? {});
    expect(expectActivityLogProof("chat.response.message.causality", line)).toMatchObject({
      correlationId: "assistant-message",
      parentCorrelationId: "chat-request",
      completeness: "complete",
      loss: "none",
    });
    expect(sink.events).toHaveLength(1);
    expect(line).not.toContain("private");
  });

  it.each([8, 128])("links valid assistant identities at the %i-character boundary", (length) => {
    const sink = captureServerLog();
    const id = "a".repeat(length);
    const response = { status: 200, body: { messages: [{ role: "assistant", id }] } };
    expect(logChatResponse(response, "chat-request")).toBe(response);
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({
      correlationId: id,
      parentCorrelationId: "chat-request",
    });
  });

  it.each([
    null,
    {},
    { messages: null },
    { messages: {} },
    { messages: [] },
    { messages: [null, false, 42, "private text", {}] },
    { messages: [{ role: "user", id: "valid-user-id" }] },
    { messages: [{ role: "assistant" }] },
    { messages: [{ role: "assistant", id: 42 }] },
    { messages: [{ role: "assistant", id: "" }] },
    { messages: [{ role: "assistant", id: "a".repeat(7) }] },
    { messages: [{ role: "assistant", id: "a".repeat(129) }] },
    { messages: [{ role: "assistant", id: "private unsafe identity" }] },
  ])("omits malformed response identities without changing the response: %j", (body) => {
    const sink = captureServerLog();
    const response = { status: 200, body };
    expect(() => logChatResponse(response, "chat-request")).not.toThrow();
    expect(logChatResponse(response, "chat-request")).toBe(response);
    expect(sink.events).toHaveLength(0);
  });

  it("pr-description.chat.turn.admitted — persists the relationship id on admission", () => {
    const sink = captureServerLog();

    logGitChangeTurnAuthorityEvent(
      "corr-pr-turn-admitted-01",
      { admitted: true },
      "relationship-abc-123",
    );

    const [event] = sink.events;
    const line = formatActivityLogProofLine(event ?? {});
    const persisted = expectActivityLogProof(
      "pr-description.chat.turn.admitted.relationship",
      line,
    );
    expect(persisted).toMatchObject({
      category: "security",
      correlationId: "corr-pr-turn-admitted-01",
      relationshipId: "relationship-abc-123",
      completeness: "complete",
      loss: "none",
    });
  });

  it("pr-description.chat.turn.denied — persists the denial reason on an expired authority", () => {
    const sink = captureServerLog();

    logGitChangeTurnAuthorityEvent(
      "corr-pr-turn-denied-01",
      { admitted: false, reason: "authority-expired" },
      "relationship-def-456",
    );

    const [event] = sink.events;
    const line = formatActivityLogProofLine(event ?? {});
    const persisted = expectActivityLogProof("pr-description.chat.turn.denied.reason", line);
    expect(persisted).toMatchObject({
      category: "security",
      correlationId: "corr-pr-turn-denied-01",
      relationshipId: "relationship-def-456",
      reason: "authority-expired",
      errorKind: "validation-failed",
    });
  });

  it("git-change.chat.description-target.denied — persists the reader-unauthorized denial", () => {
    const sink = createBufferedServerLogSink();

    logGitChangeDescriptionTargetDenied(sink, "corr-target-denied-01", "reader-unauthorized");

    const [event] = sink.events;
    const line = formatActivityLogProofLine(event ?? {});
    const persisted = expectActivityLogProof(
      "git-change.chat.description-target.denied.reason",
      line,
    );
    expect(persisted).toMatchObject({
      category: "security",
      correlationId: "corr-target-denied-01",
      reason: "reader-unauthorized",
      errorKind: "authority-denied",
    });
  });

  it("git-change.chat.apply — persists the preview outcome", () => {
    const sink = createBufferedServerLogSink();

    logGitChangeApply(sink, "corr-git-apply-01", "preview");

    const [event] = sink.events;
    const line = formatActivityLogProofLine(event ?? {});
    const persisted = expectActivityLogProof("git-change.chat.apply.outcome", line);
    expect(persisted).toMatchObject({
      category: "process",
      correlationId: "corr-git-apply-01",
      outcome: "preview",
      completeness: "complete",
      loss: "none",
    });
  });
});

// #3557: a readiness refusal names the refused model and the state that refused it, so a refusal
// without any check in this process is never mistaken for a failed live check.
describe("chat rejection readiness evidence (#3557)", () => {
  it.each(["unobserved", "not-ready"] as const)(
    "chat.regeneration.rejected — persists the %s readiness observation with the model digest",
    (readinessObservation) => {
      const sink = captureServerLog();

      logChatRejectionEvent("chat.regeneration.rejected", {
        correlationId: "corr-chat-regen-readiness-01",
        status: 400,
        reason: "readiness",
        modelKind: "chat",
        modelIdDigest: "0123456789abcdef",
        readinessObservation,
      });

      const [event] = sink.events;
      const persisted = expectActivityLogProof(
        "chat.regeneration.rejected.reason",
        formatActivityLogProofLine(event ?? {}),
      );
      expect(persisted).toMatchObject({
        correlationId: "corr-chat-regen-readiness-01",
        errorKind: "unavailable",
        reason: "readiness",
        modelIdDigest: "0123456789abcdef",
        readinessObservation,
      });
    },
  );

  // #3557 review: a model id is operator-chosen text that no check proves body-free, so a rejection
  // carries it only as a digest. `model-id-evidence.test.ts` proves the projection; this proves
  // chat-activity.ts emits what it is handed and never a raw id.
  it("chat.creation.rejected — persists the model only as its digest", () => {
    const sink = captureServerLog();

    logChatCreationRejectionEvent({
      correlationId: "corr-chat-create-model-digest",
      status: 400,
      reason: "configuration",
      modelKind: "unknown",
      modelIdDigest: "0123456789abcdef",
    });

    const [event] = sink.events;
    const persisted = expectActivityLogProof(
      "chat.creation.rejected.reason",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(persisted).toMatchObject({ modelIdDigest: "0123456789abcdef" });
    expect(persisted).not.toHaveProperty("modelId");
  });

  it("chat.creation.rejected — bounds an overlong modelIdDigest to the operation's 16 characters", () => {
    const sink = captureServerLog();

    logChatCreationRejectionEvent({
      correlationId: "corr-chat-create-digest-long",
      status: 400,
      reason: "configuration",
      modelKind: "unknown",
      modelIdDigest: "a".repeat(30),
    });

    const [event] = sink.events;
    expect(event?.extra?.modelIdDigest).toBe("a".repeat(16));
  });
});

it("records the requirement coverage a grounded tool round was told, as counts only (#4179)", () => {
  const sink = captureServerLog();
  logGroundedToolRound("coverage-proof", 1, 2, { unitCount: 41, shownCount: 13 });
  logGroundedToolRound("coverage-proof", 0, 1);
  const lines = sink.events.map((entry) => formatActivityLogProofLine(entry));
  const told = expectActivityLogProof(
    "chat.grounded-tool-round.completed.schedule",
    lines[0] ?? "",
  );
  const plain = expectActivityLogProof(
    "chat.grounded-tool-round.completed.schedule",
    lines[1] ?? "",
  );
  expect(told).toMatchObject({ requirementUnitCount: 41, excerptRequirementCount: 13 });
  expect(plain).not.toHaveProperty("requirementUnitCount");
  expect(plain).not.toHaveProperty("excerptRequirementCount");
});

it("reconstructs mixed tool rounds and the shared remaining synthesis ceiling without payloads", () => {
  const sink = captureServerLog();
  logGroundedToolRound("mixed-schedule-proof", 1, 2);
  logGroundedToolRound("mixed-schedule-proof", 0, 1);
  const lines = sink.events.map((entry) => formatActivityLogProofLine(entry));
  expect(lines).toHaveLength(2);
  const first = expectActivityLogProof(
    "chat.grounded-tool-round.completed.schedule",
    lines[0] ?? "",
  );
  const second = expectActivityLogProof(
    "chat.grounded-tool-round.completed.schedule",
    lines[1] ?? "",
  );
  expect(first).toMatchObject({
    phase: "orchestration",
    toolCallCount: 1,
    remainingSynthesisCalls: 2,
  });
  expect(second).toMatchObject({
    phase: "synthesis",
    toolCallCount: 0,
    remainingSynthesisCalls: 1,
  });
});
