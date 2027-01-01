import { describe, expect, it, vi } from "vitest";
import { GITHUB_ISSUE_REFERENCE_MAX_CHARS } from "./github-issue-reference.js";
import { CODING_WORKBENCH_RUNTIME_EVENT_KINDS } from "./coding-workbench.js";
import { CODING_WORKBENCH_RUNTIME_FAILURE_CODES } from "./coding-workbench-runtime-constants.js";
import {
  CODING_WORKBENCH_UNPROTECTED_REASONS,
  CODING_SESSION_READ_FAILURE_CODES,
  CODING_WORKBENCH_AGENTS,
  CODING_WORKBENCH_BUILT_IN_COMMAND_NAMES,
  CODING_WORKBENCH_COMMAND_DESCRIPTION_MAX_CHARS,
  CODING_WORKBENCH_COMMANDS_MAX,
  CODING_WORKBENCH_GATEWAY_EVENT_KINDS,
  CODING_WORKBENCH_STOP_CAUSES,
  CODING_WORKBENCH_VERIFICATION_GAPS,
  CODING_WORKBENCH_ISSUE_NUMBER_MAX,
  CODING_WORKBENCH_PROMPT_DELIVERIES,
  CODING_WORKBENCH_PROMPT_REFERENCE_PATH_MAX_CHARS,
  CODING_WORKBENCH_PROMPT_REFERENCES_MAX,
  CODING_WORKBENCH_RUNTIME_APPROVAL_DECISIONS,
  CODING_WORKBENCH_RUNTIME_INBOX_ACTIONS,
  CODING_WORKBENCH_RUNTIME_INBOX_ITEMS_MAX,
  CODING_WORKBENCH_RUNTIME_INBOX_PREVIEW_MAX_CHARS,
  CODING_WORKBENCH_RUNTIME_PREFERENCES,
  CODING_WORKBENCH_RUNTIME_SSE_EVENT_KINDS,
  CODING_WORKBENCH_RUNTIME_UNAVAILABLE_REASONS,
  DEFAULT_CODING_WORKBENCH_AGENT,
  isCodingWorkbenchAgent,
  isCodingWorkbenchCommandName,
  isCodingWorkbenchMentionName,
  isCodingWorkbenchPromptDelivery,
  isCodingWorkbenchPromptReferencePath,
  isCodingWorkbenchRuntimeInboxAction,
  isCodingWorkbenchRuntimeInboxItemId,
  parseCodingWorkbenchCommandRequest,
  parseCodingWorkbenchPromptMentions,
  parseCodingWorkbenchPromptReferences,
  isCodingWorkbenchPromptAttachedFile,
  CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES,
  parseCodingWorkbenchRuntimeApprovalDecisionRequest,
  parseCodingWorkbenchRuntimeFollowUpRequest,
  parseCodingWorkbenchRuntimeInboxRequest,
  parseCodingWorkbenchRuntimeReadinessRequest,
  parseCodingWorkbenchRuntimeResumeRequest,
  parseCodingWorkbenchRuntimeResearchRevokeRequest,
  parseCodingWorkbenchRuntimeRetryRequest,
  parseCodingWorkbenchRuntimeStartRequest,
  parseCodingWorkbenchRuntimeStopRequest,
  parseCodingWorkbenchRuntimeTakeoverRequest,
  unpairedCodingWorkbenchRuntimeCommandsChannelPayload,
  unpairedCodingWorkbenchRuntimeInboxChannelPayload,
  validateCodingWorkbenchRuntimeCommandsChannelPayload,
  validateCodingWorkbenchRuntimeInboxChannelPayload,
  validateCodingWorkbenchRuntimeSnapshot,
  validateCodingWorkbenchRuntimeReadiness,
  validateCodingWorkbenchRuntimeSseEvent,
  validateCodingWorkbenchRuntimeStatus,
  codingWorkbenchKnowledgeScopeKey,
  CODING_WORKBENCH_KNOWLEDGE_SCOPES_MAX,
  parseCodingWorkbenchRunMemoriesChannelPayload,
} from "./coding-workbench-runtime-api.js";

const AT = "2026-07-13T12:00:00.000Z";

// Closed terminal causes for the run's bounds, model calls and session resumption.
const TERMINAL_RUN_CAUSES = [
  "prompt-allowance-exhausted",
  "envelope-duration-exhausted",
  "output-exhausted-repeated",
  "provider-unavailable",
  "model-turn-failed",
  ...CODING_SESSION_READ_FAILURE_CODES,
] as const;

// A retry states the person's Project Memory choice, as the Workbench's composer does.
// A Workbench Retry states its whole selection (R6, #4698).
const SELECTION = {
  projectMemory: { enabled: true },
  jiraPodId: null,
  githubPodId: null,
  knowledgeScopes: [],
  connectorScopes: [],
  mcpServers: "all-enabled",
} as const;

function withSelection<T extends object>(input: T): T & { selection: typeof SELECTION } {
  return { selection: SELECTION, ...input };
}

describe("Coding Workbench runtime API contracts", () => {
  it("requires the repository the person sees, exact-keyed and bounded", () => {
    const start = {
      requestId: "request-1",
      taskIntent: "Fix issue",
      requestedMode: "supervised-coding",
    };
    const expectedWorkspace = { root: "/work/repository-b" };
    expect(parseCodingWorkbenchRuntimeStartRequest({ ...start, expectedWorkspace })).toEqual({
      ok: true,
      value: { ...start, expectedWorkspace },
    });
    expect(parseCodingWorkbenchRuntimeStartRequest(start)).toMatchObject({ ok: false });
    // The branch the window showed the checkout on (#4681): optional, and kept as stated.
    const onBranch = { root: "/work/repository-b", branch: "main" };
    expect(
      parseCodingWorkbenchRuntimeStartRequest({ ...start, expectedWorkspace: onBranch }),
    ).toEqual({ ok: true, value: { ...start, expectedWorkspace: onBranch } });
    for (const bad of [
      {},
      { root: "" },
      { root: "   " },
      { root: 7 },
      { root: "/a\0b" },
      { root: "/".padEnd(4097, "x") },
      { root: "/work/b", workspaceId: "ws-1" },
      { root: "/work/b", branch: "" },
      { root: "/work/b", branch: 7 },
      { root: "/work/b", branch: "a\0b" },
    ]) {
      expect(
        parseCodingWorkbenchRuntimeStartRequest({ ...start, expectedWorkspace: bad }),
      ).toMatchObject({ ok: false });
    }
  });

  // Refused before any run exists, so no run snapshot (whose failure_code column is a closed list)
  // can ever carry it: it is a start-only refusal, not a run failure code.
  it("keeps the selection-mismatch refusal out of the persisted run failure codes", () => {
    expect(CODING_WORKBENCH_RUNTIME_FAILURE_CODES).not.toContain("workspace-selection-mismatch");
  });

  it("accepts only a bounded preview precondition attached to an issue intent", () => {
    const start = {
      requestId: "request-1",
      taskIntent: "Fix issue",
      requestedMode: "supervised-coding",
      expectedWorkspace: { root: "/work/repository-b" },
    };
    const accepted = { ...start, issueRef: "#42", expectedIssueBindingDigest: "a".repeat(64) };
    expect(parseCodingWorkbenchRuntimeStartRequest(accepted)).toEqual({
      ok: true,
      value: accepted,
    });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({ ...accepted, issuePurpose: "context" }),
    ).toMatchObject({
      ok: true,
    });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({ ...start, issuePurpose: "context" }),
    ).toMatchObject({
      ok: false,
    });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        ...start,
        expectedIssueBindingDigest: accepted.expectedIssueBindingDigest,
      }),
    ).toMatchObject({ ok: false });
    for (const expectedIssueBindingDigest of ["", "a".repeat(63), "A".repeat(64), {}, null]) {
      expect(
        parseCodingWorkbenchRuntimeStartRequest({ ...accepted, expectedIssueBindingDigest }),
      ).toMatchObject({ ok: false });
    }
  });

  // S03 (#3904): a fork names the task to fork and, optionally, the message to fork before.
  it("accepts a fork of a task, with or without a message, and nothing else about it", () => {
    const start = {
      requestId: "request-1",
      taskIntent: "Try another approach",
      requestedMode: "supervised-coding",
      expectedWorkspace: { root: "/work/repository-b" },
    };
    const wholeTask = { ...start, fork: { taskId: "chat-source-1" } };
    const beforeMessage = {
      ...start,
      fork: { taskId: "chat-source-1", beforeMessageId: "message-7" },
    };

    expect(parseCodingWorkbenchRuntimeStartRequest(wholeTask)).toEqual({
      ok: true,
      value: wholeTask,
    });
    expect(parseCodingWorkbenchRuntimeStartRequest(beforeMessage)).toEqual({
      ok: true,
      value: beforeMessage,
    });
    expect(parseCodingWorkbenchRuntimeRetryRequest(beforeMessage)).toMatchObject({
      ok: true,
    });
  });

  it.each([
    ["a fork that is not an object", "chat-source-1"],
    ["a fork without a task", {}],
    ["a fork of an unsafe task id", { taskId: "../source" }],
    ["a fork of an oversized task id", { taskId: "a".repeat(129) }],
    ["a fork before an unsafe message id", { taskId: "chat-source-1", beforeMessageId: "a b" }],
    ["a fork carrying a session id", { taskId: "chat-source-1", sessionId: "ses_forged" }],
    ["a fork carrying a forged boundary", { taskId: "chat-source-1", boundary: "end" }],
  ])("rejects %s", (_name, fork) => {
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        requestId: "request-1",
        taskIntent: "Try another approach",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: "/work/repository-b" },
        fork,
      }),
    ).toMatchObject({ ok: false });
  });

  it("rejects a fork that also continues a conversation", () => {
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        requestId: "request-1",
        taskIntent: "Try another approach",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: "/work/repository-b" },
        conversationId: "chat-source-1",
        fork: { taskId: "chat-source-1" },
      }),
    ).toEqual({ ok: false, errors: ["fork cannot continue a conversation"] });
  });

  it("accepts browser start intent only and rejects forged runtime authority", () => {
    const start = {
      requestId: "request-1",
      taskIntent: "Investigate the failing unit test",
      requestedMode: "supervised-coding",
      expectedWorkspace: { root: "/work/repository-b" },
      runtimePreference: "managed-gateway",
    };

    expect(parseCodingWorkbenchRuntimeStartRequest(start)).toEqual({ ok: true, value: start });
    // A retry body states no selection: it inherits its predecessor's frozen one whole (R6, #4698
    // review), and a selection or a separate selection field is never read from a retry.
    expect(parseCodingWorkbenchRuntimeRetryRequest(start)).toEqual({ ok: true, value: start });
    expect(parseCodingWorkbenchRuntimeRetryRequest(withSelection(start)).ok).toBe(false);
    expect(
      parseCodingWorkbenchRuntimeRetryRequest({ ...start, projectMemory: { enabled: true } }).ok,
    ).toBe(false);
    expect(parseCodingWorkbenchRuntimeStartRequest({ ...start, taskIntent: "" })).toMatchObject({
      ok: false,
    });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        ...start,
        runtimePreference: "keiko-model-gateway",
      }),
    ).toMatchObject({ ok: false });
    for (const field of [
      "root",
      "path",
      "projectRoot",
      "argv",
      "environment",
      "endpoint",
      "credentials",
      "authorityEnvelope",
      "capabilities",
      "budget",
      "deploymentCeiling",
      "modelSource",
      "runtimeSource",
      "profileId",
      "memory",
      "memoryScope",
      "projectId",
      "projectMemoryScope",
      "userMemory",
    ]) {
      expect(
        parseCodingWorkbenchRuntimeStartRequest({ ...start, [field]: "forged" }),
      ).toMatchObject({
        ok: false,
      });
    }
  });

  // #3903 AC1: a follow-up may name a custom primary agent the run lists; a start names a built-in.
  it("admits a custom primary agent name on a follow-up only, never a reserved one", () => {
    expect(isCodingWorkbenchAgent("reviewer")).toBe(true);
    expect(isCodingWorkbenchAgent("docs-writer.v2")).toBe(true);
    for (const reserved of [
      "general",
      "explore",
      "compaction",
      "title",
      "summary",
      "Plan",
      "BUILD",
    ])
      expect(isCodingWorkbenchAgent(reserved), reserved).toBe(false);
    const followUp = { requestId: "request-1", expectedRevision: 3, taskIntent: "Review it" };
    expect(parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, agent: "reviewer" })).toEqual({
      ok: true,
      value: { ...followUp, agent: "reviewer" },
    });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        requestId: "request-1",
        taskIntent: "Review it",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: "/work/repository-b" },
        agent: "reviewer",
      }),
    ).toEqual({ ok: false, errors: ["agent is invalid"] });
  });

  it("validates the commands channel's custom primary agents like the mentionable ones", () => {
    expect(
      validateCodingWorkbenchRuntimeCommandsChannelPayload({
        session: "active",
        primaryAgents: [{ name: "reviewer", description: "Reviews" }],
      }).ok,
    ).toBe(true);
    for (const primaryAgents of [[{ name: "bad name" }], [{ name: "a" }, { name: "a" }], "x"])
      expect(
        validateCodingWorkbenchRuntimeCommandsChannelPayload({ session: "active", primaryAgents })
          .ok,
        JSON.stringify(primaryAgents),
      ).toBe(false);
    expect(
      validateCodingWorkbenchRuntimeCommandsChannelPayload({
        session: "unpaired",
        primaryAgents: [],
      }).ok,
    ).toBe(false);
  });

  it("keeps the selectable primary agents a closed vocabulary", () => {
    expect(CODING_WORKBENCH_AGENTS).toEqual(["build", "plan"]);
    expect(DEFAULT_CODING_WORKBENCH_AGENT).toBe("build");
    expect(CODING_WORKBENCH_AGENTS).toContain(DEFAULT_CODING_WORKBENCH_AGENT);
    expect(Object.isFrozen(CODING_WORKBENCH_AGENTS)).toBe(true);
    expect(CODING_WORKBENCH_AGENTS.every(isCodingWorkbenchAgent)).toBe(true);
    for (const forged of ["", "Build", "PLAN", "general", "explore", "build ", 1, null, {}, []]) {
      expect(isCodingWorkbenchAgent(forged), JSON.stringify(forged)).toBe(false);
    }
  });

  it("accepts an optional primary agent on start and retry and refuses any other value", () => {
    const start = {
      requestId: "request-1",
      taskIntent: "Plan the migration before touching a file",
      requestedMode: "supervised-coding",
      expectedWorkspace: { root: "/work/repository-b" },
    };
    for (const agent of CODING_WORKBENCH_AGENTS) {
      expect(parseCodingWorkbenchRuntimeStartRequest({ ...start, agent })).toEqual({
        ok: true,
        value: { ...start, agent },
      });
      expect(parseCodingWorkbenchRuntimeRetryRequest({ ...start, agent })).toMatchObject({
        ok: true,
      });
    }
    expect(parseCodingWorkbenchRuntimeStartRequest(start)).toEqual({ ok: true, value: start });
    for (const agent of ["", "Plan", "general", "build,plan", 1, null, false, {}]) {
      expect(
        parseCodingWorkbenchRuntimeStartRequest({ ...start, agent }),
        JSON.stringify(agent),
      ).toEqual({
        ok: false,
        errors: ["agent is invalid"],
      });
    }
  });

  it("accepts only the project-memory enabled flag from the browser", () => {
    const start = {
      requestId: "request-1",
      taskIntent: "Use project memory for the repository",
      requestedMode: "supervised-coding",
      expectedWorkspace: { root: "/work/repository-b" },
      projectMemory: { enabled: true },
    };

    expect(parseCodingWorkbenchRuntimeStartRequest(start)).toEqual({ ok: true, value: start });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        ...start,
        projectMemory: { enabled: false },
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        ...start,
        projectMemory: { enabled: "true" },
      }),
    ).toMatchObject({ ok: false });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        ...start,
        projectMemory: { enabled: true, scopes: ["forged"] },
      }),
    ).toMatchObject({ ok: false });
  });

  it("accepts only a Jira Pod id as the run's explicit Jira selection (#3907)", () => {
    const start = {
      requestId: "request-1",
      taskIntent: "Implement the ticket and report back",
      requestedMode: "supervised-coding",
      expectedWorkspace: { root: "/work/repository-b" },
    };
    const podId = "0d6c5d3e-7a41-4f0e-9a52-3c1f8e4b7a10";

    expect(parseCodingWorkbenchRuntimeStartRequest({ ...start, jiraPodId: podId })).toEqual({
      ok: true,
      value: { ...start, jiraPodId: podId },
    });
    expect(parseCodingWorkbenchRuntimeStartRequest(start)).toEqual({ ok: true, value: start });
    for (const jiraPodId of [
      "",
      "pod-1",
      "https://jira.example.com",
      `${podId} `,
      podId.toUpperCase(),
      1,
      null,
      {},
    ]) {
      expect(
        parseCodingWorkbenchRuntimeStartRequest({ ...start, jiraPodId }),
        JSON.stringify(jiraPodId),
      ).toEqual({ ok: false, errors: ["jiraPodId is invalid"] });
    }
  });

  it("keeps approval decisions and run controls closed", () => {
    expect(CODING_WORKBENCH_RUNTIME_APPROVAL_DECISIONS).toEqual(["approved", "denied"]);
    expect(CODING_WORKBENCH_RUNTIME_PREFERENCES).toEqual(["managed-gateway", "codex-subscription"]);
    expect(
      parseCodingWorkbenchRuntimeApprovalDecisionRequest({
        requestId: "permission-1",
        expectedRevision: 3,
        decision: "approved",
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseCodingWorkbenchRuntimeApprovalDecisionRequest({
        requestId: "permission-1",
        expectedRevision: 3,
        decision: "approve-all",
      }),
    ).toMatchObject({ ok: false });
    expect(
      parseCodingWorkbenchRuntimeApprovalDecisionRequest({
        requestId: "permission-1",
        expectedRevision: 3,
        decision: "approved",
        grantScope: "task",
        commandTemplateId: "verify.typecheck",
        safeArgumentClasses: ["frozen-argv"],
      }),
    ).toEqual({
      ok: true,
      value: {
        requestId: "permission-1",
        expectedRevision: 3,
        decision: "approved",
        grantScope: "task",
        commandTemplateId: "verify.typecheck",
        safeArgumentClasses: ["frozen-argv"],
      },
    });
    expect(
      parseCodingWorkbenchRuntimeApprovalDecisionRequest({
        requestId: "permission-1",
        expectedRevision: 3,
        decision: "denied",
        grantScope: "task",
      }),
    ).toMatchObject({ ok: false });
    expect(
      parseCodingWorkbenchRuntimeApprovalDecisionRequest({
        requestId: "permission-1",
        expectedRevision: 3,
        decision: "denied",
        reason: "unbounded browser text is forbidden",
      }),
    ).toMatchObject({ ok: false });
    expect(
      parseCodingWorkbenchRuntimeApprovalDecisionRequest({
        requestId: "permission-1",
        expectedRevision: -1,
        decision: "denied",
      }),
    ).toMatchObject({ ok: false });

    expect(parseCodingWorkbenchRuntimeStopRequest({ requestId: "request-3" })).toMatchObject({
      ok: true,
    });
    expect(parseCodingWorkbenchRuntimeTakeoverRequest({ requestId: "request-3" })).toMatchObject({
      ok: true,
    });
    expect(
      parseCodingWorkbenchRuntimeTakeoverRequest({
        requestId: "request-3",
        runId: "forged-path-value",
      }),
    ).toMatchObject({ ok: false });
    expect(parseCodingWorkbenchRuntimeStopRequest({ requestId: "../forged" })).toMatchObject({
      ok: false,
    });
    expect(
      parseCodingWorkbenchRuntimeResumeRequest({
        requestId: "request-3",
        requestedMode: "governed-assist",
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseCodingWorkbenchRuntimeResumeRequest({
        requestId: "request-3",
        requestedMode: "unbounded",
      }),
    ).toMatchObject({ ok: false });
  });

  it("accepts only a content-free requested mode for runtime readiness", () => {
    const request = { requestedMode: "supervised-coding" };
    expect(parseCodingWorkbenchRuntimeReadinessRequest(request)).toEqual({
      ok: true,
      value: request,
    });
    for (const field of ["endpoint", "workspaceRoot", "authority", "profileId"]) {
      expect(
        parseCodingWorkbenchRuntimeReadinessRequest({ ...request, [field]: "forged" }),
      ).toMatchObject({ ok: false });
    }
  });

  it("validates server-owned readiness as the fail-closed effective mode projection", () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "supervised-coding",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified",
      selectableAgents: ["build"],
    };
    expect(validateCodingWorkbenchRuntimeReadiness(readiness)).toEqual({
      ok: true,
      value: readiness,
    });
    expect(
      validateCodingWorkbenchRuntimeReadiness({
        ...readiness,
        effectiveMode: "supervised-coding",
      }),
    ).toMatchObject({ ok: false });
    // #2386: the server may confirm a NARROWER effective mode than the request/ceiling clamp —
    // the mode-change gate anchors it to the live run — but never a wider one.
    expect(
      validateCodingWorkbenchRuntimeReadiness({
        schemaVersion: "1",
        requestedMode: "autonomous-delivery",
        deploymentCeiling: "autonomous-delivery",
        effectiveMode: "supervised-coding",
        runtimeAvailable: true,
        runtimeEvidenceClass: "platform-qualified",
        selectableAgents: ["build"],
      }),
    ).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeReadiness({ ...readiness, runtimeAvailable: "yes" }),
    ).toMatchObject({ ok: false });
  });

  // U-37: a window reloaded with "Ask for approval" selected while its live run holds Full access is
  // told what the run holds. Only an answer the server marks as anchored to the live run may exceed
  // the request, and no answer may exceed the deployment ceiling.
  it("accepts an effective mode wider than the request only when anchored to the live run", () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "governed-assist",
      deploymentCeiling: "autonomous-delivery",
      effectiveMode: "autonomous-delivery",
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified",
      selectableAgents: ["build"],
    };
    expect(validateCodingWorkbenchRuntimeReadiness(readiness)).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeReadiness({ ...readiness, liveRunAnchored: true }),
    ).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeReadiness({ ...readiness, liveRunAnchored: false }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeReadiness({
        ...readiness,
        deploymentCeiling: "supervised-coding",
        liveRunAnchored: true,
      }),
    ).toMatchObject({ ok: false });
  });

  // #4068: the work locations a runtime can confine are a closed, nonempty set without repeats.
  it("validates the offered work locations as a closed nonempty set", () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "supervised-coding",
      deploymentCeiling: "supervised-coding",
      effectiveMode: "supervised-coding",
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified",
      selectableAgents: ["build"],
    };
    for (const executionLocations of [["worktree"], ["local", "worktree"], undefined]) {
      expect(
        validateCodingWorkbenchRuntimeReadiness({ ...readiness, executionLocations }),
      ).toMatchObject({ ok: true });
    }
    for (const executionLocations of [[], ["worktree", "worktree"], ["remote"], "worktree"]) {
      expect(validateCodingWorkbenchRuntimeReadiness({ ...readiness, executionLocations })).toEqual(
        { ok: false, errors: ["executionLocations is invalid"] },
      );
    }
  });

  it("validates the server-computed selectable agents as a closed list that keeps the default", () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "supervised-coding",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified",
    };
    for (const selectableAgents of [["build"], ["build", "plan"], ["plan", "build"]]) {
      expect(
        validateCodingWorkbenchRuntimeReadiness({ ...readiness, selectableAgents }),
        JSON.stringify(selectableAgents),
      ).toEqual({ ok: true, value: { ...readiness, selectableAgents } });
    }
    // An unavailable runtime still names the agents its profile could honour.
    expect(
      validateCodingWorkbenchRuntimeReadiness({
        schemaVersion: "1",
        requestedMode: "supervised-coding",
        deploymentCeiling: "governed-assist",
        effectiveMode: "governed-assist",
        runtimeAvailable: false,
        runtimeUnavailableReason: "runtime-unqualified",
        selectableAgents: ["build"],
      }),
    ).toMatchObject({ ok: true });
    // Fail closed: an absent, malformed, duplicated, unknown or default-less list is refused, so a
    // payload that could advertise an agent the contract does not know never reaches the browser.
    for (const selectableAgents of [
      undefined,
      null,
      "build",
      [],
      ["plan"],
      ["build", "build"],
      ["build", "plan", "plan"],
      ["build", "general"],
      ["build", "Plan"],
      ["build", "plan", "explore"],
      ["build", 1],
      [["build"]],
      { 0: "build" },
    ]) {
      const candidate = { ...readiness, selectableAgents };
      expect(
        validateCodingWorkbenchRuntimeReadiness(candidate),
        `list ${JSON.stringify(selectableAgents)}`,
      ).toMatchObject({ ok: false });
    }
    expect(
      validateCodingWorkbenchRuntimeReadiness({ ...readiness, selectableAgents: ["plan"] }),
    ).toEqual({ ok: false, errors: ["selectableAgents must include the default agent"] });
    expect(
      validateCodingWorkbenchRuntimeReadiness({ ...readiness, selectableAgents: ["build", "x"] }),
    ).toEqual({ ok: false, errors: ["selectableAgents is invalid"] });
  });

  it("binds the unavailable reason to the availability boolean in both directions", () => {
    const available = {
      schemaVersion: "1",
      requestedMode: "supervised-coding",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified",
      selectableAgents: ["build"],
    };
    const availableWithoutEvidence = {
      schemaVersion: available.schemaVersion,
      requestedMode: available.requestedMode,
      deploymentCeiling: available.deploymentCeiling,
      effectiveMode: available.effectiveMode,
      runtimeAvailable: available.runtimeAvailable,
      selectableAgents: available.selectableAgents,
    };
    const unavailable = {
      ...availableWithoutEvidence,
      runtimeAvailable: false,
      runtimeUnavailableReason: "payload-missing",
    };
    expect(validateCodingWorkbenchRuntimeReadiness(unavailable)).toEqual({
      ok: true,
      value: unavailable,
    });
    expect(
      validateCodingWorkbenchRuntimeReadiness({
        ...availableWithoutEvidence,
        runtimeAvailable: false,
      }),
    ).toEqual({
      ok: false,
      errors: ["runtimeUnavailableReason is required when the runtime is unavailable"],
    });
    expect(
      validateCodingWorkbenchRuntimeReadiness({
        ...available,
        runtimeUnavailableReason: "payload-missing",
      }),
    ).toEqual({
      ok: false,
      errors: ["runtimeUnavailableReason must be absent when the runtime is available"],
    });
    expect(
      validateCodingWorkbenchRuntimeReadiness({
        ...unavailable,
        runtimeUnavailableReason: "helper-exploded",
      }),
    ).toEqual({ ok: false, errors: ["runtimeUnavailableReason is invalid"] });
    for (const reason of CODING_WORKBENCH_RUNTIME_UNAVAILABLE_REASONS) {
      expect(
        validateCodingWorkbenchRuntimeReadiness({
          ...unavailable,
          runtimeUnavailableReason: reason,
        }),
      ).toMatchObject({ ok: true });
    }
  });

  it("binds Windows process tracking to a run with the missing guard marker", () => {
    const snapshot = {
      schemaVersion: "1",
      state: "running",
      revision: 2,
      updatedAt: AT,
      runId: "run-1",
      processGuardUnavailable: true,
      windowsProcessTracking: true,
    };
    const chosen = { ...snapshot, windowsProcessTracking: undefined, windowsSandboxDeclined: true };
    for (const valid of [
      snapshot,
      chosen,
      { ...snapshot, windowsSandboxDeclined: true },
      { ...snapshot, processGuardUnanswered: true },
    ])
      expect(validateCodingWorkbenchRuntimeSnapshot(valid).ok).toBe(true);
    for (const invalid of [
      { state: "idle" },
      { processGuardUnavailable: undefined },
      { windowsProcessTracking: false },
      { windowsProcessTracking: 1 },
      { windowsSandboxDeclined: false },
      { ...chosen, processGuardUnavailable: undefined },
      { processGuardUnanswered: false },
      { processGuardUnanswered: true, processGuardUnavailable: undefined },
    ]) {
      expect(validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, ...invalid }).ok).toBe(false);
    }
  });

  it("admits the open question about unprotected checks only with a known reason on a run", () => {
    const snapshot = {
      schemaVersion: "1",
      state: "running",
      revision: 2,
      updatedAt: AT,
      runId: "run-1",
    };
    for (const unprotectedCheck of CODING_WORKBENCH_UNPROTECTED_REASONS)
      expect(validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, unprotectedCheck }).ok).toBe(
        true,
      );
    for (const unprotectedCheck of [true, "", "missing", null])
      expect(validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, unprotectedCheck }).ok).toBe(
        false,
      );
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...snapshot,
        state: "idle",
        runId: undefined,
        unprotectedCheck: "blocked",
      }).ok,
    ).toBe(false);
  });

  it("admits only a true incomplete-restoration marker on an identified run", () => {
    const snapshot = {
      schemaVersion: "1",
      state: "running",
      revision: 2,
      updatedAt: AT,
      runId: "run-1",
      rollbackIncomplete: true,
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot).ok).toBe(true);
    for (const rollbackIncomplete of [false, 1, null, "true"]) {
      expect(validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, rollbackIncomplete }).ok).toBe(
        false,
      );
    }
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, state: "idle", runId: undefined }).ok,
    ).toBe(false);
  });

  it("admits a run's own model and agent on its snapshot and refuses malformed ones (#4068 W12)", () => {
    const snapshot = {
      schemaVersion: "1",
      state: "running",
      revision: 2,
      updatedAt: AT,
      runId: "run-1",
      modelId: "gemma-4-31b-it",
      agent: "plan",
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot)).toMatchObject({ ok: true });
    for (const malformed of [
      { modelId: "" },
      { modelId: "line\nbreak" },
      { modelId: 7 },
      { agent: "../escape" },
      { agent: "general" },
    ]) {
      expect(validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, ...malformed })).toMatchObject({
        ok: false,
      });
    }
  });

  it("admits only the closed tool profile on readiness (#4068 W12)", () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: false,
      runtimeUnavailableReason: "runtime-unqualified",
      selectableAgents: ["build"],
    };
    for (const toolProfile of ["native", "mapped"]) {
      expect(validateCodingWorkbenchRuntimeReadiness({ ...readiness, toolProfile })).toMatchObject({
        ok: true,
      });
    }
    expect(
      validateCodingWorkbenchRuntimeReadiness({ ...readiness, toolProfile: "direct" }),
    ).toMatchObject({ ok: false });
    for (const [toolProfile, windowsNativeCommands, ok] of [
      ["native", true, true],
      ["native", false, false],
      ["mapped", true, false],
      [undefined, true, false],
    ] as const) {
      expect(
        validateCodingWorkbenchRuntimeReadiness({
          ...readiness,
          toolProfile,
          windowsNativeCommands,
        }),
      ).toMatchObject({ ok });
    }
    for (const knowledgePodTools of [true, false]) {
      expect(
        validateCodingWorkbenchRuntimeReadiness({ ...readiness, knowledgePodTools }),
      ).toMatchObject({
        ok: true,
      });
    }
    expect(
      validateCodingWorkbenchRuntimeReadiness({ ...readiness, knowledgePodTools: "yes" }),
    ).toMatchObject({ ok: false });
    for (const podTools of [true, false]) {
      expect(validateCodingWorkbenchRuntimeReadiness({ ...readiness, podTools })).toMatchObject({
        ok: true,
      });
    }
    expect(
      validateCodingWorkbenchRuntimeReadiness({ ...readiness, podTools: "yes" }),
    ).toMatchObject({ ok: false });
  });

  it("accepts only the configured MCP selection policies", () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: true,
      runtimeEvidenceClass: "functional-not-platform-qualified",
      selectableAgents: ["build"],
      toolProfile: "mapped",
    };
    expect(validateCodingWorkbenchRuntimeReadiness(readiness)).toMatchObject({ ok: true });
    for (const configuredMcpSelection of ["implicit", "explicit", "unavailable"]) {
      const qualified = { ...readiness, configuredMcpSelection };
      expect(validateCodingWorkbenchRuntimeReadiness(qualified)).toEqual({
        ok: true,
        value: qualified,
      });
    }
    for (const invalid of ["all", true, null]) {
      expect(
        validateCodingWorkbenchRuntimeReadiness({ ...readiness, configuredMcpSelection: invalid }),
      ).toMatchObject({ ok: false });
    }
  });

  it("validates the fresh history receipt only beside the closed fresh-session reason", () => {
    const snapshot = {
      schemaVersion: "1",
      state: "running",
      runId: "run-1",
      revision: 1,
      updatedAt: "2026-12-14T00:00:00.000Z",
    } as const;
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot)).toMatchObject({ ok: true });
    const fresh = { ...snapshot, freshSessionReason: "runtime-changed" };
    expect(validateCodingWorkbenchRuntimeSnapshot(fresh)).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...fresh, freshSessionHistoryDispatched: true }),
    ).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, freshSessionHistoryDispatched: true }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...fresh,
        freshSessionHistoryDispatched: "excerpt",
      }),
    ).toMatchObject({ ok: false });
  });

  it("projects a content-free runtime snapshot with no authority details", () => {
    const snapshot = {
      schemaVersion: "1",
      state: "running",
      revision: 2,
      updatedAt: AT,
      runId: "run-1",
      requestedMode: "autonomous-delivery",
      effectiveMode: "supervised-coding",
      runtimeSource: "keiko-sidecar",
      modelSource: "keiko-model-gateway",
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot)).toEqual({ ok: true, value: snapshot });
    expect(validateCodingWorkbenchRuntimeStatus(snapshot)).toEqual({ ok: true, value: snapshot });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...snapshot,
        requestedMode: "supervised-coding",
        effectiveMode: "autonomous-delivery",
      }),
    ).toMatchObject({ ok: false });
    for (const field of [
      "taskIntent",
      "prompt",
      "response",
      "workspaceRoot",
      "authority",
      "budget",
    ]) {
      expect(
        validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, [field]: "content" }),
      ).toMatchObject({
        ok: false,
      });
    }
  });

  it("accepts exact context geometry and rejects invented or inconsistent accounting", () => {
    const snapshot = {
      schemaVersion: "1",
      state: "running",
      revision: 2,
      updatedAt: AT,
      runId: "run-1",
      requestedMode: "supervised-coding",
      contextUsage: {
        state: "available",
        source: "provider-reported",
        capacityTokens: 128_000,
        usedInputTokens: 72_000,
        reservedOutputTokens: 8_000,
        freeTokens: 48_000,
        breakdown: {
          conversationMessagesTokens: 60_000,
          systemContextTokens: 7_000,
          toolDefinitionTokens: 5_000,
        },
        cumulativePromptTokens: 190_000,
        runPromptBudgetTokens: 500_000,
        compaction: { count: 1, lastCompactedAt: AT, thresholdTokens: 120_000 },
        updatedAt: AT,
      },
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot)).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...snapshot,
        contextUsage: { ...snapshot.contextUsage, freeTokens: 47_999 },
      }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...snapshot,
        contextUsage: { ...snapshot.contextUsage, skillsTokens: 1 },
      }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...snapshot,
        contextUsage: {
          ...snapshot.contextUsage,
          breakdown: { conversationMessagesTokens: 72_001 },
        },
      }),
    ).toMatchObject({ ok: false });
  });

  it("accepts an honest unavailable context projection without guessed capacity", () => {
    const snapshot = {
      schemaVersion: "1",
      state: "running",
      revision: 2,
      updatedAt: AT,
      runId: "run-1",
      requestedMode: "supervised-coding",
      contextUsage: { state: "unavailable", updatedAt: AT },
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot)).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...snapshot,
        contextUsage: { ...snapshot.contextUsage, capacityTokens: 128_000 },
      }),
    ).toMatchObject({ ok: false });
  });

  it("accepts only bounded body-free terminal process summaries", () => {
    const result = {
      status: "failed",
      exitCode: 9,
      output: { byteCount: 12, lineCount: 1, sha256: "a".repeat(64), truncated: false },
      error: { byteCount: 8, lineCount: 1, sha256: "b".repeat(64), truncated: false },
    };
    const snapshot = {
      schemaVersion: "1",
      state: "failed",
      revision: 3,
      updatedAt: AT,
      runId: "run-1",
      requestedMode: "supervised-coding",
      runtimeSource: "keiko-sidecar",
      modelSource: "keiko-model-gateway",
      result,
    };

    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot)).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...snapshot,
        result: { ...result, output: { ...result.output, body: "hostile-stdout" } },
      }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, result: { ...result, exitCode: 256 } }),
    ).toMatchObject({ ok: false });
  });

  it("binds pending permission to awaiting-approval snapshots only", () => {
    const pendingPermission = {
      requestId: "permission-1",
      kind: "delivery-substrate",
      actionClass: "delivery-substrate",
      reasonCode: "approval-required",
      actionKind: "push",
      scopeLabel: "workspace-scope",
      risk: "high",
      policyReason: "approval-required",
      expiresAt: "2026-07-13T12:05:00.000Z",
    };
    const awaiting = {
      schemaVersion: "1",
      state: "awaiting-approval",
      revision: 3,
      updatedAt: AT,
      runId: "run-1",
      pendingPermission,
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(awaiting)).toEqual({ ok: true, value: awaiting });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...awaiting, pendingPermission: undefined }),
    ).toMatchObject({ ok: false });
    expect(validateCodingWorkbenchRuntimeSnapshot({ ...awaiting, state: "running" })).toMatchObject(
      { ok: false },
    );
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...awaiting,
        pendingPermission: { ...pendingPermission, prompt: "secret" },
      }),
    ).toMatchObject({ ok: false });
  });

  it("binds pause reason to paused snapshots only", () => {
    const paused = {
      schemaVersion: "1",
      state: "paused",
      revision: 3,
      updatedAt: AT,
      runId: "run-1",
      pauseReason: "workspace-script-trust",
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(paused)).toEqual({ ok: true, value: paused });
    // Absent pauseReason on a paused run is deliberately legal: it is what `paused` meant before a
    // governed tool could ask for an operator decision (an operator-initiated pause).
    const { pauseReason: _pauseReason, ...pausedWithoutReason } = paused;
    expect(validateCodingWorkbenchRuntimeSnapshot(pausedWithoutReason)).toEqual({
      ok: true,
      value: pausedWithoutReason,
    });
    expect(validateCodingWorkbenchRuntimeSnapshot({ ...paused, state: "running" })).toMatchObject({
      ok: false,
    });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...paused, pauseReason: "operator-override" }),
    ).toMatchObject({ ok: false });
  });

  // U-31: why Keiko's shutdown cancelled a run belongs to a cancelled snapshot only.
  it("binds the stop cause to a cancelled snapshot only", () => {
    const cancelled = {
      schemaVersion: "1",
      state: "cancelled",
      revision: 5,
      updatedAt: AT,
      runId: "run-1",
    };
    for (const stopCause of CODING_WORKBENCH_STOP_CAUSES) {
      const snapshot = { ...cancelled, stopCause };
      expect(validateCodingWorkbenchRuntimeSnapshot(snapshot)).toEqual({
        ok: true,
        value: snapshot,
      });
    }
    expect(validateCodingWorkbenchRuntimeSnapshot(cancelled)).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...cancelled, stopCause: "operator-stop" }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...cancelled,
        state: "failed",
        stopCause: "server-shutdown-working",
      }),
    ).toMatchObject({ ok: false });
  });

  it("admits a recovery cause only on a run that requires recovery (#4944)", () => {
    const recovery = {
      schemaVersion: "1",
      state: "recovery-required",
      revision: 5,
      updatedAt: AT,
      runId: "run-1",
      failureCode: "recovery-required",
      recoveryCause: "model-turn-failed",
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(recovery)).toEqual({ ok: true, value: recovery });
    for (const change of [
      { recoveryCause: "recovery-required" },
      { recoveryCause: "free text" },
      { state: "failed", failureCode: "model-turn-failed" },
    ])
      expect(validateCodingWorkbenchRuntimeSnapshot({ ...recovery, ...change })).toMatchObject({
        ok: false,
      });
  });

  // U-38: the detail refines the check-failed gap alone.
  it("admits the verification gap detail only beside the check-failed gap", () => {
    const failed = {
      schemaVersion: "1",
      state: "failed",
      revision: 5,
      updatedAt: AT,
      runId: "run-1",
      failureCode: "verification-not-evidenced",
      verificationGap: "check-failed",
      verificationGapDetail: "unchanged-after-continuation",
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(failed)).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...failed, verificationGap: "no-check-run" }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...failed, verificationGapDetail: "invented" }),
    ).toMatchObject({ ok: false });
  });

  // #4491: the concrete gap of a run that settled without a passing check after its last change.
  it("binds the verification gap to a verification-not-evidenced snapshot and status frame only", () => {
    const failed = {
      schemaVersion: "1",
      state: "failed",
      revision: 5,
      updatedAt: AT,
      runId: "run-1",
      failureCode: "verification-not-evidenced",
    };
    for (const gap of CODING_WORKBENCH_VERIFICATION_GAPS) {
      const snapshot = { ...failed, verificationGap: gap };
      expect(validateCodingWorkbenchRuntimeSnapshot(snapshot)).toEqual({
        ok: true,
        value: snapshot,
      });
      const frame = {
        schemaVersion: "1",
        cursor: "cursor-1",
        sequence: 1,
        occurredAt: AT,
        kind: "status",
        runId: "run-1",
        state: "failed",
        revision: 5,
        failureCode: "verification-not-evidenced",
        verificationGap: gap,
      };
      expect(validateCodingWorkbenchRuntimeSseEvent(frame)).toEqual({ ok: true, value: frame });
    }
    expect(validateCodingWorkbenchRuntimeSnapshot(failed)).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...failed, verificationGap: "no-check" }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...failed,
        failureCode: "model-turn-failed",
        verificationGap: "no-check-run",
      }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeSseEvent({
        schemaVersion: "1",
        cursor: "cursor-1",
        sequence: 1,
        occurredAt: AT,
        kind: "status",
        runId: "run-1",
        state: "failed",
        revision: 5,
        failureCode: "model-turn-failed",
        verificationGap: "no-check-run",
      }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeSseEvent({
        schemaVersion: "1",
        cursor: "cursor-1",
        sequence: 1,
        occurredAt: AT,
        kind: "runtime-event",
        eventKind: "permission-requested",
        runId: "run-1",
        state: "failed",
        revision: 5,
        verificationGap: "no-check-run",
      }),
    ).toMatchObject({ ok: false });
  });

  it.each(["recovery-required", "succeeded", "failed", "cancelled", "taken-over"] as const)(
    "accepts an unproven process end as a note on an ended run (%s)",
    (state) => {
      const row = {
        schemaVersion: "1",
        state,
        revision: 4,
        updatedAt: AT,
        runId: "run-1",
        ...(state === "recovery-required" ? { failureCode: "recovery-required" } : {}),
        ...(state === "failed" ? { failureCode: "runtime-failed" } : {}),
        processEnd: "unconfirmed",
      };
      expect(validateCodingWorkbenchRuntimeSnapshot(row)).toEqual({ ok: true, value: row });
      const closed = { ...row, noteClosed: true };
      expect(validateCodingWorkbenchRuntimeSnapshot(closed)).toEqual({ ok: true, value: closed });
      for (const noteClosed of [false, "true", 1, null])
        expect(validateCodingWorkbenchRuntimeSnapshot({ ...row, noteClosed }).ok).toBe(false);
      for (const change of [
        { state: "running" },
        { processEnd: "done" },
        { processEnd: "pending" },
      ])
        expect(
          validateCodingWorkbenchRuntimeSnapshot({ ...row, failureCode: undefined, ...change }).ok,
        ).toBe(false);
      for (const change of [{ pid: 23 }, { createdAt: "135000" }, { recoveryAcknowledged: true }])
        expect(validateCodingWorkbenchRuntimeSnapshot({ ...row, ...change }).ok).toBe(false);
    },
  );

  it("bounds SSE projections and permits no model, process, or workspace content", () => {
    expect(CODING_WORKBENCH_RUNTIME_SSE_EVENT_KINDS).toEqual(["status", "runtime-event"]);
    const event = {
      schemaVersion: "1",
      cursor: "cursor-1",
      sequence: 1,
      occurredAt: AT,
      kind: "runtime-event",
      runId: "run-1",
      state: "awaiting-approval",
      revision: 3,
      eventKind: "permission-requested",
    };
    expect(validateCodingWorkbenchRuntimeSseEvent(event)).toEqual({ ok: true, value: event });
    const { eventKind: _eventKind, ...statusFields } = event;
    const status = { ...statusFields, kind: "status" as const };
    expect(validateCodingWorkbenchRuntimeSseEvent(status)).toMatchObject({ ok: true });
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...status, eventKind: "runtime-started" }),
    ).toMatchObject({ ok: false });
    expect(validateCodingWorkbenchRuntimeSseEvent({ ...event, sequence: -1 })).toMatchObject({
      ok: false,
    });
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...event, cursor: "cursor with spaces" }),
    ).toMatchObject({ ok: false });
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...event, cursor: "a".repeat(129) }),
    ).toMatchObject({ ok: false });
    for (const field of ["message", "prompt", "response", "diff", "argv", "workspaceRoot"]) {
      expect(
        validateCodingWorkbenchRuntimeSseEvent({ ...event, [field]: "content" }),
      ).toMatchObject({
        ok: false,
      });
    }
  });
});

describe("Coding Workbench issue binding contract (#3385)", () => {
  const START = {
    requestId: "request-1",
    taskIntent: "Implement the accepted issue",
    requestedMode: "supervised-coding",
    expectedWorkspace: { root: "/work/repository-b" },
  };
  const BINDING = {
    schemaVersion: "1",
    repositoryId: "repository-0123456789abcdef",
    remoteDigest: "a".repeat(64),
    issueNumber: 3385,
    issueIdDigest: "b".repeat(64),
    defaultBaseRef: "dev",
    contentRevisionDigest: "c".repeat(64),
    bindingDigest: "d".repeat(64),
  };
  const SNAPSHOT = {
    schemaVersion: "1",
    state: "running",
    revision: 2,
    updatedAt: AT,
    runId: "run-1",
    requestedMode: "supervised-coding",
    effectiveMode: "supervised-coding",
  };

  // #3385: the start request carries the pasted reference as ONE bounded string. Its meaning —
  // which repository, which issue, whether it exists — is resolved on the server; the contract only
  // admits the transport shape. Whether a request carrying it may START is decided by the runtime
  // orchestrator, which refuses the field outright while no issue resolver is composed
  // (codingRuntimeOrchestrator.test.ts pins that fail-closed admission).
  it("admits a bounded issue reference string on the start and retry requests", () => {
    expect(parseCodingWorkbenchRuntimeStartRequest(START)).toMatchObject({ ok: true });
    for (const issueRef of [
      "https://github.com/oscharko-dev/Keiko/issues/3385",
      "oscharko-dev/Keiko#3385",
      "#3385",
      "3385",
      "a".repeat(GITHUB_ISSUE_REFERENCE_MAX_CHARS),
    ]) {
      const request = { ...START, issueRef };
      expect(parseCodingWorkbenchRuntimeStartRequest(request), issueRef).toEqual({
        ok: true,
        value: request,
      });
      expect(parseCodingWorkbenchRuntimeRetryRequest(request), issueRef).toEqual({
        ok: true,
        value: request,
      });
    }
  });

  // A structured reference is still refused: the browser never authors repository identity or an
  // issue number as separate trusted fields, only the raw text the server parses (the pre-resolver
  // pin, kept). The remaining cases are the transport bounds every other start field already has.
  it("refuses a structured, empty, oversized, or control-character issue reference", () => {
    for (const issueRef of [
      { ownerAndRepo: "oscharko-dev/Keiko", issueNumber: 3385 },
      3385,
      null,
      "",
      "   ",
      "a".repeat(GITHUB_ISSUE_REFERENCE_MAX_CHARS + 1),
      "#3385\u0000",
      "#3385\n",
      "#3385\u007f",
    ]) {
      expect(
        parseCodingWorkbenchRuntimeStartRequest({ ...START, issueRef }),
        JSON.stringify(issueRef),
      ).toMatchObject({ ok: false });
    }
  });

  it("projects a content-free issue binding on the snapshot", () => {
    const snapshot = { ...SNAPSHOT, issueBinding: BINDING };
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot)).toEqual({ ok: true, value: snapshot });
    expect(validateCodingWorkbenchRuntimeSnapshot(SNAPSHOT)).toMatchObject({ ok: true });
  });

  // Both ends of the accepted issue-number range, so an off-by-one in either bound is caught rather
  // than only the far-side rejection.
  it("accepts both boundaries of the issue-number range", () => {
    for (const issueNumber of [1, CODING_WORKBENCH_ISSUE_NUMBER_MAX]) {
      expect(
        validateCodingWorkbenchRuntimeSnapshot({
          ...SNAPSHOT,
          issueBinding: { ...BINDING, issueNumber },
        }),
        String(issueNumber),
      ).toMatchObject({ ok: true });
    }
  });

  it("refuses to carry issue content on the snapshot projection", () => {
    for (const field of ["title", "body", "comments", "url", "remoteUrl", "issueText"]) {
      expect(
        validateCodingWorkbenchRuntimeSnapshot({
          ...SNAPSHOT,
          issueBinding: { ...BINDING, [field]: "Add a rate limiter to the ingest path" },
        }),
        field,
      ).toMatchObject({ ok: false });
    }
  });

  it("rejects a malformed issue binding field by field", () => {
    const rejected: readonly Record<string, unknown>[] = [
      { schemaVersion: "2" },
      { repositoryId: "" },
      { repositoryId: "../escape" },
      { remoteDigest: "not-a-digest" },
      { remoteDigest: "A".repeat(64) },
      { issueIdDigest: "b".repeat(63) },
      { contentRevisionDigest: 42 },
      { bindingDigest: undefined },
      { issueNumber: 0 },
      { issueNumber: 2.5 },
      // The far side of the range. Without this, deleting the upper bound from `isBoundedIssueNumber`
      // left every case green: `0` pins the lower bound and accepting MAX pins that MAX is allowed,
      // but neither notices that anything above it is allowed too.
      { issueNumber: CODING_WORKBENCH_ISSUE_NUMBER_MAX + 1 },
      { defaultBaseRef: "" },
      { defaultBaseRef: "/dev" },
      { defaultBaseRef: "feature//x" },
      { defaultBaseRef: "feature/../x" },
      { defaultBaseRef: "dev.lock" },
      { defaultBaseRef: "dev branch" },
      // Refs git itself refuses that a weaker second formula used to accept.
      { defaultBaseRef: "dev/" },
      { defaultBaseRef: "dev." },
      { defaultBaseRef: ".hidden" },
      { defaultBaseRef: "feature/.hidden" },
      { defaultBaseRef: "-dev" },
      { defaultBaseRef: "dev@{0}" },
      { defaultBaseRef: "dev~1" },
      { defaultBaseRef: "dev^" },
      { defaultBaseRef: "dev:x" },
      { defaultBaseRef: "dev?" },
      { defaultBaseRef: "dev*" },
      { defaultBaseRef: "a".repeat(256) },
    ];
    for (const override of rejected) {
      expect(
        validateCodingWorkbenchRuntimeSnapshot({
          ...SNAPSHOT,
          issueBinding: { ...BINDING, ...override },
        }),
        JSON.stringify(override),
      ).toMatchObject({ ok: false });
    }
  });
});

describe("Coding Workbench runtime API failure branches", () => {
  const snapshot = {
    schemaVersion: "1",
    state: "running",
    revision: 2,
    updatedAt: AT,
    runId: "run-1",
    requestedMode: "supervised-coding",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
  };

  it("rejects non-record payloads with a single fail-closed error", () => {
    expect(parseCodingWorkbenchRuntimeStartRequest(null)).toEqual({
      ok: false,
      errors: ["start request must be an object"],
    });
    expect(parseCodingWorkbenchRuntimeReadinessRequest([])).toEqual({
      ok: false,
      errors: ["runtime readiness request must be an object"],
    });
    expect(validateCodingWorkbenchRuntimeSseEvent("event")).toEqual({
      ok: false,
      errors: ["runtime SSE event must be an object"],
    });
  });

  it("rejects unknown requested modes on start and readiness requests", () => {
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        requestId: "request-1",
        taskIntent: "Investigate",
        requestedMode: "root-access",
        expectedWorkspace: { root: "/work/repository-b" },
      }),
    ).toMatchObject({ ok: false, errors: ["requestedMode is invalid"] });
    expect(
      parseCodingWorkbenchRuntimeReadinessRequest({ requestedMode: "root-access" }),
    ).toMatchObject({ ok: false, errors: ["requestedMode is invalid"] });
  });

  it("rejects a foreign schema version on readiness and snapshot projections", () => {
    expect(
      validateCodingWorkbenchRuntimeReadiness({
        schemaVersion: "2",
        requestedMode: "supervised-coding",
        deploymentCeiling: "governed-assist",
        effectiveMode: "governed-assist",
        runtimeAvailable: true,
        runtimeEvidenceClass: "platform-qualified",
        selectableAgents: ["build"],
      }),
    ).toMatchObject({ ok: false, errors: ["schemaVersion is invalid"] });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, schemaVersion: "2" }),
    ).toMatchObject({ ok: false, errors: ["schemaVersion is invalid"] });
  });

  it("rejects unsafe snapshot revisions and unknown failure codes", () => {
    expect(validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, revision: -1 })).toMatchObject({
      ok: false,
      errors: ["revision must be a non-negative safe integer"],
    });
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, revision: Number.MAX_VALUE }),
    ).toMatchObject({ ok: false });
    const failed = validateCodingWorkbenchRuntimeSnapshot({
      ...snapshot,
      state: "failed",
      failureCode: "raw-stack-trace",
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.errors).toContain("failureCode is invalid");
  });

  // Each cause survives on the snapshot and the terminal status frame. Per-turn gateway codes
  // stay SSE-only.
  it.each(TERMINAL_RUN_CAUSES)(
    "carries the %s terminal cause on a failed snapshot and its status frame",
    (failureCode) => {
      expect(
        validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, state: "failed", failureCode }).ok,
      ).toBe(true);
      expect(
        validateCodingWorkbenchRuntimeSseEvent({
          schemaVersion: "1",
          cursor: "run-1:4",
          sequence: 4,
          occurredAt: AT,
          kind: "status",
          runId: "run-1",
          state: "failed",
          revision: 4,
          failureCode,
        }).ok,
      ).toBe(true);
    },
  );

  it("keeps the per-turn gateway causes off the durable run snapshot", () => {
    for (const failureCode of ["stream-incomplete", "turn-rejected", "invalid-tool-call"]) {
      const failed = validateCodingWorkbenchRuntimeSnapshot({
        ...snapshot,
        state: "failed",
        failureCode,
      });
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.errors).toContain("failureCode is invalid");
    }
  });

  it("rejects malformed SSE schema versions, event kinds, instants, and failure codes", () => {
    const event = {
      schemaVersion: "1",
      cursor: "cursor-1",
      sequence: 1,
      occurredAt: AT,
      kind: "runtime-event",
      runId: "run-1",
      state: "running",
      revision: 3,
      eventKind: "task-submitted",
    };
    expect(validateCodingWorkbenchRuntimeSseEvent(event)).toMatchObject({ ok: true });
    expect(validateCodingWorkbenchRuntimeSseEvent({ ...event, schemaVersion: "0" })).toMatchObject({
      ok: false,
      errors: ["schemaVersion is invalid"],
    });
    expect(validateCodingWorkbenchRuntimeSseEvent({ ...event, eventKind: "bogus" })).toMatchObject({
      ok: false,
      errors: ["eventKind is invalid"],
    });
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...event, occurredAt: "2026-02-30T12:00:00.000Z" }),
    ).toMatchObject({ ok: false, errors: ["occurredAt must be a strict UTC instant"] });
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...event, failureCode: "raw-stack-trace" }),
    ).toMatchObject({ ok: false, errors: ["failureCode is invalid"] });
  });

  it("accepts redacted gateway turn causes only on failure runtime events", () => {
    const event = {
      schemaVersion: "1",
      cursor: "run-1:2",
      sequence: 2,
      occurredAt: AT,
      kind: "runtime-event",
      runId: "run-1",
      state: "running",
      revision: 3,
      eventKind: "failure-redacted",
      failureCode: "provider-failed",
    };
    expect(validateCodingWorkbenchRuntimeSseEvent(event).ok).toBe(true);
    // #3591 (1.1.7): the exhausted output budget is a per-turn gateway cause like the others.
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...event, failureCode: "output-exhausted" }).ok,
    ).toBe(true);
    // #3610: an empty model answer is a per-turn gateway cause of its own, too.
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...event, failureCode: "empty-answer" }).ok,
    ).toBe(true);
    // A tool call that never parsed or matched its schema is the model's result as well.
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...event, failureCode: "invalid-tool-call" }).ok,
    ).toBe(true);
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...event, eventKind: "task-submitted" }).ok,
    ).toBe(false);
    expect(validateCodingWorkbenchRuntimeSseEvent({ ...event, kind: "status" }).ok).toBe(false);
    expect(
      validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, failureCode: "provider-failed" }).ok,
    ).toBe(false);
  });

  // #3873 review: the run status could not say that the model gateway was unavailable and being
  // retried. The gateway facts are SSE-only runtime events of their own: they carry no count, text,
  // identifier or failure code, and they are not adapter events.
  describe("model gateway facts", () => {
    const fact = {
      schemaVersion: "1",
      cursor: "run-1:4",
      sequence: 4,
      occurredAt: AT,
      kind: "runtime-event",
      runId: "run-1",
      state: "running",
      revision: 3,
    } as const;

    it.each(CODING_WORKBENCH_GATEWAY_EVENT_KINDS)(
      "accepts a %s frame on a runtime event",
      (eventKind) => {
        expect(validateCodingWorkbenchRuntimeSseEvent({ ...fact, eventKind })).toEqual({
          ok: true,
          value: { ...fact, eventKind },
        });
      },
    );

    it("lists exactly the three gateway facts, none of them an adapter event kind", () => {
      expect(CODING_WORKBENCH_GATEWAY_EVENT_KINDS).toEqual([
        "model-gateway-retrying",
        "model-gateway-recovered",
        "model-gateway-retry-stopped",
      ]);
      for (const eventKind of CODING_WORKBENCH_GATEWAY_EVENT_KINDS) {
        expect(CODING_WORKBENCH_RUNTIME_EVENT_KINDS).not.toContain(eventKind);
      }
    });

    it("refuses a gateway fact on a status frame, which carries no event kind", () => {
      expect(
        validateCodingWorkbenchRuntimeSseEvent({
          ...fact,
          kind: "status",
          eventKind: "model-gateway-retrying",
        }).ok,
      ).toBe(false);
    });

    it.each(CODING_WORKBENCH_GATEWAY_EVENT_KINDS)(
      "carries nothing beside the kind %s: no failure code, outcome or trust marker",
      (eventKind) => {
        for (const extra of [
          { failureCode: "provider-failed" },
          { failureCode: "provider-unavailable" },
          { auxiliaryOutcome: "unavailable" },
          { contentTrust: "untrusted" },
        ] as const) {
          expect(
            validateCodingWorkbenchRuntimeSseEvent({ ...fact, eventKind, ...extra }),
          ).toMatchObject({ ok: false });
        }
      },
    );

    it("refuses an unknown gateway fact and an adapter event kind spelled as one", () => {
      for (const eventKind of ["model-gateway", "model-gateway-failed", "model-retrying"]) {
        expect(validateCodingWorkbenchRuntimeSseEvent({ ...fact, eventKind })).toMatchObject({
          ok: false,
          errors: ["eventKind is invalid"],
        });
      }
    });
  });

  // F5 (#3873): a run whose edits were refused again and again settles with the refusal class.
  // Each cause is a durable run failure — on the snapshot and on its terminal status frame — while
  // the edit refusal reasons themselves stay off the contract.
  it.each(["edits-blocked", "edit-retries-exhausted"] as const)(
    "carries the %s refusal cause on a failed snapshot and its status frame",
    (failureCode) => {
      const status = {
        schemaVersion: "1",
        cursor: "run-1:5",
        sequence: 5,
        occurredAt: AT,
        kind: "status",
        runId: "run-1",
        state: "failed",
        revision: 5,
        failureCode,
      };
      expect(
        validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, state: "failed", failureCode }).ok,
      ).toBe(true);
      expect(validateCodingWorkbenchRuntimeSseEvent(status).ok).toBe(true);
      expect(
        validateCodingWorkbenchRuntimeSnapshot({
          ...snapshot,
          state: "failed",
          failureCode: "NO_ACTIVE_SESSION",
        }).ok,
      ).toBe(false);
    },
  );

  // #2637 (review #2646): the SSE boundary enforces the research/outcome binding, not just the field
  // type. Every invalid combination below would let the timeline misstate what a run took in.
  it("binds the #2637 contentTrust marker to an accepted research-performed frame", () => {
    const frame = (extra: Record<string, unknown>): Record<string, unknown> => ({
      schemaVersion: "1",
      cursor: "cursor-trust",
      sequence: 9,
      occurredAt: AT,
      kind: "runtime-event",
      runId: "run-1",
      state: "running",
      revision: 9,
      ...extra,
    });

    const accepted = frame({
      eventKind: "research-performed",
      auxiliaryOutcome: "accepted",
      contentTrust: "untrusted",
    });
    expect(validateCodingWorkbenchRuntimeSseEvent(accepted)).toEqual({ ok: true, value: accepted });

    const required = "contentTrust is required on an accepted research-performed frame";
    const forbidden = "contentTrust is only admissible on an accepted research-performed frame";

    // Accepted research WITHOUT the marker.
    expect(
      validateCodingWorkbenchRuntimeSseEvent(
        frame({ eventKind: "research-performed", auxiliaryOutcome: "accepted" }),
      ),
    ).toMatchObject({ ok: false, errors: [required] });
    // Empty and malformed markers are not "present".
    for (const contentTrust of ["", null, "trusted", 1]) {
      expect(
        validateCodingWorkbenchRuntimeSseEvent(
          frame({ eventKind: "research-performed", auxiliaryOutcome: "accepted", contentTrust }),
        ),
      ).toMatchObject({ ok: false, errors: [required] });
    }
    // A denied research frame took nothing in.
    expect(
      validateCodingWorkbenchRuntimeSseEvent(
        frame({
          eventKind: "research-performed",
          auxiliaryOutcome: "denied",
          contentTrust: "untrusted",
        }),
      ),
    ).toMatchObject({ ok: false, errors: [forbidden] });
    // A skill invocation is not a research read.
    expect(
      validateCodingWorkbenchRuntimeSseEvent(
        frame({
          eventKind: "skill-invoked",
          auxiliaryOutcome: "accepted",
          contentTrust: "untrusted",
        }),
      ),
    ).toMatchObject({ ok: false, errors: [forbidden] });
    // Nor is a status frame.
    expect(
      validateCodingWorkbenchRuntimeSseEvent(frame({ kind: "status", contentTrust: "untrusted" })),
    ).toMatchObject({ ok: false });
  });

  it("carries a bounded #2387 auxiliaryOutcome on a runtime-event frame", () => {
    const event = {
      schemaVersion: "1",
      cursor: "cursor-2",
      sequence: 4,
      occurredAt: AT,
      kind: "runtime-event",
      runId: "run-1",
      state: "running",
      revision: 5,
      eventKind: "child-run-completed",
      auxiliaryOutcome: "limit-reached",
    };
    expect(validateCodingWorkbenchRuntimeSseEvent(event)).toEqual({ ok: true, value: event });
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...event, auxiliaryOutcome: "granted" }),
    ).toMatchObject({ ok: false, errors: ["auxiliaryOutcome is invalid"] });
    // auxiliaryOutcome is not part of the status-frame key set.
    expect(
      validateCodingWorkbenchRuntimeSseEvent({
        schemaVersion: "1",
        cursor: "cursor-3",
        sequence: 6,
        occurredAt: AT,
        kind: "status",
        runId: "run-1",
        state: "running",
        revision: 7,
        auxiliaryOutcome: "accepted",
      }),
    ).toMatchObject({ ok: false });
  });

  it("keeps live research grants structurally off the content-free runtime snapshot", () => {
    const withGrant = {
      schemaVersion: "1",
      state: "running",
      revision: 2,
      updatedAt: AT,
      runId: "run-1",
      researchGrant: {
        grantId: "grant-1",
        domains: ["developer.mozilla.org", "nodejs.org"],
        expiresAt: AT,
      },
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(withGrant)).toMatchObject({ ok: false });

    expect(
      parseCodingWorkbenchRuntimeResearchRevokeRequest({
        requestId: "req-1",
        expectedRevision: 2,
        grantId: "grant-1",
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseCodingWorkbenchRuntimeResearchRevokeRequest({
        requestId: "req-1",
        expectedRevision: -1,
        grantId: "grant-1",
      }),
    ).toMatchObject({
      ok: false,
      errors: ["expectedRevision must be a non-negative safe integer"],
    });
    expect(
      parseCodingWorkbenchRuntimeResearchRevokeRequest({ requestId: "req-1", grantId: "grant-1" }),
    ).toMatchObject({ ok: false });
  });
});

describe("durable issue-bound draft delivery on the runtime snapshot", () => {
  const issue = {
    schemaVersion: "1",
    repositoryId: "repository-1",
    remoteDigest: "a".repeat(64),
    issueIdDigest: "b".repeat(64),
    bindingDigest: "c".repeat(64),
    contentRevisionDigest: "d".repeat(64),
    issueNumber: 42,
    defaultBaseRef: "main",
  };
  const draft = {
    schemaVersion: "1",
    revision: 0,
    phase: "push-proposed",
    reason: "approval-required",
    proposalId: "push-1",
    proposalDigest: "a".repeat(64),
    recordedAt: AT,
    binding: {
      runId: "run-1",
      workspaceDigest: "e".repeat(64),
      runtimeAuthorityDigest: "f".repeat(64),
      envelopeDigest: "a".repeat(64),
      remoteDigest: issue.remoteDigest,
      issueBindingDigest: issue.bindingDigest,
      issueIdDigest: issue.issueIdDigest,
      issueNumber: issue.issueNumber,
      repository: "owner/repository",
      remoteAlias: "origin",
      baseRef: issue.defaultBaseRef,
      baseSha: "1".repeat(40),
      headRef: "feature/issue-42",
      headSha: "2".repeat(40),
      verifiedCommitProposalId: "commit-1",
      recoveryId: "delivery-1",
    },
  };
  const snapshot = {
    schemaVersion: "1",
    state: "running",
    revision: 1,
    updatedAt: AT,
    runId: "run-1",
    issueBinding: issue,
    draftDelivery: draft,
  };

  it("admits only a closed durable record with its complete frozen issue tuple", () => {
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot)).toEqual({ ok: true, value: snapshot });
  });

  it.each([
    { runId: undefined },
    { runId: "run-2" },
    { issueBinding: undefined },
    { issueBinding: null },
    { draftDelivery: null },
    { draftDelivery: { ...draft, body: "private text" } },
    { draftDelivery: { ...draft, approvalToken: "fixture" } },
  ])("refuses missing or contaminated enclosing facts %j", (override) => {
    expect(validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, ...override }).ok).toBe(false);
  });

  it.each([
    { bindingDigest: "e".repeat(64) },
    { issueIdDigest: "e".repeat(64) },
    { remoteDigest: "e".repeat(64) },
    { issueNumber: 43 },
    { defaultBaseRef: "dev" },
  ])("refuses a different frozen issue component %j", (override) => {
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...snapshot,
        issueBinding: { ...issue, ...override },
      }).ok,
    ).toBe(false);
  });

  it.each(["idle", "succeeded", "recovery-required"])(
    "preserves historical delivery facts in %s without implying a fresh grant",
    (state) => {
      expect(validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, state }).ok).toBe(true);
    },
  );
});

describe("body-free Workbench verifier metadata", () => {
  const verificationSummary = {
    verifierId: "targeted-test",
    status: "failed",
    passedCount: 0,
    failedCount: 1,
    skippedCount: 0,
    durationMs: 1240.5,
  };
  const event = {
    schemaVersion: "1",
    cursor: "run-1:2",
    sequence: 2,
    occurredAt: AT,
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: 3,
    eventKind: "verification-summarized",
  };

  it("admits only distinct body-free latest checks on a completed run", () => {
    const snapshot = {
      schemaVersion: "1",
      runId: "run-1",
      state: "succeeded",
      updatedAt: AT,
      revision: 3,
      latestChecks: [verificationSummary, { ...verificationSummary, verifierId: "lint" }],
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot).ok).toBe(true);
    for (const invalid of [
      { runId: undefined },
      { state: "running" },
      { state: "cancelled" },
      { rollbackIncomplete: true },
      { latestChecks: [] },
      { latestChecks: null },
      { latestChecks: verificationSummary },
      { latestChecks: [verificationSummary, verificationSummary] },
      { latestChecks: Array.from({ length: 6 }, () => verificationSummary) },
      { latestChecks: [{ ...verificationSummary, body: "private" }] },
      { latestChecks: [{ ...verificationSummary, deniedCount: 2 }] },
    ])
      expect(validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, ...invalid }).ok).toBe(false);
  });

  it("carries the facts about the project's agents in any state of a run, validated as in the stream", () => {
    const snapshot = {
      schemaVersion: "1",
      updatedAt: AT,
      runId: "run-1",
      revision: 3,
      refusedProjectAgents: [{ name: "bench", reason: "unsupported" }],
      replacedAgentModels: [{ agent: "reviewer", wanted: "lab/gone" }],
    };
    for (const state of ["running", "succeeded", "failed", "recovery-required"])
      expect(
        validateCodingWorkbenchRuntimeSnapshot({
          ...snapshot,
          state,
          ...(state === "failed" ? { failureCode: "model-turn-failed" } : {}),
        }),
      ).toMatchObject({ ok: true });
    for (const invalid of [
      { runId: undefined },
      { refusedProjectAgents: [] },
      { refusedProjectAgents: [{ name: "a b", reason: "unsupported" }] },
      { refusedProjectAgents: [{ name: "bench", reason: "unsupported", text: "private" }] },
      { replacedAgentModels: [{ agent: "reviewer", wanted: "a model\nwith text" }] },
    ])
      expect(
        validateCodingWorkbenchRuntimeSnapshot({ ...snapshot, state: "succeeded", ...invalid }).ok,
      ).toBe(false);
  });

  it("accepts measured verifier metadata and preserves old frames without invented values", () => {
    expect(validateCodingWorkbenchRuntimeSseEvent(event)).toEqual({ ok: true, value: event });
    const enriched = { ...event, verificationSummary };
    expect(validateCodingWorkbenchRuntimeSseEvent(enriched)).toEqual({ ok: true, value: enriched });
  });

  it.each([0, 1])(
    "accepts an explicit denied subset while retaining canonical failure counts: %s",
    (deniedCount) => {
      const enriched = { ...event, verificationSummary: { ...verificationSummary, deniedCount } };
      expect(validateCodingWorkbenchRuntimeSseEvent(enriched)).toEqual({
        ok: true,
        value: enriched,
      });
    },
  );

  it.each([
    [{ failedCount: 3, notRunCount: 2 }],
    [{ failedCount: 3, deniedCount: 1, notRunCount: 2 }],
    [{ failedCount: 1, notRunCount: 1, deniedCount: 1 }],
  ])("accepts a not-run subset of the canonical failures: %j", (counts) => {
    const enriched = { ...event, verificationSummary: { ...verificationSummary, ...counts } };
    expect(validateCodingWorkbenchRuntimeSseEvent(enriched)).toEqual({ ok: true, value: enriched });
  });

  it.each([
    { notRunCount: -1 },
    { notRunCount: 0.5 },
    { notRunCount: "1" },
    { notRunCount: 2 },
    { failedCount: 3, deniedCount: 2, notRunCount: 1 },
  ])("rejects a not-run count outside the canonical failures %j", (invalid) => {
    const enriched = {
      ...event,
      verificationSummary: { ...verificationSummary, failedCount: 1, ...invalid },
    };
    expect(validateCodingWorkbenchRuntimeSseEvent(enriched)).toMatchObject({ ok: false });
  });

  it("accepts a changed check script only as the plain fact", () => {
    const enriched = {
      ...event,
      verificationSummary: { ...verificationSummary, scriptChanged: true },
    };
    expect(validateCodingWorkbenchRuntimeSseEvent(enriched)).toEqual({ ok: true, value: enriched });
  });

  it.each([
    { scriptChanged: false },
    { scriptChanged: "npm test" },
    { stdout: "private verifier output" },
    { path: "/private/workspace/test.ts" },
    { verifierId: "unimplemented" },
    { status: "unknown" },
    { passedCount: -1 },
    { failedCount: 0.5 },
    { skippedCount: Number.MAX_SAFE_INTEGER + 1 },
    { durationMs: -1 },
    { durationMs: Number.POSITIVE_INFINITY },
    { durationMs: Number.NaN },
    { durationMs: "100" },
    { passedCount: undefined },
    { status: "passed", failedCount: 1 },
    { status: "passed", failedCount: 1, deniedCount: 1 },
    { deniedCount: undefined },
    { deniedCount: -1 },
    { deniedCount: 0.5 },
    { deniedCount: 2 },
    { deniedCount: "1" },
    { deniedCount: Number.MAX_SAFE_INTEGER + 1 },
  ])("rejects noncanonical verifier metadata %j", (invalid) => {
    expect(
      validateCodingWorkbenchRuntimeSseEvent({
        ...event,
        verificationSummary: { ...verificationSummary, ...invalid },
      }).ok,
    ).toBe(false);
  });

  it.each(["task-submitted", "model-gateway-retrying"])(
    "does not attach verifier metadata to %s",
    (eventKind) => {
      expect(
        validateCodingWorkbenchRuntimeSseEvent({ ...event, eventKind, verificationSummary }).ok,
      ).toBe(false);
    },
  );

  it("keeps verifier metadata off status frames", () => {
    const status = {
      schemaVersion: event.schemaVersion,
      cursor: event.cursor,
      sequence: event.sequence,
      occurredAt: event.occurredAt,
      kind: "status",
      runId: event.runId,
      state: event.state,
      revision: event.revision,
    };
    expect(
      validateCodingWorkbenchRuntimeSseEvent({
        ...status,
        kind: "status",
        verificationSummary,
      }).ok,
    ).toBe(false);
  });
});

describe("native OpenCode retry SSE facts", () => {
  it("refuses inherited, accessor and symbol facts without invoking model-data getters", () => {
    const getter = vi.fn((): number => 2);
    const accessor = Object.defineProperty({ scheduledAt: "2026-10-07T12:00:02.000Z" }, "attempt", {
      enumerable: true,
      get: getter,
    });
    const inherited: unknown = Object.create({
      attempt: 2,
      scheduledAt: "2026-10-07T12:00:02.000Z",
    });
    const symbolic = {
      attempt: 2,
      scheduledAt: "2026-10-07T12:00:02.000Z",
      [Symbol("PRIVATE")]: "PRIVATE",
    };
    for (const facts of [accessor, inherited, symbolic]) {
      expect(validateCodingWorkbenchRuntimeSseEvent(event(facts)).ok).toBe(false);
    }
    expect(getter).not.toHaveBeenCalled();
  });

  function event(nativeRetry: unknown): Record<string, unknown> {
    return {
      schemaVersion: "1",
      cursor: "run-1:1",
      sequence: 1,
      occurredAt: AT,
      kind: "runtime-event",
      runId: "run-1",
      state: "running",
      revision: 3,
      eventKind: "native-retry-changed",
      nativeRetry,
    };
  }
  it.each([null, { attempt: 2, scheduledAt: "2026-10-07T12:00:02.000Z" }])(
    "admits native facts without inventing gateway retry counts",
    (retry) => {
      const input = event(retry);
      expect(validateCodingWorkbenchRuntimeSseEvent(input)).toEqual({ ok: true, value: input });
    },
  );
  it.each(["model-gateway-retrying", "observation-streamed", "verification-summarized"])(
    "refuses native facts on a different event: %s",
    (eventKind) => {
      expect(validateCodingWorkbenchRuntimeSseEvent({ ...event(null), eventKind }).ok).toBe(false);
    },
  );
  it("requires an explicit fact/clear and rejects nested private error content", () => {
    expect(validateCodingWorkbenchRuntimeSseEvent(event(undefined)).ok).toBe(false);
    expect(
      validateCodingWorkbenchRuntimeSseEvent(
        event({
          attempt: 2,
          scheduledAt: "2026-10-07T12:00:02.000Z",
          error: "PRIVATE_ERROR",
        }),
      ).ok,
    ).toBe(false);
    expect(validateCodingWorkbenchRuntimeSseEvent({ ...event(null), kind: "status" }).ok).toBe(
      false,
    );
  });
});

// ADR-0137 D10: a message sent while a turn runs and the workspace files a prompt references are
// intent the browser authors. The contract fixes their transport shape; the server decides whether a
// path names a contained, non-sensitive text file.
describe("Coding Workbench prompt inputs", () => {
  const followUp = {
    requestId: "request-1",
    expectedRevision: 4,
    taskIntent: "Also cover the empty case",
  };

  it("keeps the delivery vocabulary closed to steer and queue", () => {
    expect([...CODING_WORKBENCH_PROMPT_DELIVERIES]).toEqual(["steer", "queue"]);
    expect(CODING_WORKBENCH_PROMPT_DELIVERIES.every(isCodingWorkbenchPromptDelivery)).toBe(true);
    for (const forged of ["Steer", "interrupt", "", "queue ", null, undefined, 1, ["steer"]]) {
      expect(isCodingWorkbenchPromptDelivery(forged), JSON.stringify(forged)).toBe(false);
    }
  });

  it("admits the historical follow-up shape unchanged and with each new field", () => {
    expect(parseCodingWorkbenchRuntimeFollowUpRequest(followUp)).toEqual({
      ok: true,
      value: followUp,
    });
    expect(parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, agent: "plan" }).ok).toBe(
      true,
    );
    for (const delivery of CODING_WORKBENCH_PROMPT_DELIVERIES) {
      expect(parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, delivery }).ok).toBe(true);
    }
    const references = [{ path: "src/index.ts" }, { path: "docs/My Notes.md" }];
    expect(parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, references })).toEqual({
      ok: true,
      value: { ...followUp, references },
    });
  });

  it("refuses an unknown delivery, an unknown key and a delivery that names an agent", () => {
    for (const delivery of ["interrupt", "", null, 1, ["queue"]]) {
      expect(
        parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, delivery }).ok,
        JSON.stringify(delivery),
      ).toBe(false);
    }
    expect(parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, files: [] }).ok).toBe(false);
    // A delivered message joins the running turn; it never switches that turn's agent.
    expect(
      parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, delivery: "steer", agent: "plan" }),
    ).toEqual({ ok: false, errors: ["delivery cannot select an agent"] });
  });

  it("keeps the earlier follow-up bounds: request id, revision, intent and agent", () => {
    for (const patch of [
      { requestId: "" },
      { requestId: "bad id" },
      { expectedRevision: -1 },
      { expectedRevision: 1.5 },
      { expectedRevision: "4" },
      { taskIntent: "" },
      { taskIntent: "x".repeat(65_537) },
      { agent: "general" },
    ]) {
      expect(
        parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, ...patch }).ok,
        JSON.stringify(patch),
      ).toBe(false);
    }
    expect(parseCodingWorkbenchRuntimeFollowUpRequest(null).ok).toBe(false);
    expect(parseCodingWorkbenchRuntimeFollowUpRequest([followUp]).ok).toBe(false);
  });

  it("admits only bounded POSIX paths relative to the workspace", () => {
    for (const path of [
      "a.ts",
      "src/app/index.tsx",
      ".github/workflows/ci.yml",
      "docs/My Notes.md",
      "dir/ünïcode-名前.txt",
      "Makefile",
      "a".repeat(255),
    ]) {
      expect(isCodingWorkbenchPromptReferencePath(path), path).toBe(true);
    }
    for (const path of [
      "",
      "/etc/passwd",
      "../secret",
      "a/../../secret",
      "a/./b",
      "./a",
      "a//b",
      "a/",
      "a\\b",
      "C:\\Windows\\win.ini",
      "C:/Windows/win.ini",
      "c:foo",
      "a/b\u0000c",
      "a/b\nc",
      "a\u007fb",
      "a".repeat(256),
      `${"a/".repeat(600)}x`,
      null,
      undefined,
      42,
      {},
    ]) {
      expect(isCodingWorkbenchPromptReferencePath(path), JSON.stringify(path)).toBe(false);
    }
    expect("a".repeat(CODING_WORKBENCH_PROMPT_REFERENCE_PATH_MAX_CHARS + 1)).toHaveLength(1025);
  });

  it("bounds the reference list, its entries and duplicates", () => {
    const file = (index: number): { readonly path: string } => ({ path: `f${String(index)}.ts` });
    const full = Array.from({ length: CODING_WORKBENCH_PROMPT_REFERENCES_MAX }, (_, i) => file(i));
    expect(parseCodingWorkbenchPromptReferences(full).ok).toBe(true);
    for (const value of [
      [],
      [...full, file(99)],
      "src/index.ts",
      null,
      [{ path: "a.ts" }, { path: "a.ts" }],
      [{ path: "a.ts", uri: "file:///etc/passwd" }],
      [{ path: 7 }],
      [{ path: "../a.ts" }],
      ["a.ts"],
      [null],
    ]) {
      expect(parseCodingWorkbenchPromptReferences(value).ok, JSON.stringify(value)).toBe(false);
    }
    expect(
      parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, references: [] }).ok,
      "an empty list is not the canonical wire",
    ).toBe(false);
  });

  it("validates the prompt inputs a runtime reports as exactly two booleans", () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "supervised-coding",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified",
      selectableAgents: ["build", "plan"],
    };
    expect(validateCodingWorkbenchRuntimeReadiness(readiness).ok, "absent reads as none").toBe(
      true,
    );
    for (const promptInputs of [
      { delivery: true, references: true },
      { delivery: false, references: false },
      { delivery: true, references: false },
    ]) {
      expect(validateCodingWorkbenchRuntimeReadiness({ ...readiness, promptInputs })).toEqual({
        ok: true,
        value: { ...readiness, promptInputs },
      });
    }
    for (const promptInputs of [
      null,
      true,
      [],
      {},
      { delivery: true },
      { references: true },
      { delivery: "yes", references: true },
      { delivery: true, references: 1 },
      { delivery: true, references: true, steer: true },
    ]) {
      expect(
        validateCodingWorkbenchRuntimeReadiness({ ...readiness, promptInputs }).ok,
        JSON.stringify(promptInputs),
      ).toBe(false);
    }
  });

  // #3904 AC4: the version facts name two release versions and a closed source, and only an
  // available runtime may carry them.
  it("validates the runtime version facts an available runtime reports", () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "supervised-coding",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified",
      selectableAgents: ["build"],
    };
    for (const runtimeVersion of [
      { opencode: "2.1.4", pinned: "2.1.4", origin: "portable-release" },
      { opencode: "2.0.10", pinned: "2.1.4", origin: "npm-runtime-package" },
      { opencode: "2.2.0-beta.1", pinned: "2.1.4", origin: "dev-checkout" },
    ]) {
      expect(validateCodingWorkbenchRuntimeReadiness({ ...readiness, runtimeVersion })).toEqual({
        ok: true,
        value: { ...readiness, runtimeVersion },
      });
    }
    const valid = { opencode: "2.1.4", pinned: "2.1.4", origin: "portable-release" };
    for (const runtimeVersion of [
      null,
      "2.1.4",
      {},
      { ...valid, origin: "homebrew" },
      { ...valid, opencode: "latest" },
      { ...valid, opencode: "^2.1.4" },
      { ...valid, opencode: "/usr/local/bin/opencode" },
      { ...valid, pinned: 214 },
      { ...valid, opencode: `2.1.4-${"x".repeat(33)}` },
      { ...valid, path: "/opt/keiko" },
    ]) {
      expect(
        validateCodingWorkbenchRuntimeReadiness({ ...readiness, runtimeVersion }).ok,
        JSON.stringify(runtimeVersion),
      ).toBe(false);
    }
    const unavailable = validateCodingWorkbenchRuntimeReadiness({
      schemaVersion: "1",
      requestedMode: "supervised-coding",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: false,
      runtimeUnavailableReason: "payload-missing",
      selectableAgents: ["build"],
      runtimeVersion: valid,
    });
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok)
      expect(unavailable.errors).toContain(
        "runtimeVersion must be absent when the runtime is unavailable",
      );
  });
});

// ADR-0137 D10 (C02, S15): a start or a follow-up may run as one of the runtime's slash commands, and
// a start may reference workspace files like a follow-up. The contract fixes the transport shape and
// the combinations that make no sense; whether the runtime lists the command or the path names a
// contained text file is the server's decision when the turn is dispatched.
describe("Coding Workbench slash commands and first-prompt references", () => {
  const start = {
    requestId: "request-1",
    taskIntent: "Look at the notes",
    requestedMode: "supervised-coding",
    expectedWorkspace: { root: "/work/repository-b" },
  };
  const followUp = { requestId: "request-1", expectedRevision: 4, taskIntent: "Review it" };
  const references = [{ path: "src/index.ts" }, { path: "docs/My Notes.md" }];

  it("pins the closed command-name shape the transport admits", () => {
    for (const name of ["init", "review", "git:commit", "my-command_2", "a.b", "R".repeat(64)]) {
      expect(isCodingWorkbenchCommandName(name), name).toBe(true);
    }
    for (const forged of [
      "",
      "/review",
      " review",
      "re view",
      "../x",
      "a/b",
      "-lead",
      "x".repeat(65),
      "tab\t",
      "new\nline",
      null,
      undefined,
      7,
      ["review"],
    ]) {
      expect(isCodingWorkbenchCommandName(forged), JSON.stringify(forged)).toBe(false);
    }
    expect([...CODING_WORKBENCH_BUILT_IN_COMMAND_NAMES]).toEqual(["init", "review"]);
    expect(CODING_WORKBENCH_BUILT_IN_COMMAND_NAMES.every(isCodingWorkbenchCommandName)).toBe(true);
  });

  it("parses a command request as exactly its name", () => {
    expect(parseCodingWorkbenchCommandRequest({ name: "review" })).toEqual({
      ok: true,
      value: { name: "review" },
    });
    for (const value of [
      null,
      "review",
      [],
      {},
      { name: "" },
      { name: "a b" },
      { name: "x", y: 1 },
    ]) {
      expect(parseCodingWorkbenchCommandRequest(value).ok, JSON.stringify(value)).toBe(false);
    }
  });

  it("admits a command on a follow-up and lets only that request carry an empty text", () => {
    const command = { name: "review" };
    expect(parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, command })).toEqual({
      ok: true,
      value: { ...followUp, command },
    });
    expect(
      parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, taskIntent: "", command }).ok,
      "a command such as /review needs no arguments",
    ).toBe(true);
    expect(
      parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, taskIntent: "" }),
      "an empty text without a command stays refused",
    ).toEqual({ ok: false, errors: ["taskIntent must be a bounded non-empty string"] });
    expect(
      parseCodingWorkbenchRuntimeFollowUpRequest({
        ...followUp,
        taskIntent: "x".repeat(65_537),
        command,
      }).ok,
    ).toBe(false);
    expect(
      parseCodingWorkbenchRuntimeFollowUpRequest({
        ...followUp,
        command,
        references,
        agent: "plan",
      }).ok,
    ).toBe(true);
  });

  it("refuses a malformed command, an unknown command key and a command that is a delivery", () => {
    for (const command of [
      null,
      "review",
      [],
      {},
      { name: "" },
      { name: "a/b" },
      { name: "x", y: 1 },
    ]) {
      expect(
        parseCodingWorkbenchRuntimeFollowUpRequest({ ...followUp, command }).ok,
        JSON.stringify(command),
      ).toBe(false);
    }
    for (const delivery of CODING_WORKBENCH_PROMPT_DELIVERIES) {
      expect(
        parseCodingWorkbenchRuntimeFollowUpRequest({
          ...followUp,
          delivery,
          command: { name: "review" },
        }),
      ).toEqual({ ok: false, errors: ["delivery cannot run a command"] });
    }
  });

  it("admits references and a command on a start, with the follow-up's bounds", () => {
    expect(parseCodingWorkbenchRuntimeStartRequest(start)).toEqual({ ok: true, value: start });
    expect(parseCodingWorkbenchRuntimeStartRequest({ ...start, references })).toEqual({
      ok: true,
      value: { ...start, references },
    });
    const command = { name: "init" };
    expect(parseCodingWorkbenchRuntimeStartRequest({ ...start, command })).toEqual({
      ok: true,
      value: { ...start, command },
    });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({ ...start, taskIntent: "", command }).ok,
      "/init takes no arguments",
    ).toBe(true);
    expect(parseCodingWorkbenchRuntimeStartRequest({ ...start, taskIntent: "" }).ok).toBe(false);
    expect(parseCodingWorkbenchRuntimeRetryRequest({ ...start, references, command }).ok).toBe(
      true,
    );
  });

  it("refuses start references outside the follow-up's bounds, and a command beside an issue", () => {
    const tooMany = Array.from(
      { length: CODING_WORKBENCH_PROMPT_REFERENCES_MAX + 1 },
      (_, index) => ({
        path: `src/file-${String(index)}.ts`,
      }),
    );
    for (const bad of [
      [],
      tooMany,
      [{ path: "/etc/passwd" }],
      [{ path: "../outside.ts" }],
      [{ path: "C:\\x.ts" }],
      [{ path: "a.ts" }, { path: "a.ts" }],
      [{ path: "a.ts", extra: true }],
      [{ path: "p".repeat(CODING_WORKBENCH_PROMPT_REFERENCE_PATH_MAX_CHARS + 1) }],
      "a.ts",
    ]) {
      expect(
        parseCodingWorkbenchRuntimeStartRequest({ ...start, references: bad }).ok,
        JSON.stringify(bad).slice(0, 60),
      ).toBe(false);
    }
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        ...start,
        issueRef: "#42",
        command: { name: "review" },
      }),
    ).toEqual({ ok: false, errors: ["command cannot be combined with an issue reference"] });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({ ...start, issueRef: "#42", references }).ok,
      "references are plain prompt input and may ride an issue-bound start",
    ).toBe(true);
  });

  it("reports the commands a runtime accepts as an optional boolean beside the other inputs", () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "supervised-coding",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified",
      selectableAgents: ["build", "plan"],
    };
    for (const promptInputs of [
      { delivery: true, references: true, commands: true },
      { delivery: false, references: false, commands: false },
      { delivery: true, references: true },
    ]) {
      expect(validateCodingWorkbenchRuntimeReadiness({ ...readiness, promptInputs })).toEqual({
        ok: true,
        value: { ...readiness, promptInputs },
      });
    }
    for (const promptInputs of [
      { delivery: true, references: true, commands: "yes" },
      { delivery: true, references: true, commands: null },
      { delivery: true, references: true, commands: true, slash: true },
    ]) {
      expect(
        validateCodingWorkbenchRuntimeReadiness({ ...readiness, promptInputs }).ok,
        JSON.stringify(promptInputs),
      ).toBe(false);
    }
  });

  it("validates the commands channel as a bounded, duplicate-free listing", () => {
    const commands = [{ name: "init", description: "guided AGENTS.md setup" }, { name: "review" }];
    expect(
      validateCodingWorkbenchRuntimeCommandsChannelPayload({ session: "active", commands }),
    ).toEqual({ ok: true, value: { session: "active", commands } });
    expect(validateCodingWorkbenchRuntimeCommandsChannelPayload({ session: "active" }).ok).toBe(
      true,
    );
    expect(unpairedCodingWorkbenchRuntimeCommandsChannelPayload()).toEqual({ session: "unpaired" });
    expect(
      validateCodingWorkbenchRuntimeCommandsChannelPayload(
        unpairedCodingWorkbenchRuntimeCommandsChannelPayload(),
      ).ok,
    ).toBe(true);
    const tooMany = Array.from({ length: CODING_WORKBENCH_COMMANDS_MAX + 1 }, (_, index) => ({
      name: `command-${String(index)}`,
    }));
    for (const payload of [
      null,
      [],
      { session: "other" },
      { session: "active", commands: "init" },
      { session: "active", commands: [null] },
      { session: "active", commands: [{ name: "a b" }] },
      { session: "active", commands: [{ name: "init", template: "x" }] },
      { session: "active", commands: [{ name: "init" }, { name: "init" }] },
      { session: "active", commands: [{ name: "init", description: "" }] },
      {
        session: "active",
        commands: [
          {
            name: "init",
            description: "d".repeat(CODING_WORKBENCH_COMMAND_DESCRIPTION_MAX_CHARS + 1),
          },
        ],
      },
      { session: "active", commands: tooMany },
      { session: "unpaired", commands },
      { session: "active", commands, extra: true },
    ]) {
      expect(
        validateCodingWorkbenchRuntimeCommandsChannelPayload(payload).ok,
        JSON.stringify(payload).slice(0, 80),
      ).toBe(false);
    }
  });
});

describe("Coding Workbench agent and skill mentions (#3906)", () => {
  const START = {
    requestId: "req_0000000000000001",
    taskIntent: "Ask @general to look at the notes.",
    requestedMode: "governed-assist",
    expectedWorkspace: { root: "/work/repository-b" },
  };

  it("admits bounded agent and skill mentions with the span of the typed token", () => {
    const mentions = {
      agents: [{ name: "general", mention: { start: 4, end: 12, text: "@general" } }],
      skills: [{ id: "review-method" }],
    };
    expect(parseCodingWorkbenchPromptMentions(mentions)).toEqual({ ok: true, value: mentions });
    expect(parseCodingWorkbenchRuntimeStartRequest({ ...START, mentions }).ok).toBe(true);
    expect(
      parseCodingWorkbenchRuntimeFollowUpRequest({
        requestId: "req_0000000000000002",
        expectedRevision: 3,
        taskIntent: "Use $review-method.",
        mentions: { skills: [{ id: "review-method" }] },
      }).ok,
    ).toBe(true);
    expect(isCodingWorkbenchMentionName("explore")).toBe(true);
  });

  it.each([
    ["no list", {}],
    ["an empty list", { agents: [] }],
    ["an unknown key", { agents: [{ name: "general" }], files: [] }],
    ["a name with a path", { agents: [{ name: "../general" }] }],
    ["a name with whitespace", { agents: [{ name: "gen eral" }] }],
    ["a repeated agent", { agents: [{ name: "general" }, { name: "general" }] }],
    ["an extra field", { skills: [{ id: "x", text: "the body" }] }],
    ["an empty span", { agents: [{ name: "general", mention: { start: 4, end: 4, text: "" } }] }],
    [
      "a span that is not its token",
      { agents: [{ name: "general", mention: { start: 0, end: 3, text: "@general" } }] },
    ],
    ["a negative offset", { skills: [{ id: "x", mention: { start: -1, end: 1, text: "$x" } }] }],
    [
      "too many",
      { skills: Array.from({ length: 9 }, (_, index) => ({ id: `s${String(index)}` })) },
    ],
  ])("refuses %s", (_label, mentions) => {
    expect(parseCodingWorkbenchPromptMentions(mentions).ok).toBe(false);
    expect(parseCodingWorkbenchRuntimeStartRequest({ ...START, mentions }).ok).toBe(false);
  });

  it("lists mentionable agents and skills on the commands channel, never when unpaired", () => {
    const payload = {
      session: "active",
      agents: [{ name: "general", description: "General-purpose agent" }],
      skills: [{ id: "review-method", name: "review-method", description: "A method" }],
    };
    expect(validateCodingWorkbenchRuntimeCommandsChannelPayload(payload)).toEqual({
      ok: true,
      value: payload,
    });
    for (const invalid of [
      { session: "unpaired", agents: [] },
      { session: "active", agents: [{ name: "general", system: "the system prompt" }] },
      { session: "active", skills: [{ id: "x", name: "x", content: "the body" }] },
      { session: "active", skills: [{ id: "x" }] },
      { session: "active", agents: [{ name: "a" }, { name: "a" }] },
    ]) {
      expect(
        validateCodingWorkbenchRuntimeCommandsChannelPayload(invalid).ok,
        JSON.stringify(invalid),
      ).toBe(false);
    }
  });
});

describe("Coding Workbench pending messages of a running turn", () => {
  const ITEM_ID = "msg_16b08469d001DaT0xxHG2PAKe6";
  const request = {
    requestId: "req-inbox-1",
    expectedRevision: 7,
    action: "cancel",
    itemId: ITEM_ID,
  };

  it("names exactly two closed actions", () => {
    expect([...CODING_WORKBENCH_RUNTIME_INBOX_ACTIONS]).toEqual(["cancel", "promote"]);
    expect(isCodingWorkbenchRuntimeInboxAction("promote")).toBe(true);
    for (const action of ["steer", "queue", "CANCEL", "", null, 1]) {
      expect(isCodingWorkbenchRuntimeInboxAction(action), String(action)).toBe(false);
    }
  });

  it("accepts only a runtime message id as an item id", () => {
    expect(isCodingWorkbenchRuntimeInboxItemId(ITEM_ID)).toBe(true);
    for (const id of [
      "",
      "msg_",
      "ses_abc",
      "msg_a b",
      "msg_../x",
      `msg_${"a".repeat(252)}`,
      "MSG_abc",
      null,
      7,
    ]) {
      expect(isCodingWorkbenchRuntimeInboxItemId(id), String(id)).toBe(false);
    }
  });

  it("parses the revision-bound action request with its exact keys", () => {
    expect(parseCodingWorkbenchRuntimeInboxRequest(request)).toEqual({ ok: true, value: request });
    expect(parseCodingWorkbenchRuntimeInboxRequest({ ...request, action: "promote" }).ok).toBe(
      true,
    );
    for (const body of [
      null,
      [],
      {},
      { ...request, action: "steer" },
      { ...request, itemId: "ses_x" },
      { ...request, expectedRevision: -1 },
      { ...request, expectedRevision: 1.5 },
      { ...request, requestId: "bad id" },
      { ...request, delivery: "steer" },
      { requestId: request.requestId, expectedRevision: 1, action: "cancel" },
    ]) {
      expect(parseCodingWorkbenchRuntimeInboxRequest(body).ok, JSON.stringify(body)).toBe(false);
    }
  });

  it("validates the inbox channel as a bounded, duplicate-free listing of previews", () => {
    const items = [
      { itemId: ITEM_ID, delivery: "steer", preview: "Use the new logger" },
      { itemId: "msg_16b08469d002DaT0xxHG2PAKe6", delivery: "queue", preview: "" },
    ];
    expect(validateCodingWorkbenchRuntimeInboxChannelPayload({ session: "active", items })).toEqual(
      { ok: true, value: { session: "active", items } },
    );
    expect(
      validateCodingWorkbenchRuntimeInboxChannelPayload({ session: "active", items: [] }).ok,
    ).toBe(true);
    expect(validateCodingWorkbenchRuntimeInboxChannelPayload({ session: "active" }).ok).toBe(true);
    expect(unpairedCodingWorkbenchRuntimeInboxChannelPayload()).toEqual({ session: "unpaired" });
    expect(
      validateCodingWorkbenchRuntimeInboxChannelPayload(
        unpairedCodingWorkbenchRuntimeInboxChannelPayload(),
      ).ok,
    ).toBe(true);
    const tooMany = Array.from(
      { length: CODING_WORKBENCH_RUNTIME_INBOX_ITEMS_MAX + 1 },
      (_, index) => ({
        itemId: `msg_item${String(index)}`,
        delivery: "queue",
        preview: "x",
      }),
    );
    const [first] = items;
    for (const payload of [
      null,
      [],
      { session: "other" },
      { session: "active", items: "all" },
      { session: "active", items: [null] },
      { session: "active", items: [{ ...first, delivery: "later" }] },
      { session: "active", items: [{ ...first, itemId: "ses_x" }] },
      { session: "active", items: [{ ...first, text: "the full message" }] },
      { session: "active", items: [{ itemId: ITEM_ID, delivery: "steer" }] },
      { session: "active", items: [first, first] },
      {
        session: "active",
        items: [
          { ...first, preview: "p".repeat(CODING_WORKBENCH_RUNTIME_INBOX_PREVIEW_MAX_CHARS + 1) },
        ],
      },
      // A bidirectional override in a preview is the reordering a display surface must never see.
      { session: "active", items: [{ ...first, preview: "safe \u202Egnp.exe" }] },
      { session: "active", items: tooMany },
      { session: "unpaired", items },
      { session: "active", items, extra: true },
    ]) {
      expect(
        validateCodingWorkbenchRuntimeInboxChannelPayload(payload).ok,
        JSON.stringify(payload).slice(0, 80),
      ).toBe(false);
    }
  });
});

describe("explicit Coding Jira administrative connector scope", () => {
  const request = {
    requestId: "admin-start",
    taskIntent: "Review Jira administration",
    requestedMode: "autonomous-delivery",
    expectedWorkspace: { root: "/work/repository-b" },
    jiraPodId: "0d6c5d3e-7a41-4f0e-9a52-3c1f8e4b7a10",
  };
  it("accepts only the closed additional scope with an explicitly selected Pod", () => {
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        ...request,
        connectorScopes: ["issue-tracker.admin"],
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseCodingWorkbenchRuntimeStartRequest({ ...request, connectorScopes: [] }),
    ).toMatchObject({ ok: true });
    expect(parseCodingWorkbenchRuntimeStartRequest(request)).toMatchObject({ ok: true });
    for (const connectorScopes of [
      null,
      "issue-tracker.admin",
      ["secrets.read"],
      ["issue-tracker.write"],
      ["issue-tracker.admin", "issue-tracker.admin"],
    ]) {
      expect(
        parseCodingWorkbenchRuntimeStartRequest({ ...request, connectorScopes }),
      ).toMatchObject({ ok: false });
    }
    expect(
      parseCodingWorkbenchRuntimeStartRequest({
        ...request,
        jiraPodId: undefined,
        connectorScopes: ["issue-tracker.admin"],
      }),
    ).toMatchObject({ ok: false });
  });
});

describe("the refused agent model count fact (U-53)", () => {
  const fact = {
    schemaVersion: "1",
    cursor: "run-1:3",
    sequence: 3,
    occurredAt: "2026-11-28T05:00:00.000Z",
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: 4,
    eventKind: "native-agent-models-refused",
    refusedAgentModelCount: 2,
    replacedAgentModels: [{ agent: "reviewer", wanted: "lab/gone", used: "gemma-large" }],
  };

  it("admits a positive count on its own kind only", () => {
    expect(validateCodingWorkbenchRuntimeSseEvent(fact).ok).toBe(true);
    expect(validateCodingWorkbenchRuntimeSseEvent({ ...fact, refusedAgentModelCount: -1 }).ok).toBe(
      false,
    );
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...fact, refusedAgentModelCount: "2" }).ok,
    ).toBe(false);
    const { refusedAgentModelCount: _count, ...withoutCount } = fact;
    expect(validateCodingWorkbenchRuntimeSseEvent(withoutCount).ok).toBe(false);
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...fact, eventKind: "runtime-health" }).ok,
    ).toBe(false);
  });
});

describe("the replaced agent models fact", () => {
  const fact = {
    schemaVersion: "1",
    cursor: "run-1:3",
    sequence: 3,
    occurredAt: "2026-12-24T05:00:00.000Z",
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: 4,
    eventKind: "native-agent-models-refused",
    refusedAgentModelCount: 0,
  };
  const ok = (replacedAgentModels: unknown): boolean =>
    validateCodingWorkbenchRuntimeSseEvent({ ...fact, replacedAgentModels }).ok;

  it("admits named agents with an optional wish and used model, and an empty list", () => {
    expect(ok([])).toBe(true);
    expect(ok([{ agent: "reviewer" }, { agent: "bench", wanted: "a/b:c", used: "d" }])).toBe(true);
  });

  it.each([
    [undefined],
    ["reviewer"],
    [[null]],
    [[{ wanted: "a" }]],
    [[{ agent: "two words" }]],
    [[{ agent: "x", wanted: "line\nbreak" }]],
    [[{ agent: "x", used: "a".repeat(129) }]],
    [[{ agent: "x", note: "more" }]],
    [Array.from({ length: 33 }, () => ({ agent: "x" }))],
  ])("refuses %j", (value) => {
    expect(ok(value)).toBe(false);
  });
});

describe("the native subagent count fact (U-52)", () => {
  const fact = {
    schemaVersion: "1",
    cursor: "run-1:3",
    sequence: 3,
    occurredAt: "2026-11-28T05:00:00.000Z",
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: 4,
    eventKind: "native-subagents-changed",
    activeSubagentCount: 2,
  };

  it("admits a count on its own kind only", () => {
    expect(validateCodingWorkbenchRuntimeSseEvent(fact).ok).toBe(true);
    expect(validateCodingWorkbenchRuntimeSseEvent({ ...fact, activeSubagentCount: 0 }).ok).toBe(
      true,
    );
    expect(validateCodingWorkbenchRuntimeSseEvent({ ...fact, activeSubagentCount: -1 }).ok).toBe(
      false,
    );
    expect(validateCodingWorkbenchRuntimeSseEvent({ ...fact, activeSubagentCount: "2" }).ok).toBe(
      false,
    );
    const { activeSubagentCount: _count, ...withoutCount } = fact;
    expect(validateCodingWorkbenchRuntimeSseEvent(withoutCount).ok).toBe(false);
    expect(
      validateCodingWorkbenchRuntimeSseEvent({ ...fact, eventKind: "runtime-health" }).ok,
    ).toBe(false);
  });
});

describe("the starting MCP server count fact (slow MCP servers, 2026-12-12)", () => {
  const fact = {
    schemaVersion: "1",
    cursor: "run-1:3",
    sequence: 3,
    occurredAt: "2026-12-12T18:00:00.000Z",
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: 4,
    eventKind: "native-mcp-starting-changed",
    startingMcpServerCount: 1,
  };

  it("admits a count on its own kind only", () => {
    const valid = (value: unknown): boolean => validateCodingWorkbenchRuntimeSseEvent(value).ok;
    expect(valid(fact)).toBe(true);
    expect(valid({ ...fact, startingMcpServerCount: 0 })).toBe(true);
    expect(valid({ ...fact, startingMcpServerCount: -1 })).toBe(false);
    expect(valid({ ...fact, startingMcpServerCount: "1" })).toBe(false);
    const { startingMcpServerCount: _count, ...withoutCount } = fact;
    expect(valid(withoutCount)).toBe(false);
    expect(valid({ ...fact, eventKind: "native-subagents-changed" })).toBe(false);
  });
});

// 2026-11-29: an image or PDF the human attached from outside the workspace rides inline on the
// prompt; the transport bounds its name and its base64 and the server decides what it is.
describe("attached prompt files", () => {
  const png = "iVBORw0KGgo=";
  const parse = (entry: unknown): ReturnType<typeof parseCodingWorkbenchPromptReferences> =>
    parseCodingWorkbenchPromptReferences([entry]);

  it("admits a named file with bounded base64 beside a workspace reference", () => {
    const parsed = parseCodingWorkbenchPromptReferences([
      { attached: { name: "Screenshot 2026-11-29.png", data: png } },
      { path: "src/app.ts" },
    ]);
    expect(parsed.ok).toBe(true);
  });

  it.each([
    ["no name", { attached: { data: png } }],
    ["an empty name", { attached: { name: " ", data: png } }],
    ["a path as name", { attached: { name: "../x.png", data: png } }],
    ["a backslash name", { attached: { name: "a\\b.png", data: png } }],
    ["a control character", { attached: { name: "a\u0007.png", data: png } }],
    ["no data", { attached: { name: "a.png" } }],
    ["data that is not base64", { attached: { name: "a.png", data: "not base64!" } }],
    ["misaligned base64", { attached: { name: "a.png", data: "abc" } }],
    ["an extra key", { attached: { name: "a.png", data: png, mimeType: "image/png" } }],
    ["a path beside it", { attached: { name: "a.png", data: png }, path: "a.png" }],
    ["no object", { attached: "a.png" }],
    [
      "data above the media bound",
      {
        attached: {
          name: "a.png",
          data: Buffer.alloc(CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES + 3).toString("base64"),
        },
      },
    ],
    // Review 2026-11-29: 512 KiB + 1 encodes to the same length as 512 KiB.
    [
      "data 1 byte above the media bound",
      {
        attached: {
          name: "a.png",
          data: Buffer.alloc(CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES + 1).toString("base64"),
        },
      },
    ],
    [
      "data 2 bytes above the media bound",
      {
        attached: {
          name: "a.png",
          data: Buffer.alloc(CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES + 2).toString("base64"),
        },
      },
    ],
  ])("refuses %s", (_name, entry) => {
    expect(parse(entry).ok).toBe(false);
  });

  it.each([0, 1, 2])("admits data exactly at the media bound, less %i byte(s)", (under) => {
    const data = Buffer.alloc(CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES - under).toString(
      "base64",
    );
    expect(parse({ attached: { name: "a.png", data } }).ok).toBe(true);
  });

  it("tells an attached file from a workspace reference", () => {
    expect(isCodingWorkbenchPromptAttachedFile({ attached: { name: "a", data: png } })).toBe(true);
    expect(isCodingWorkbenchPromptAttachedFile({ path: "a" })).toBe(false);
  });
});

describe("Knowledge Pods selected for a Coding run", () => {
  const request = {
    requestId: "knowledge-start",
    taskIntent: "Implement the requirement",
    requestedMode: "governed-assist",
    expectedWorkspace: { root: "/work/repository-b" },
  };
  it("accepts capsules and capsule sets by id, and an empty selection", () => {
    for (const knowledgeScopes of [
      [],
      [{ kind: "capsule", capsuleId: "cap-1" }],
      [
        { kind: "capsule", capsuleId: "cap-1" },
        { kind: "capsule-set", capsuleSetId: "set-1" },
      ],
    ])
      expect(
        parseCodingWorkbenchRuntimeStartRequest({ ...request, knowledgeScopes }),
      ).toMatchObject({ ok: true });
  });
  it("refuses malformed, duplicate, padded, extra-keyed and oversized selections", () => {
    for (const knowledgeScopes of [
      "cap-1",
      [null],
      [{ kind: "capsule" }],
      [{ kind: "capsule", capsuleId: "" }],
      [{ kind: "capsule", capsuleId: " cap-1" }],
      [{ kind: "capsule", capsuleId: "x".repeat(201) }],
      [{ kind: "capsule-set", capsuleId: "cap-1" }],
      [{ kind: "capsule", capsuleId: "cap-1", name: "Specs" }],
      [{ kind: "folder", capsuleId: "cap-1" }],
      [
        { kind: "capsule", capsuleId: "cap-1" },
        { kind: "capsule", capsuleId: "cap-1" },
      ],
      Array.from({ length: CODING_WORKBENCH_KNOWLEDGE_SCOPES_MAX + 1 }, (_unused, index) => ({
        kind: "capsule",
        capsuleId: `cap-${String(index)}`,
      })),
    ])
      expect(
        parseCodingWorkbenchRuntimeStartRequest({ ...request, knowledgeScopes }),
      ).toMatchObject({ ok: false });
  });
  it("names one selection by a canonical key", () => {
    expect(codingWorkbenchKnowledgeScopeKey({ kind: "capsule", capsuleId: "a" })).toBe("capsule:a");
    expect(codingWorkbenchKnowledgeScopeKey({ kind: "capsule-set", capsuleSetId: "a" })).toBe(
      "capsule-set:a",
    );
    expect(
      codingWorkbenchKnowledgeScopeKey({ kind: "capsule-set", capsuleId: "a" }),
    ).toBeUndefined();
  });
});

describe("parseCodingWorkbenchRunMemoriesChannelPayload", () => {
  const entry = { memoryId: "memory-1", bodyExcerpt: "Use Prettier.", via: "recall" };

  it("keeps a cut list's partial flag only next to its memories", () => {
    expect(
      parseCodingWorkbenchRunMemoriesChannelPayload({
        session: "active",
        memories: [entry],
        partial: true,
      }),
    ).toEqual({ session: "active", memories: [entry], partial: true });
    expect(
      parseCodingWorkbenchRunMemoriesChannelPayload({ session: "active", memories: [entry] }),
    ).toEqual({ session: "active", memories: [entry] });
  });

  it("refuses a partial flag that is not true or that stands without memories", () => {
    for (const payload of [
      { session: "active", memories: [entry], partial: false },
      { session: "active", memories: [entry], partial: "yes" },
      { session: "active", partial: true },
      { session: "unpaired", partial: true },
    ])
      expect(parseCodingWorkbenchRunMemoriesChannelPayload(payload)).toBeUndefined();
  });

  it("keeps an unavailable flag beside an empty list", () => {
    expect(
      parseCodingWorkbenchRunMemoriesChannelPayload({
        session: "active",
        memories: [],
        unavailable: true,
      }),
    ).toEqual({ session: "active", memories: [], unavailable: true });
  });

  it("refuses an unavailable flag that is not true, stands alone, or qualifies listed memories", () => {
    for (const payload of [
      { session: "active", memories: [], unavailable: false },
      { session: "active", unavailable: true },
      { session: "active", memories: [entry], unavailable: true },
      { session: "active", memories: [], partial: true, unavailable: true },
      { session: "unpaired", unavailable: true },
    ])
      expect(parseCodingWorkbenchRunMemoriesChannelPayload(payload)).toBeUndefined();
  });
});

describe("the refused project agents fact", () => {
  const fact = {
    schemaVersion: "1",
    cursor: "run-1:4",
    sequence: 4,
    occurredAt: "2026-11-28T05:00:00.000Z",
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: 4,
    eventKind: "native-project-agents-refused",
    refusedProjectAgents: [{ name: "guarded", reason: "restriction" }],
  };
  const check = (patch: Record<string, unknown>): boolean =>
    validateCodingWorkbenchRuntimeSseEvent({ ...fact, ...patch }).ok;

  it("admits names with a closed cause on its own kind only", () => {
    expect(check({})).toBe(true);
    const unsupported = [undefined, "command", "skill"].flatMap((kind) =>
      Array.from({ length: 32 }, (_, index) => ({
        name: `n${String(index)}`,
        reason: "unsupported",
        ...(kind === undefined ? {} : { kind }),
      })),
    );
    expect(check({ refusedProjectAgents: unsupported })).toBe(true);
    expect(check({ eventKind: "runtime-health" })).toBe(false);
    expect(check({ refusedProjectAgents: undefined })).toBe(false);
  });

  it.each([
    [[]],
    [[{ name: "guarded", reason: "because" }]],
    [[{ name: "two words", reason: "restriction" }]],
    [[{ name: "ship", reason: "restriction", kind: "command" }]],
    [[{ name: "ship", reason: "unsupported", kind: "plugin" }]],
    [Array.from({ length: 33 }, () => ({ name: "a", reason: "unsupported", kind: "skill" }))],
    [[{ name: "a".repeat(81), reason: "restriction" }]],
    [[{ name: "guarded", reason: "restriction", prompt: "text of the file" }]],
    [Array.from({ length: 33 }, () => ({ name: "a", reason: "restriction" }))],
  ])("refuses %j", (agents) => {
    expect(check({ refusedProjectAgents: agents })).toBe(false);
  });
});
