import { MAX_RECURSIVE_TEXT_FILE_BYTES } from "./workspace-contract-primitives.js";
import { MAX_SUPPORT_REPORT_BYTES } from "./support-report.js";
import { describe, expect, it } from "vitest";
import { ACTIVITY_LOG_OPERATION_REGISTRY } from "./activity-log-operations.generated.js";

import {
  CLIENT_GIT_CLIENT_ADDITION_REFUSALS,
  ACTIVITY_LOG_READINESS_REASONS,
  isClientDiagnosticFrame,
  isPersistedClientDiagnosticFrame,
  ACTIVITY_LOG_READINESS_STATES,
  ACTIVITY_LOG_WRITER_KINDS,
  CLIENT_BINDING_CANDIDATES_MAX,
  CLIENT_BINDING_FAILURE_OUTCOMES,
  CLIENT_BINDING_PROJECT_OPEN_ATTEMPTS_MAX,
  CLIENT_BINDING_OUTCOMES,
  CLIENT_BINDING_REFERENCE_SHAPES,
  CLIENT_BINDING_RELATED_CORRELATIONS_MAX,
  CLIENT_BINDING_DECIDING_LOADS_MAX,
  CLIENT_GIT_CLIENT_OPERATION_FAILURE_OUTCOMES,
  CLIENT_GIT_CLIENT_OPERATION_KINDS,
  CLIENT_GIT_CLIENT_OPERATION_OUTCOMES,
  CLIENT_SESSION_REPAIR_OUTCOMES,
  CLIENT_SESSION_REPAIR_ROUTINE_OUTCOMES,
  CLIENT_SESSION_REPAIR_STREAMS,
  CLIENT_SELECT_DISMISSAL_FOCUS_LOCATIONS,
  CLIENT_CODING_REQUEST_DEADLINE_MS_MAX,
  CLIENT_CODING_RUNTIME_CALLS,
  CLIENT_CODING_RUN_RESTORE_SIZE_MAX,
  CLIENT_CODING_RUN_RESTORE_COUNT_MAX,
  CLIENT_CITATION_HIGHLIGHT_BOX_MAX,
  CLIENT_KNOWLEDGE_CATALOG_COUNT_MAX,
  CLIENT_SELECT_DISMISSAL_REASONS,
  CLIENT_DIAGNOSTIC_KINDS,
  CLIENT_DIAGNOSTIC_LOSS_COUNT_KEYS,
  CLIENT_DIAGNOSTIC_LOSS_COUNT_MAX,
  CLIENT_DIAGNOSTIC_MESSAGE_MAX_LENGTH,
  CLIENT_DIAGNOSTIC_READY_STATES,
  CLIENT_STAGE_DURATION_MS_MAX,
  CLIENT_STAGE_IDS,
  CLIENT_WINDOW_HELP_BARGE_INS,
  CLIENT_WINDOW_HELP_PAUSES,
  CLIENT_WINDOW_HELP_TOPICS,
  CLIENT_WINDOW_HELP_POINT_MODES,
  CLIENT_WINDOW_HELP_POINT_OUTCOMES,
  CLIENT_WINDOW_HELP_READ_MODES,
  CLIENT_WINDOW_HELP_STEPS_MAX,
  CLIENT_WINDOW_HELP_TRIGGERS,
  CLIENT_WINDOW_HELP_TURN_OUTCOMES,
  CLIENT_WINDOW_HELP_VOICE_STATES,
  CLIENT_STAGE_ORDINAL_MAX,
  CLIENT_VOICE_DIALOGUE_STAGES,
  CLIENT_VOICE_CAPTURE_REASONS,
  CLIENT_VOICE_CAPTURE_ERRORS,
  LINUX_GATEWAY_DIAGNOSTIC_KINDS,
  CREDENTIAL_CUSTODY_STATES,
  isActivityLogReadinessSnapshot,
  isCredentialCustodyState,
  isClientBindingIngestRequest,
  isClientDiagnosticIngestRequest,
  isClientGitRetryAttemptIngestRequest,
  isClientSessionRepairIngestRequest,
  isClientDiagnosticKind,
  isClientDiagnosticLossCount,
  isClientStageIngestRequest,
  isLinuxGatewayDiagnosticKind,
  isServerInstanceId,
  CLIENT_ERROR_CLASSES,
  clientErrorClass,
  type ClientGitRetryOperation,
} from "./diagnostics.js";

function validRequest(): Record<string, unknown> {
  return {
    message: "boundary caught TypeError",
    clientTs: "2026-08-21T10:00:00.000Z",
  };
}

describe("scope notice and evidence inspection diagnostic contracts", () => {
  const envelope = { ...validRequest(), correlationId: "scope-action-123" };
  const scopeNotice = { reason: "narrowed-to-file", scopeKind: "files", pathCount: 1 };
  const evidenceInspection = { reason: "file-table-opened", readFileCount: 2, omittedFileCount: 1 };

  it("admits correlated closed scope changes and healthy evidence inspection", () => {
    expect(isClientDiagnosticIngestRequest({ ...envelope, scopeNotice })).toBe(true);
    expect(isClientDiagnosticIngestRequest({ ...envelope, evidenceInspection })).toBe(true);
  });

  it.each([
    { reason: "narrowed-to-directory", scopeKind: "directory", pathCount: 1 },
    { reason: "widened", scopeKind: "workspace-root", pathCount: 0 },
    { reason: "pinned-folder", scopeKind: "directory", pathCount: 1 },
    { reason: "pinned-folder", scopeKind: "workspace-root", pathCount: 0 },
    { reason: "missing-evidence-added", scopeKind: "files", pathCount: 2 },
    { reason: "app-data-contained", scopeKind: "workspace-root", pathCount: 0 },
    { reason: "app-data-selected", scopeKind: "directory", pathCount: 1 },
    { reason: "app-data-selected", scopeKind: "files", pathCount: 2 },
  ])("admits each coherent scope action %j", (notice) => {
    expect(isClientDiagnosticIngestRequest({ ...envelope, scopeNotice: notice })).toBe(true);
  });

  it.each([
    { reason: "private/path.ts" },
    { scopeKind: "private/path.ts" },
    { pathCount: -1 },
    { pathCount: 1.5 },
    { pathCount: Number.MAX_SAFE_INTEGER },
    { pathCount: 0 },
    { scopeKind: "workspace-root", pathCount: 1 },
    { reason: "narrowed-to-directory", scopeKind: "directory", pathCount: 2 },
    { reason: "narrowed-to-file", scopeKind: "directory" },
    { reason: "pinned-folder" },
    { reason: "missing-evidence-added", scopeKind: "directory" },
    { reason: "app-data-contained", scopeKind: "workspace-root", pathCount: 1 },
    { reason: "app-data", scopeKind: "workspace-root", pathCount: 0 },
    { path: "private/path.ts" },
  ])("refuses malformed or content-bearing scope facts %j", (patch) => {
    expect(
      isClientDiagnosticIngestRequest({ ...envelope, scopeNotice: { ...scopeNotice, ...patch } }),
    ).toBe(false);
  });

  it.each([
    { reason: "private/path.ts" },
    { readFileCount: -1 },
    { readFileCount: Number.MAX_SAFE_INTEGER },
    { omittedFileCount: 1.5 },
    { path: "private/path.ts" },
    { reason: "manifest-fetch-failed" },
  ])("refuses malformed or insufficient inspection facts %j", (patch) => {
    expect(
      isClientDiagnosticIngestRequest({
        ...envelope,
        evidenceInspection: { ...evidenceInspection, ...patch },
      }),
    ).toBe(false);
  });

  it("requires a canonical correlation and refuses mixed report families", () => {
    expect(
      isClientDiagnosticIngestRequest({ ...envelope, correlationId: undefined, scopeNotice }),
    ).toBe(false);
    expect(isClientDiagnosticIngestRequest({ ...envelope, scopeNotice, evidenceInspection })).toBe(
      false,
    );
  });

  it("admits a manifest failure only with closed failure facts", () => {
    const failure = {
      ...envelope,
      evidenceInspection: { reason: "manifest-fetch-failed" },
      errorKind: "unavailable",
      errorEvidence: { errorClass: "TypeError", frames: [], causeChain: [] },
    };
    expect(isClientDiagnosticIngestRequest(failure)).toBe(true);
    expect(isClientDiagnosticIngestRequest({ ...failure, errorKind: undefined })).toBe(false);
    expect(isClientDiagnosticIngestRequest({ ...failure, errorEvidence: undefined })).toBe(false);
    expect(isClientDiagnosticIngestRequest({ ...failure, evidenceInspection })).toBe(false);
  });
});

describe("Linux gateway diagnostic contract", () => {
  it("accepts every closed kind and rejects extensions or non-strings", () => {
    for (const kind of LINUX_GATEWAY_DIAGNOSTIC_KINDS) {
      expect(isLinuxGatewayDiagnosticKind(kind)).toBe(true);
    }
    expect(isLinuxGatewayDiagnosticKind("")).toBe(false);
    expect(isLinuxGatewayDiagnosticKind("host-relay-failed:private-detail")).toBe(false);
    expect(isLinuxGatewayDiagnosticKind({ kind: "host-relay-failed" })).toBe(false);
  });
});

describe("isClientDiagnosticIngestRequest", () => {
  it("accepts the minimal required shape", () => {
    expect(isClientDiagnosticIngestRequest(validRequest())).toBe(true);
  });

  it("accepts every optional field populated with an in-range value", () => {
    for (const readyState of CLIENT_DIAGNOSTIC_READY_STATES) {
      for (const kind of CLIENT_DIAGNOSTIC_KINDS) {
        expect(
          isClientDiagnosticIngestRequest({
            ...validRequest(),
            readyState,
            correlationId: "abcdefgh",
            kind,
            ...(kind === "voice-dialogue" ? { voiceDialogueStage: "started" } : {}),
            ...(kind === "delivery-loss" ? { loss: { postsThrottled: 5 } } : {}),
          }),
        ).toBe(true);
      }
    }
  });

  it("requires a closed stage for voice dialogue and rejects unrelated stage injection", () => {
    for (const voiceDialogueStage of CLIENT_VOICE_DIALOGUE_STAGES) {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          kind: "voice-dialogue",
          voiceDialogueStage,
        }),
      ).toBe(true);
    }
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), kind: "voice-dialogue" })).toBe(
      false,
    );
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        kind: "voice-dialogue",
        voiceDialogueStage: "private user text",
      }),
    ).toBe(false);
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        kind: "other",
        voiceDialogueStage: "turn-submitted",
      }),
    ).toBe(false);
  });

  it("rejects a non-object value", () => {
    expect(isClientDiagnosticIngestRequest(null)).toBe(false);
    expect(isClientDiagnosticIngestRequest(undefined)).toBe(false);
    expect(isClientDiagnosticIngestRequest("a string")).toBe(false);
    expect(isClientDiagnosticIngestRequest(["array"])).toBe(false);
  });

  it("rejects a missing or non-string message", () => {
    expect(isClientDiagnosticIngestRequest({ clientTs: validRequest().clientTs })).toBe(false);
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), message: 42 })).toBe(false);
  });

  it("rejects an empty message", () => {
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), message: "" })).toBe(false);
  });

  it(`rejects a message over ${String(CLIENT_DIAGNOSTIC_MESSAGE_MAX_LENGTH)} characters`, () => {
    const tooLong = "a".repeat(CLIENT_DIAGNOSTIC_MESSAGE_MAX_LENGTH + 1);
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), message: tooLong })).toBe(false);
  });

  it(`accepts a message at exactly ${String(CLIENT_DIAGNOSTIC_MESSAGE_MAX_LENGTH)} characters`, () => {
    const atLimit = "a".repeat(CLIENT_DIAGNOSTIC_MESSAGE_MAX_LENGTH);
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), message: atLimit })).toBe(true);
  });

  it("rejects a missing or malformed clientTs", () => {
    expect(isClientDiagnosticIngestRequest({ message: validRequest().message })).toBe(false);
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), clientTs: "not-a-date" })).toBe(
      false,
    );
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), clientTs: "2026-08-21" })).toBe(
      false,
    );
  });

  // `Date.parse` silently normalizes a calendar-invalid instant instead of rejecting it (e.g.
  // `2026-02-30T10:00:00.000Z` becomes `2026-03-02T10:00:00.000Z`), so a shape-only regex plus
  // `!Number.isNaN(Date.parse(...))` accepts a date that never happened on the calendar.
  it("rejects a calendar-invalid clientTs that Date.parse would silently normalize", () => {
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), clientTs: "2026-02-30T10:00:00.000Z" }),
    ).toBe(false);
    // April has 30 days; the 31st does not exist.
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), clientTs: "2026-04-31T00:00:00Z" }),
    ).toBe(false);
    // Hour 24 does not exist as a clock value.
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), clientTs: "2026-08-21T24:00:00Z" }),
    ).toBe(false);
    // The last valid day of February in a non-leap year.
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), clientTs: "2027-02-28T00:00:00Z" }),
    ).toBe(true);
  });

  it("rejects a readyState outside the closed 0|1|2 vocabulary", () => {
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), readyState: 3 })).toBe(false);
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), readyState: "1" })).toBe(false);
  });

  it("rejects a kind outside the closed vocabulary", () => {
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), kind: "crash" })).toBe(false);
  });

  // #3557 review: a failure the page classified keeps its closed class, e.g. a refused connection.
  it("accepts a classified error kind from the closed vocabulary and refuses any other", () => {
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), errorKind: "unavailable" })).toBe(
      true,
    );
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), errorKind: "exploded" })).toBe(
      false,
    );
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), errorKind: 503 })).toBe(false);
  });

  it("rejects a correlationId that is empty or over the bounded length", () => {
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), correlationId: "" })).toBe(false);
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), correlationId: "a".repeat(129) }),
    ).toBe(false);
  });

  it("accepts only a complete body-free git-change description response identity", () => {
    const gitChangeDescription = {
      action: "apply",
      disposition: "discarded",
      relationshipId: "rel-1",
      snapshotDigest: "a".repeat(64),
      proposalId: "prop-1",
      outcome: "observed",
    };
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), gitChangeDescription })).toBe(true);
    for (const invalid of [
      { ...gitChangeDescription, action: "write" },
      { ...gitChangeDescription, disposition: "ignored" },
      { ...gitChangeDescription, relationshipId: "/customer/repository" },
      { ...gitChangeDescription, snapshotDigest: "a".repeat(63) },
      { ...gitChangeDescription, proposalId: "contains spaces" },
      { ...gitChangeDescription, outcome: "body" },
    ]) {
      expect(
        isClientDiagnosticIngestRequest({ ...validRequest(), gitChangeDescription: invalid }),
      ).toBe(false);
    }
  });

  it("accepts only a complete body-free workspace trust binding", () => {
    const workspaceTrustBinding = {
      repositoryId: "repository-a",
      workspaceId: "workspace-a",
    };
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), workspaceTrustBinding })).toBe(
      true,
    );
    for (const invalid of [
      { ...workspaceTrustBinding, repositoryId: "/customer/repository" },
      { ...workspaceTrustBinding, workspaceId: "contains spaces" },
      { repositoryId: workspaceTrustBinding.repositoryId },
    ]) {
      expect(
        isClientDiagnosticIngestRequest({ ...validRequest(), workspaceTrustBinding: invalid }),
      ).toBe(false);
    }
  });

  it("accepts the Local identity namespace without accepting paths or arbitrary namespaced data", () => {
    const request = (workspaceId: unknown): unknown => ({
      ...validRequest(),
      workspaceTrustBinding: { repositoryId: "repository-a", workspaceId },
    });
    expect(isClientDiagnosticIngestRequest(request(`local:${"a".repeat(64)}`))).toBe(true);
    for (const invalid of [
      undefined,
      42,
      "local:/customer/repository",
      "file:///customer/repository",
      "local:customer-name",
      `local:${"a".repeat(63)}`,
      `local:${"a".repeat(65)}`,
      `local:${"g".repeat(64)}`,
      `other:${"a".repeat(64)}`,
    ]) {
      expect(isClientDiagnosticIngestRequest(request(invalid))).toBe(false);
    }
  });

  // PR #3625 review: a Git-client operation settling after its own surface (an add-repository
  // dialog, a manual retry panel) is already gone. The two families — a discarded add-repository
  // result, a retried read — never mix: an operation from one family can never carry the other
  // family's outcome.
  it("accepts only a git-client operation whose outcome matches its operation's family", () => {
    const discardedClone = { operation: "repository-clone", outcome: "discarded-succeeded" };
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        correlationId: "ui_repo-0001",
        gitClientOperation: discardedClone,
      }),
    ).toBe(true);
    const recoveredRetry = { operation: "status-read", outcome: "retry-recovered" };
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), gitClientOperation: recoveredRetry }),
    ).toBe(true);
    for (const invalid of [
      { operation: "write-file", outcome: "discarded-succeeded" },
      { operation: "repository-clone", outcome: "exploded" },
      { operation: "repository-register", outcome: "retry-failed" },
      { operation: "status-read", outcome: "discarded-failed" },
      { operation: "branches-read", outcome: "discarded-succeeded" },
      { operation: "repository-clone" },
      { outcome: "discarded-succeeded" },
    ]) {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "ui_repo-0001",
          gitClientOperation: invalid,
        }),
      ).toBe(false);
    }
  });

  // This guard only asserts wire SHAPE (AGENTS.md: "reuse first" — the leaf must not duplicate
  // `correlation.ts`'s alphabet policy). A shape-conforming but semantically invalid id is the
  // server route's job to reject via `isValidCorrelationId`, never this guard's.
  it("accepts a correlationId shape that a stricter server-side policy would still reject", () => {
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), correlationId: "not valid!!" }),
    ).toBe(true);
  });

  // PR #3625 review (GitClientWindow.tsx finding): the closed unavailable reason is evidence for a
  // resolved-unavailable retry failure only — never a discard, and never a recovered or superseded
  // retry — so a reason on any other outcome must refuse the whole report, fail-closed.
  it("accepts the closed unavailable reason only alongside retry-failed", () => {
    const retryFailedWithReason = {
      operation: "status-read",
      outcome: "retry-failed",
      reason: "git-error",
    };
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        gitClientOperation: retryFailedWithReason,
      }),
    ).toBe(true);
    for (const invalid of [
      { operation: "status-read", outcome: "retry-recovered", reason: "git-error" },
      { operation: "status-read", outcome: "retry-superseded", reason: "git-error" },
      { operation: "repository-clone", outcome: "discarded-failed", reason: "git-error" },
      { operation: "status-read", outcome: "retry-failed", reason: "not-a-real-reason" },
      { operation: "status-read", outcome: "retry-failed", reason: 7 },
    ]) {
      expect(
        isClientDiagnosticIngestRequest({ ...validRequest(), gitClientOperation: invalid }),
      ).toBe(false);
    }
  });

  // #4616: a failed repository addition names the closed refusal the person read, and nothing else
  // may carry one, so a refusal can never decorate a start, a success, a discard or a read.
  it("accepts a closed refusal only on a failed repository addition", () => {
    for (const [operation, refusal] of [
      ["repository-clone", "destination-exists"],
      ["repository-clone", "repository-url-invalid"],
      ["repository-register", "folder-denied"],
      ["repository-clone", "other"],
      ["repository-register", "other"],
    ]) {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "ui_repo-0001",
          gitClientOperation: { operation, outcome: "failed", refusal },
        }),
      ).toBe(true);
    }
    for (const invalid of [
      { operation: "repository-clone", outcome: "started", refusal: "destination-exists" },
      { operation: "repository-clone", outcome: "succeeded", refusal: "other" },
      { operation: "repository-clone", outcome: "discarded-failed", refusal: "other" },
      { operation: "status-read", outcome: "retry-failed", refusal: "other" },
      { operation: "repository-clone", outcome: "failed", refusal: "not-a-refusal" },
      { operation: "repository-clone", outcome: "failed", refusal: 7 },
      { operation: "repository-clone", outcome: "failed", refusal: null },
      { operation: "repository-clone", outcome: "failed", refusal: "folder-denied" },
      { operation: "repository-register", outcome: "failed", refusal: "destination-exists" },
      { operation: "repository-register", outcome: "failed", refusal: "repository-url-invalid" },
    ]) {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "ui_repo-0001",
          gitClientOperation: invalid,
        }),
      ).toBe(false);
    }
  });

  // The server's literal registration must list exactly the refusals this contract admits, or a
  // value the browser may send would be refused by the log writer.
  it("registers exactly the contract's addition refusals on client.diagnostic", () => {
    const registration = ACTIVITY_LOG_OPERATION_REGISTRY.find(
      (entry) => entry.op === "client.diagnostic",
    );
    const field = (
      registration?.fields as Readonly<Record<string, { readonly values?: readonly string[] }>>
    ).gitClientOperationRefusal;
    expect(field?.values).toEqual([...CLIENT_GIT_CLIENT_ADDITION_REFUSALS]);
  });

  // PR #3625 review (KeikoSelect.tsx finding): an open menu consumes Escape wherever focus sits, and
  // this closed pair is the only evidence of which surface actually closed — never a label or an
  // option's text.
  it("accepts an Escape dismissal from menu chrome without an invented option target", () => {
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        selectDismissal: { reason: "escape", focus: "menu" },
      }),
    ).toBe(true);
  });
  it("accepts only a closed select dismissal: a known reason paired with a known focus location", () => {
    for (const reason of CLIENT_SELECT_DISMISSAL_REASONS) {
      for (const focus of CLIENT_SELECT_DISMISSAL_FOCUS_LOCATIONS) {
        expect(
          isClientDiagnosticIngestRequest({
            ...validRequest(),
            selectDismissal: { reason, focus },
          }),
        ).toBe(true);
      }
    }
    for (const invalid of [
      { reason: "outside-click", focus: "trigger" },
      { reason: "escape", focus: "unknown" },
      { reason: "escape" },
      { focus: "trigger" },
      { reason: "escape", focus: "trigger", label: "Model only" },
    ]) {
      expect(isClientDiagnosticIngestRequest({ ...validRequest(), selectDismissal: invalid })).toBe(
        false,
      );
    }
  });

  // PR #3678 review: the Knowledge Pod catalog's availability picture is six bounded counts, never
  // a name, path or id, and never a field beyond them.
  it("accepts only closed Jira result presentation counts and the parent digest", () => {
    const presentation = {
      messageDigest: "a".repeat(64),
      exchangeCount: 1,
      itemCount: 7,
      shownCount: 5,
      returnedCount: 8,
      unreadableCount: 1,
      problemCount: 2,
      ruleCount: 1,
      failure: "fields",
      restored: true,
    };
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), jiraResultPresentation: presentation }),
    ).toBe(true);
    const { ruleCount: _omitted, ...missing } = presentation;
    for (const invalid of [
      missing,
      { ...presentation, issueKey: "PRIVATE-1" },
      { ...presentation, itemCount: -1 },
      { ...presentation, shownCount: 8 },
      { ...presentation, itemCount: 1.5 },
      { ...presentation, itemCount: 1_000_000_001 },
      { ...presentation, failure: "Private error" },
      { ...presentation, restored: "true" },
      { ...presentation, messageDigest: "private-message-id" },
    ]) {
      expect(
        isClientDiagnosticIngestRequest({ ...validRequest(), jiraResultPresentation: invalid }),
      ).toBe(false);
    }
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        jiraResultPresentation: presentation,
        errorKind: "unknown",
      }),
    ).toBe(false);
  });

  it("accepts only the six bounded knowledge catalog counts", () => {
    const counts = {
      podCount: 2,
      readyPodCount: 0,
      setCount: 1,
      boundCount: 1,
      missingCount: 1,
      notReadyCount: 0,
    };
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), knowledgeCatalog: counts })).toBe(
      true,
    );
    const { notReadyCount: _omitted, ...missingField } = counts;
    for (const invalid of [
      missingField,
      { ...counts, podName: "Customer contracts" },
      { ...counts, podCount: -1 },
      { ...counts, podCount: 1.5 },
      { ...counts, podCount: CLIENT_KNOWLEDGE_CATALOG_COUNT_MAX + 1 },
      "pods=2",
    ]) {
      expect(
        isClientDiagnosticIngestRequest({ ...validRequest(), knowledgeCatalog: invalid }),
      ).toBe(false);
    }
  });
});

// #4371: a catalog refresh the picker did not wait for is a closed outcome and a closed duration
// bucket, under a correlation id; nothing else rides along.
describe("knowledgeCatalogRefresh report", () => {
  const withCorrelation = { ...validRequest(), correlationId: "ui_catalog-refresh-0001" };
  it("accepts exactly the closed outcome and duration bucket", () => {
    for (const outcome of ["ok", "failed", "superseded"]) {
      expect(
        isClientDiagnosticIngestRequest({
          ...withCorrelation,
          knowledgeCatalogRefresh: { outcome, duration: "1s-5s" },
        }),
      ).toBe(true);
    }
    for (const invalid of [
      { outcome: "slow", duration: "1s-5s" },
      { outcome: "ok", duration: "3s" },
      { outcome: "ok" },
      { outcome: "ok", duration: "1s-5s", podName: "Customer contracts" },
      "ok",
    ]) {
      expect(
        isClientDiagnosticIngestRequest({ ...withCorrelation, knowledgeCatalogRefresh: invalid }),
      ).toBe(false);
    }
  });

  it("requires a correlation id", () => {
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        knowledgeCatalogRefresh: { outcome: "ok", duration: "1s-5s" },
      }),
    ).toBe(false);
  });
});

// #3876 review: a restored coding run reports where its messages went as counts — never a message,
// a path or a run name — and the counts must describe one restoration.
describe("client coding run restore evidence", () => {
  const restore = {
    timelineCount: 4,
    transcriptCount: 2,
    cutCount: 1,
    turnCount: 2,
    feedBytes: 50_000,
    transcriptChars: 24_000,
    historyTruncated: false,
  };
  const accepted = (value: unknown): boolean =>
    isClientDiagnosticIngestRequest({
      ...validRequest(),
      correlationId: "run-12345678",
      codingRunRestore: value,
    });

  it("accepts the counts of a restoration, with or without a run's id to join it to", () => {
    expect(accepted(restore)).toBe(true);
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), codingRunRestore: restore })).toBe(
      true,
    );
    // A restoration whose whole conversation fits the timeline has nothing in the transcript.
    expect(accepted({ ...restore, transcriptCount: 0, transcriptChars: 0, cutCount: 0 })).toBe(
      true,
    );
    // A conversation too large for the feed even cut leaves the timeline without a turn.
    expect(
      accepted({ ...restore, timelineCount: 0, turnCount: 0, cutCount: 0, historyTruncated: true }),
    ).toBe(true);
  });

  it("accepts the largest counts the report bounds and refuses one more", () => {
    expect(
      accepted({
        ...restore,
        timelineCount: CLIENT_CODING_RUN_RESTORE_COUNT_MAX,
        turnCount: CLIENT_CODING_RUN_RESTORE_COUNT_MAX,
        cutCount: CLIENT_CODING_RUN_RESTORE_COUNT_MAX,
        transcriptCount: CLIENT_CODING_RUN_RESTORE_COUNT_MAX,
        feedBytes: CLIENT_CODING_RUN_RESTORE_SIZE_MAX,
        transcriptChars: CLIENT_CODING_RUN_RESTORE_SIZE_MAX,
      }),
    ).toBe(true);
    expect(accepted({ ...restore, timelineCount: CLIENT_CODING_RUN_RESTORE_COUNT_MAX + 1 })).toBe(
      false,
    );
    expect(accepted({ ...restore, feedBytes: CLIENT_CODING_RUN_RESTORE_SIZE_MAX + 1 })).toBe(false);
    expect(accepted({ ...restore, transcriptChars: CLIENT_CODING_RUN_RESTORE_SIZE_MAX + 1 })).toBe(
      false,
    );
  });

  it("refuses a missing, extra, mistyped or out-of-range field", () => {
    const { turnCount: _omitted, ...missingField } = restore;
    for (const invalid of [
      missingField,
      { ...restore, runName: "Repair the parser" },
      { ...restore, timelineCount: -1 },
      { ...restore, transcriptCount: 1.5 },
      { ...restore, feedBytes: "50000" },
      { ...restore, historyTruncated: "no" },
      { ...restore, historyTruncated: undefined },
      "timeline=4",
      null,
      [],
    ]) {
      expect(accepted(invalid), JSON.stringify(invalid)).toBe(false);
    }
  });

  it("refuses counts that cannot describe one restoration", () => {
    for (const invalid of [
      // More cut messages than the timeline carries.
      { ...restore, cutCount: 5 },
      // More turns than messages, or turns without messages, or messages without a turn.
      { ...restore, turnCount: 5 },
      { ...restore, timelineCount: 0, turnCount: 1, cutCount: 0 },
      { ...restore, turnCount: 0 },
      // Messages in the transcript without bytes, bytes without messages, or fewer bytes than messages.
      { ...restore, transcriptChars: 0 },
      { ...restore, transcriptCount: 0 },
      { ...restore, transcriptCount: 5, transcriptChars: 4 },
      // A feed always has a size.
      { ...restore, feedBytes: 0 },
    ]) {
      expect(accepted(invalid), JSON.stringify(invalid)).toBe(false);
    }
  });

  it("is a closed report of its own: no other closed report or failure field rides along", () => {
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        codingRunRestore: restore,
        knowledgeCatalog: {
          podCount: 1,
          readyPodCount: 1,
          setCount: 0,
          boundCount: 0,
          missingCount: 0,
          notReadyCount: 0,
        },
      }),
    ).toBe(false);
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        codingRunRestore: restore,
        kind: "boundary",
      }),
    ).toBe(false);
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        codingRunRestore: restore,
        errorKind: "internal",
      }),
    ).toBe(false);
  });
});

// PR #3678 review: a chat answer copy reports a closed outcome, the grounded flag and two bounded
// counts, never the copied text and never another field.
describe("client answer copy evidence", () => {
  it("accepts only the closed copy outcome, the grounded flag and two bounded counts", () => {
    const copy = { outcome: "copied", grounded: true, strippedGroupCount: 3, keptGroupCount: 1 };
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), answerCopy: copy })).toBe(true);
    for (const invalid of [
      { ...copy, outcome: "pasted" },
      { ...copy, grounded: "yes" },
      { ...copy, strippedGroupCount: -1 },
      { ...copy, keptGroupCount: 1.5 },
      { ...copy, text: "The API uses TLS." },
      { outcome: "copied", grounded: true, strippedGroupCount: 3 },
      "copied",
    ]) {
      expect(isClientDiagnosticIngestRequest({ ...validRequest(), answerCopy: invalid })).toBe(
        false,
      );
    }
  });
});

// KEIKO-3557: routine desktop-window stage evidence (`useWindowStageEvidence`) rides this closed,
// free-text-free shape instead of the failure-shaped message report above.
describe("isClientStageIngestRequest", () => {
  function startedRequest(): Record<string, unknown> {
    return { kind: "stage", stage: "chat bind", phase: "started", ordinal: 1 };
  }

  function settledRequest(): Record<string, unknown> {
    return { kind: "stage", stage: "chat bind", phase: "settled", ordinal: 1, durationMs: 5 };
  }

  it("accepts a well-formed started report for every closed stage id", () => {
    for (const stage of CLIENT_STAGE_IDS) {
      expect(
        isClientStageIngestRequest({
          ...startedRequest(),
          stage,
          ...(stage === "chat history deletion"
            ? { deletion: { requestedCount: 1, deletedCount: 0, failedCount: 0 } }
            : {}),
          ...(stage === "browser approval" ? { browserApproval: { operation: "key-load" } } : {}),
          ...(stage === "window help" ? { windowHelp: { action: "close", topic: "chat" } } : {}),
        }),
      ).toBe(true);
    }
  });

  it.each(CLIENT_WINDOW_HELP_TOPICS)("accepts the closed window help topic %s (#4650)", (topic) => {
    for (const windowHelp of [
      ...CLIENT_WINDOW_HELP_TRIGGERS.map((trigger) => ({ action: "open", topic, trigger })),
      { action: "close", topic },
    ]) {
      for (const base of [startedRequest(), settledRequest()]) {
        expect(isClientStageIngestRequest({ ...base, stage: "window help", windowHelp })).toBe(
          true,
        );
      }
    }
  });

  it.each([
    undefined,
    "chat",
    { action: "open", topic: "chat" },
    { action: "open", topic: "chat", trigger: "hover" },
    { action: "close", topic: "chat", trigger: "click" },
    { action: "open", topic: "terminal", trigger: "f1" },
    { action: "open", topic: "../chat", trigger: "f1" },
    { action: "read", topic: "chat", trigger: "f1" },
    { action: "close", topic: "chat", title: "Private window title" },
  ])("refuses window help evidence outside the closed shape (%j)", (windowHelp) => {
    expect(
      isClientStageIngestRequest({ ...startedRequest(), stage: "window help", windowHelp }),
    ).toBe(false);
  });

  it.each(CLIENT_WINDOW_HELP_READ_MODES)(
    "accepts a %s read session with its size, and its progress once it settles (#4653)",
    (mode) => {
      const read = (base: Record<string, unknown>, reading: unknown): boolean =>
        isClientStageIngestRequest({
          ...base,
          stage: "window help",
          windowHelp: { action: "read", topic: "chat", reading },
        });
      expect(read(startedRequest(), { mode, stepCount: 5 })).toBe(true);
      for (const stepsReached of [0, 3, 5])
        expect(read(settledRequest(), { mode, stepCount: 5, stepsReached })).toBe(true);

      // Progress belongs to the settled phase alone, and never exceeds the guide.
      expect(read(startedRequest(), { mode, stepCount: 5, stepsReached: 0 })).toBe(false);
      expect(read(settledRequest(), { mode, stepCount: 5 })).toBe(false);
      expect(read(settledRequest(), { mode, stepCount: 5, stepsReached: 6 })).toBe(false);
      expect(read(settledRequest(), { mode, stepCount: 5, stepsReached: -1 })).toBe(false);
    },
  );

  it.each([
    { action: "read", topic: "chat" },
    { action: "read", topic: "chat", reading: "text" },
    { action: "read", topic: "chat", reading: { mode: "braille", stepCount: 5 } },
    { action: "read", topic: "chat", reading: { mode: "text", stepCount: 0 } },
    { action: "read", topic: "chat", reading: { mode: "text", stepCount: 2.5 } },
    {
      action: "read",
      topic: "chat",
      reading: { mode: "text", stepCount: CLIENT_WINDOW_HELP_STEPS_MAX + 1 },
    },
    {
      action: "read",
      topic: "chat",
      reading: { mode: "text", stepCount: 5, question: "Private question" },
    },
    { action: "read", topic: "chat", trigger: "click", reading: { mode: "text", stepCount: 5 } },
    { action: "open", topic: "chat", trigger: "click", reading: { mode: "text", stepCount: 5 } },
    { action: "close", topic: "chat", reading: { mode: "text", stepCount: 5 } },
  ])("refuses read evidence outside the closed shape (%j)", (windowHelp) => {
    expect(
      isClientStageIngestRequest({ ...startedRequest(), stage: "window help", windowHelp }),
    ).toBe(false);
  });

  it.each(CLIENT_WINDOW_HELP_POINT_MODES)(
    "accepts pointing at a step in %s mode, and its outcome once it settles (#4710)",
    (mode) => {
      const point = (base: Record<string, unknown>, pointing: unknown): boolean =>
        isClientStageIngestRequest({
          ...base,
          stage: "window help",
          windowHelp: { action: "point", topic: "chat", pointing },
        });
      expect(point(startedRequest(), { mode, step: 1 })).toBe(true);
      for (const outcome of CLIENT_WINDOW_HELP_POINT_OUTCOMES)
        expect(point(settledRequest(), { mode, step: 6, outcome })).toBe(true);

      // The outcome belongs to the settled phase alone.
      expect(point(startedRequest(), { mode, step: 1, outcome: "shown" })).toBe(false);
      expect(point(settledRequest(), { mode, step: 1 })).toBe(false);
      expect(point(settledRequest(), { mode, step: 1, outcome: "clicked" })).toBe(false);
    },
  );

  it.each([
    { action: "point", topic: "chat" },
    { action: "point", topic: "chat", pointing: "selected" },
    { action: "point", topic: "chat", pointing: { mode: "hover", step: 1 } },
    { action: "point", topic: "chat", pointing: { mode: "selected", step: 0 } },
    { action: "point", topic: "chat", pointing: { mode: "selected", step: 1.5 } },
    {
      action: "point",
      topic: "chat",
      pointing: { mode: "selected", step: CLIENT_WINDOW_HELP_STEPS_MAX + 1 },
    },
    {
      action: "point",
      topic: "chat",
      pointing: { mode: "selected", step: 1, control: "Private control name" },
    },
    { action: "point", topic: "chat", trigger: "click", pointing: { mode: "selected", step: 1 } },
    {
      action: "point",
      topic: "chat",
      pointing: { mode: "selected", step: 1 },
      reading: { mode: "text", stepCount: 5 },
    },
    { action: "open", topic: "chat", trigger: "click", pointing: { mode: "selected", step: 1 } },
    { action: "read", topic: "chat", reading: { mode: "text", stepCount: 5 }, pointing: {} },
    { action: "close", topic: "chat", pointing: { mode: "selected", step: 1 } },
  ])("refuses pointing evidence outside the closed shape (%j)", (windowHelp) => {
    expect(
      isClientStageIngestRequest({ ...startedRequest(), stage: "window help", windowHelp }),
    ).toBe(false);
  });

  it.each(CLIENT_WINDOW_HELP_VOICE_STATES)(
    "accepts the voice state %s once the probe settles (#4655)",
    (state) => {
      const voice = (base: Record<string, unknown>, evidence: unknown): boolean =>
        isClientStageIngestRequest({
          ...base,
          stage: "window help",
          windowHelp: { action: "voice", topic: "chat", voice: evidence },
        });
      expect(voice(startedRequest(), {})).toBe(true);
      expect(voice(settledRequest(), { state })).toBe(true);
      // The state belongs to the settled phase alone.
      expect(voice(startedRequest(), { state })).toBe(false);
      expect(voice(settledRequest(), {})).toBe(false);
      expect(voice(settledRequest(), { state: "gpt-4o-mini-tts" })).toBe(false);
      expect(voice(settledRequest(), { state, model: "Private deployment" })).toBe(false);
    },
  );

  it.each(CLIENT_WINDOW_HELP_PAUSES)(
    "accepts a spoken turn with the %s pause, and its ending once it settles (#4655)",
    (pause) => {
      const turn = (base: Record<string, unknown>, evidence: unknown): boolean =>
        isClientStageIngestRequest({
          ...base,
          stage: "window help",
          windowHelp: { action: "turn", topic: "chat", turn: evidence },
        });
      expect(turn(startedRequest(), { pause })).toBe(true);
      const ending = { pause, bargeIn: "none", outcome: "answered" };
      for (const bargeIn of CLIENT_WINDOW_HELP_BARGE_INS)
        expect(turn(settledRequest(), { ...ending, bargeIn })).toBe(true);
      for (const outcome of CLIENT_WINDOW_HELP_TURN_OUTCOMES)
        expect(turn(settledRequest(), { ...ending, outcome })).toBe(true);
      const durations = { listenMs: 0, transcribeMs: 310, answerMs: 900, speakMs: 4_200 };
      expect(turn(settledRequest(), { ...ending, ...durations })).toBe(true);

      // How a turn ended belongs to the settled phase alone.
      expect(turn(startedRequest(), ending)).toBe(false);
      expect(turn(startedRequest(), { pause, listenMs: 5 })).toBe(false);
      expect(turn(settledRequest(), { pause })).toBe(false);
      expect(turn(settledRequest(), { ...ending, pause: "2 s" })).toBe(false);
      expect(turn(settledRequest(), { ...ending, bargeIn: "loud" })).toBe(false);
      expect(turn(settledRequest(), { ...ending, outcome: "fine" })).toBe(false);
      expect(turn(settledRequest(), { ...ending, transcript: "Private words" })).toBe(false);
      for (const listenMs of [-1, 1.5, "5", CLIENT_STAGE_DURATION_MS_MAX + 1])
        expect(turn(settledRequest(), { ...ending, listenMs })).toBe(false);
    },
  );

  it.each([
    { action: "voice", topic: "chat" },
    { action: "voice", topic: "chat", voice: "both" },
    { action: "voice", topic: "chat", voice: {}, trigger: "click" },
    { action: "turn", topic: "chat" },
    { action: "turn", topic: "chat", turn: "normal" },
    { action: "turn", topic: "chat", turn: { pause: "normal" }, voice: {} },
    { action: "close", topic: "chat", voice: {} },
    { action: "read", topic: "chat", reading: { mode: "text", stepCount: 5 }, turn: {} },
  ])("refuses voice evidence outside the closed shape (%j)", (windowHelp) => {
    expect(
      isClientStageIngestRequest({ ...startedRequest(), stage: "window help", windowHelp }),
    ).toBe(false);
  });

  it("refuses window help evidence on any other stage", () => {
    const windowHelp = { action: "close", topic: "chat" };
    expect(isClientStageIngestRequest({ ...startedRequest(), windowHelp })).toBe(false);
  });

  it("admits the human-input stage without accepting private entry or request metadata", () => {
    const report = { ...startedRequest(), stage: "jira human input" };
    expect(isClientStageIngestRequest(report)).toBe(true);
    for (const extra of [
      { password: "synthetic-private-entry" },
      { values: { license: "synthetic-license" } },
      { requestId: `jhi_${"a".repeat(64)}` },
      { username: "Private User" },
      { host: "private.example.invalid" },
      { error: "reflected private response body" },
    ])
      expect(isClientStageIngestRequest({ ...report, ...extra })).toBe(false);
  });

  it("accepts body-free deletion counts and rejects content, missing counts and impossible settlements", () => {
    const request = { ...settledRequest(), stage: "chat history deletion" };
    const deletion = { requestedCount: 3, deletedCount: 2, failedCount: 1 };
    expect(isClientStageIngestRequest({ ...request, deletion })).toBe(true);
    for (const invalid of [
      undefined,
      { ...deletion, requestedCount: 0 },
      { ...deletion, failedCount: -1 },
      { ...deletion, deletedCount: 0 },
      { ...deletion, requestedCount: 1.5 },
      { ...deletion, requestedCount: 1_000_001 },
      { ...deletion, title: "Private conversation" },
    ])
      expect(isClientStageIngestRequest({ ...request, deletion: invalid })).toBe(false);
    expect(
      isClientStageIngestRequest({ ...startedRequest(), stage: "chat history deletion", deletion }),
    ).toBe(false);
    expect(isClientStageIngestRequest({ ...settledRequest(), deletion })).toBe(false);
    for (const action of ["move", "purge"]) {
      expect(isClientStageIngestRequest({ ...request, deletion: { ...deletion, action } })).toBe(
        true,
      );
    }
    for (const action of ["delete", "", 1, null]) {
      expect(isClientStageIngestRequest({ ...request, deletion: { ...deletion, action } })).toBe(
        false,
      );
    }
  });

  it("accepts a well-formed settled report, including a genuinely instant 0ms settle", () => {
    expect(isClientStageIngestRequest(settledRequest())).toBe(true);
    expect(isClientStageIngestRequest({ ...settledRequest(), durationMs: 0 })).toBe(true);
  });

  it("rejects a non-object value and a value whose kind is not the stage literal", () => {
    expect(isClientStageIngestRequest(null)).toBe(false);
    expect(isClientStageIngestRequest(undefined)).toBe(false);
    expect(isClientStageIngestRequest("a string")).toBe(false);
    expect(isClientStageIngestRequest(["array"])).toBe(false);
    expect(isClientStageIngestRequest({ ...startedRequest(), kind: "boundary" })).toBe(false);
    expect(isClientStageIngestRequest({ ...startedRequest(), kind: undefined })).toBe(false);
  });

  it("rejects a stage outside the closed vocabulary", () => {
    expect(isClientStageIngestRequest({ ...startedRequest(), stage: "unknown stage" })).toBe(false);
    expect(isClientStageIngestRequest({ ...startedRequest(), stage: "" })).toBe(false);
    expect(isClientStageIngestRequest({ ...startedRequest(), stage: 1 })).toBe(false);
  });

  it("rejects a phase outside the closed started|settled vocabulary", () => {
    expect(isClientStageIngestRequest({ ...startedRequest(), phase: "pending" })).toBe(false);
    expect(isClientStageIngestRequest({ ...startedRequest(), phase: "STARTED" })).toBe(false);
  });

  it("rejects an out-of-range or non-integer ordinal", () => {
    expect(isClientStageIngestRequest({ ...startedRequest(), ordinal: 0 })).toBe(false);
    expect(isClientStageIngestRequest({ ...startedRequest(), ordinal: -1 })).toBe(false);
    expect(isClientStageIngestRequest({ ...startedRequest(), ordinal: 1.5 })).toBe(false);
    expect(
      isClientStageIngestRequest({ ...startedRequest(), ordinal: CLIENT_STAGE_ORDINAL_MAX + 1 }),
    ).toBe(false);
    expect(isClientStageIngestRequest({ ...startedRequest(), ordinal: "1" })).toBe(false);
    expect(
      isClientStageIngestRequest({ ...startedRequest(), ordinal: CLIENT_STAGE_ORDINAL_MAX }),
    ).toBe(true);
  });

  it("rejects an out-of-range or non-integer durationMs on a settled report", () => {
    expect(isClientStageIngestRequest({ ...settledRequest(), durationMs: -1 })).toBe(false);
    expect(isClientStageIngestRequest({ ...settledRequest(), durationMs: 1.5 })).toBe(false);
    expect(
      isClientStageIngestRequest({
        ...settledRequest(),
        durationMs: CLIENT_STAGE_DURATION_MS_MAX + 1,
      }),
    ).toBe(false);
    expect(
      isClientStageIngestRequest({ ...settledRequest(), durationMs: CLIENT_STAGE_DURATION_MS_MAX }),
    ).toBe(true);
  });

  it("rejects a settled report with a missing durationMs, and a started report carrying one", () => {
    const { durationMs: _durationMs, ...settledWithoutDuration } = settledRequest();
    expect(isClientStageIngestRequest(settledWithoutDuration)).toBe(false);
    expect(isClientStageIngestRequest({ ...startedRequest(), durationMs: 5 })).toBe(false);
  });

  it("refuses the whole report for an unknown extra field", () => {
    expect(isClientStageIngestRequest({ ...startedRequest(), extra: "value" })).toBe(false);
    expect(isClientStageIngestRequest({ ...settledRequest(), message: "not allowed" })).toBe(false);
  });
});

// #3532: the browser reports its own delivery loss as bounded counts, never content. The block is
// closed on both axes, so the server never decides which part of a malformed block to believe.
describe("client diagnostic loss counts", () => {
  it("accepts every closed key at both ends of its range, and an explicit undefined", () => {
    for (const key of CLIENT_DIAGNOSTIC_LOSS_COUNT_KEYS) {
      for (const count of [0, CLIENT_DIAGNOSTIC_LOSS_COUNT_MAX, undefined]) {
        expect(isClientDiagnosticIngestRequest({ ...validRequest(), loss: { [key]: count } })).toBe(
          true,
        );
      }
    }
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), loss: {} })).toBe(true);
  });

  it.each([
    ["an unknown key", { droppedSecrets: 1 }],
    ["a count above the ceiling", { bufferEvicted: CLIENT_DIAGNOSTIC_LOSS_COUNT_MAX + 1 }],
    ["a negative count", { postsFailed: -1 }],
    ["a fractional count", { postsThrottled: 1.5 }],
    ["a numeric string", { errorsSuppressed: "3" }],
    ["a non-object block", 3],
    ["a null block", null],
  ])("refuses the whole report for %s", (_label, loss) => {
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), loss })).toBe(false);
  });

  it("bounds a single count by the same ceiling", () => {
    expect(isClientDiagnosticLossCount(0)).toBe(true);
    expect(isClientDiagnosticLossCount(CLIENT_DIAGNOSTIC_LOSS_COUNT_MAX)).toBe(true);
    expect(isClientDiagnosticLossCount(CLIENT_DIAGNOSTIC_LOSS_COUNT_MAX + 1)).toBe(false);
    expect(isClientDiagnosticLossCount(Number.NaN)).toBe(false);
  });
});

// #3532: the readiness `/api/health` reports and `keiko status` prints.
describe("isCredentialCustodyState", () => {
  it("admits exactly the four closed states", () => {
    expect(CREDENTIAL_CUSTODY_STATES).toEqual(["attested", "protected", "exposed", "unattested"]);
    for (const state of CREDENTIAL_CUSTODY_STATES)
      expect(isCredentialCustodyState(state)).toBe(true);
  });

  it.each([undefined, null, "", "ATTESTED", "attested ", "refused", "ok", true, 0, ["attested"]])(
    "refuses %j",
    (value) => {
      expect(isCredentialCustodyState(value)).toBe(false);
    },
  );
});

describe("isActivityLogReadinessSnapshot", () => {
  const ready = { readiness: "ready", reasons: [], writer: "production-file", lostEvents: 0 };
  it("preserves truthful retained stock above a newly governing admission capacity", () => {
    expect(
      isActivityLogReadinessSnapshot({
        ...ready,
        retainedDiagnosticCount: 16,
        diagnosticCapacity: 15,
      }),
    ).toBe(true);
  });
  it("accepts coherent retained diagnostic capacity and rejects incomplete or invalid counts", () => {
    expect(
      isActivityLogReadinessSnapshot({
        ...ready,
        retainedDiagnosticCount: 32,
        diagnosticCapacity: 32,
      }),
    ).toBe(true);
    for (const fields of [
      { retainedDiagnosticCount: 32 },
      { diagnosticCapacity: 32 },
      { retainedDiagnosticCount: -1, diagnosticCapacity: 32 },
      { retainedDiagnosticCount: 1.5, diagnosticCapacity: 32 },
      { retainedDiagnosticCount: 0, diagnosticCapacity: 0 },
    ])
      expect(isActivityLogReadinessSnapshot({ ...ready, ...fields })).toBe(false);
  });

  it.each([2048, 64527, Number.MAX_SAFE_INTEGER])(
    "accepts safe byte-derived diagnostic capacity %s without a fixed count ceiling",
    (diagnosticCapacity) => {
      for (const retainedDiagnosticCount of [0, 20, diagnosticCapacity]) {
        expect(
          isActivityLogReadinessSnapshot({
            ...ready,
            diagnosticCapacity,
            retainedDiagnosticCount,
          }),
        ).toBe(true);
      }
    },
  );

  it.each([
    0,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "2048",
    null,
  ])("rejects unsafe or malformed diagnostic capacity %s", (diagnosticCapacity) => {
    expect(
      isActivityLogReadinessSnapshot({ ...ready, diagnosticCapacity, retainedDiagnosticCount: 0 }),
    ).toBe(false);
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY, "20", null])(
    "rejects unsafe or malformed retained diagnostic count %s",
    (retainedDiagnosticCount) => {
      expect(
        isActivityLogReadinessSnapshot({
          ...ready,
          diagnosticCapacity: Number.MAX_SAFE_INTEGER,
          retainedDiagnosticCount,
        }),
      ).toBe(false);
    },
  );

  it("accepts every closed state, reason and writer in a coherent combination", () => {
    for (const writer of ACTIVITY_LOG_WRITER_KINDS) {
      expect(isActivityLogReadinessSnapshot({ ...ready, writer })).toBe(true);
    }
    for (const readiness of ACTIVITY_LOG_READINESS_STATES.filter((state) => state !== "ready")) {
      for (const reason of ACTIVITY_LOG_READINESS_REASONS) {
        expect(isActivityLogReadinessSnapshot({ ...ready, readiness, reasons: [reason] })).toBe(
          true,
        );
      }
    }
    expect(
      isActivityLogReadinessSnapshot({
        ...ready,
        readiness: "unavailable",
        reasons: [...ACTIVITY_LOG_READINESS_REASONS],
        lostEvents: Number.MAX_SAFE_INTEGER,
      }),
    ).toBe(true);
  });

  it.each([
    ["a non-object", "ready"],
    ["an unknown state", { ...ready, readiness: "fine" }],
    ["an unknown reason", { ...ready, readiness: "degraded", reasons: ["disk-on-fire"] }],
    [
      "a repeated reason",
      { ...ready, readiness: "degraded", reasons: ["level-silent", "level-silent"] },
    ],
    ["a failed state without a reason", { ...ready, readiness: "unavailable" }],
    ["a ready state that names a reason", { ...ready, reasons: ["level-silent"] }],
    ["an unknown writer", { ...ready, writer: "stdout" }],
    ["a negative lost-event count", { ...ready, lostEvents: -1 }],
    ["a fractional lost-event count", { ...ready, lostEvents: 0.5 }],
  ])("refuses %s", (_label, value) => {
    expect(isActivityLogReadinessSnapshot(value)).toBe(false);
  });
});

describe("isClientDiagnosticKind", () => {
  it("accepts every declared kind", () => {
    for (const kind of CLIENT_DIAGNOSTIC_KINDS) {
      expect(isClientDiagnosticKind(kind)).toBe(true);
    }
  });

  it("rejects a value outside the closed vocabulary", () => {
    expect(isClientDiagnosticKind("crash")).toBe(false);
    expect(isClientDiagnosticKind(1)).toBe(false);
  });
});

// Review on PR #3452: the closed error-class vocabulary a client note may carry.
describe("clientErrorClass", () => {
  it("keeps a known error class and the type of a thrown non-Error", () => {
    const api = new Error("x");
    api.name = "ApiError";
    expect(clientErrorClass(new TypeError("/Users/alice/.env could not be read"))).toBe(
      "TypeError",
    );
    expect(clientErrorClass(api)).toBe("ApiError");
    expect(clientErrorClass("token=sk-secret")).toBe("string");
    expect(clientErrorClass(null)).toBe("object");
    expect(clientErrorClass(undefined)).toBe("undefined");
  });

  it("reports any other error name as Error, so a name never carries content", () => {
    const hostile = new Error("x");
    hostile.name = "AliceSmithPassword";
    const blank = new Error("x");
    blank.name = "  ";
    expect(clientErrorClass(hostile)).toBe("Error");
    expect(clientErrorClass(blank)).toBe("Error");
  });

  // The activity log captures a class as `\w{1,64}` before it looks the name up.
  it("holds only bounded word-shaped names", () => {
    for (const name of CLIENT_ERROR_CLASSES) expect(name).toMatch(/^\w{1,64}$/u);
  });
});

// #3557 review: a restored window's binding outcome rides a closed report of its own, so a
// reference lost at persistence and a target that is really gone stay distinguishable.
describe("isClientBindingIngestRequest", () => {
  function bindingRequest(): Record<string, unknown> {
    return {
      kind: "binding",
      surface: "chat-window",
      outcome: "target-missing",
      referenceShape: "redacted",
      heuristicFlagged: false,
      windowRef: "chat-mfr3k2x1-2",
    };
  }

  // A redaction marker never resolved to a live chat, only a redaction marker offers chats, and a
  // person decides only about a chat the window found again after redaction.
  function possibleBinding(outcome: string, referenceShape: string): boolean {
    if (outcome === "resolved") return referenceShape !== "redacted";
    if (outcome === "candidates-offered") return referenceShape === "redacted";
    if (outcome === "target-missing" || outcome === "project-open-exhausted") return true;
    return referenceShape === "fingerprint" || referenceShape === "user-selected";
  }

  // The fields an outcome always carries.
  function outcomeFields(outcome: string): Record<string, unknown> {
    if (outcome === "candidates-offered") return { candidateCount: 1, disambiguatedCount: 0 };
    if (outcome.startsWith("choice-")) return { targetFingerprint: "c".repeat(64) };
    if (outcome === "project-open-exhausted") return { projectOpenAttemptCount: 3 };
    return {};
  }

  // #4126 review: an exhausted project open always names the attempts it gave up after, within the
  // report's bound.
  it("refuses an exhausted project open without a bounded attempt count", () => {
    for (const projectOpenAttemptCount of [
      undefined,
      null,
      0,
      -1,
      1.5,
      "3",
      CLIENT_BINDING_PROJECT_OPEN_ATTEMPTS_MAX + 1,
    ]) {
      expect(
        isClientBindingIngestRequest({
          ...bindingRequest(),
          outcome: "project-open-exhausted",
          ...(projectOpenAttemptCount === undefined ? {} : { projectOpenAttemptCount }),
        }),
      ).toBe(false);
    }
    expect(
      isClientBindingIngestRequest({
        ...bindingRequest(),
        outcome: "project-open-exhausted",
        projectOpenAttemptCount: CLIENT_BINDING_PROJECT_OPEN_ATTEMPTS_MAX,
      }),
    ).toBe(true);
  });

  it("accepts every possible outcome and reference shape, with and without correlation ids", () => {
    for (const outcome of CLIENT_BINDING_OUTCOMES) {
      for (const referenceShape of CLIENT_BINDING_REFERENCE_SHAPES) {
        if (!possibleBinding(outcome, referenceShape)) continue;
        expect(
          isClientBindingIngestRequest({
            ...bindingRequest(),
            outcome,
            referenceShape,
            ...outcomeFields(outcome),
          }),
        ).toBe(true);
      }
    }
    expect(
      isClientBindingIngestRequest({
        ...bindingRequest(),
        correlationId: "ui_list-load-0001",
        relatedCorrelationIds: ["ui_list-load-0002", "ui_list-load-0003"],
      }),
    ).toBe(true);
  });

  // #3557 review: a redaction marker can never have resolved to a live chat.
  it("refuses a resolved outcome for a redacted reference", () => {
    expect(
      isClientBindingIngestRequest({
        ...bindingRequest(),
        outcome: "resolved",
        referenceShape: "redacted",
      }),
    ).toBe(false);
  });

  // #3557 review: a chat restored through its id's fingerprint resolved, and its id was flagged.
  it("accepts a resolved, flagged binding restored through a fingerprint", () => {
    expect(
      isClientBindingIngestRequest({
        ...bindingRequest(),
        outcome: "resolved",
        referenceShape: "fingerprint",
        heuristicFlagged: true,
      }),
    ).toBe(true);
  });

  // #3557 review: a window whose redacted id carries no fingerprint binds only to the chat the
  // person chose; that chat's id was flagged.
  it("accepts a resolved, flagged binding the person chose", () => {
    expect(
      isClientBindingIngestRequest({
        ...bindingRequest(),
        outcome: "resolved",
        referenceShape: "user-selected",
        heuristicFlagged: true,
      }),
    ).toBe(true);
  });

  // #3557 review: a window whose redacted id carries no fingerprint says how many chats it offered,
  // zero included. Nothing else carries a count, and only a redaction marker offers.
  it("accepts an offer only with its candidate count, zero included, from a redaction marker", () => {
    const offer = { ...bindingRequest(), outcome: "candidates-offered", disambiguatedCount: 0 };
    for (const candidateCount of [0, 2, CLIENT_BINDING_CANDIDATES_MAX]) {
      expect(isClientBindingIngestRequest({ ...offer, candidateCount })).toBe(true);
    }
    for (const candidateCount of [undefined, -1, 1.5, "2", CLIENT_BINDING_CANDIDATES_MAX + 1]) {
      expect(isClientBindingIngestRequest({ ...offer, candidateCount })).toBe(false);
    }
    for (const referenceShape of CLIENT_BINDING_REFERENCE_SHAPES) {
      if (referenceShape === "redacted") continue;
      expect(isClientBindingIngestRequest({ ...offer, referenceShape, candidateCount: 1 })).toBe(
        false,
      );
    }
    for (const outcome of ["resolved", "target-missing"]) {
      for (const counts of [{ candidateCount: 1 }, { disambiguatedCount: 0 }]) {
        expect(
          isClientBindingIngestRequest({
            ...bindingRequest(),
            outcome,
            referenceShape: "uuid",
            ...counts,
          }),
        ).toBe(false);
      }
    }
  });

  // #3557 review: an offer also says how many of its offers read alike and show a fingerprint
  // reference, zero included, and never more than it offered.
  it("accepts an offer's disambiguation count only up to its candidate count", () => {
    const offer = { ...bindingRequest(), outcome: "candidates-offered", candidateCount: 3 };
    for (const disambiguatedCount of [0, 2, 3]) {
      expect(isClientBindingIngestRequest({ ...offer, disambiguatedCount })).toBe(true);
    }
    for (const disambiguatedCount of [undefined, -1, 1.5, "2", 4]) {
      expect(isClientBindingIngestRequest({ ...offer, disambiguatedCount })).toBe(false);
    }
  });

  // #3557 review: a chat the person chose stays a choice until they keep it or withdraw it; each
  // decision names that chat by its fingerprint, and only a binding found again after redaction
  // can be decided about.
  it("accepts a choice decision only with the chosen chat's fingerprint, for a restored binding", () => {
    const targetFingerprint = "c".repeat(64);
    for (const outcome of ["choice-kept", "choice-withdrawn"]) {
      const decision = { ...bindingRequest(), outcome, heuristicFlagged: true };
      for (const referenceShape of ["fingerprint", "user-selected"]) {
        expect(
          isClientBindingIngestRequest({ ...decision, referenceShape, targetFingerprint }),
        ).toBe(true);
        expect(isClientBindingIngestRequest({ ...decision, referenceShape })).toBe(false);
      }
      for (const referenceShape of ["uuid", "opaque", "redacted"]) {
        expect(
          isClientBindingIngestRequest({
            ...decision,
            referenceShape,
            heuristicFlagged: false,
            targetFingerprint,
          }),
        ).toBe(false);
      }
    }
  });

  // #3557 review: a binding found again after redaction names the chat it bound to, only by the
  // fingerprint the window persists and never by its id, so two choices from one list stay apart.
  it("accepts a target fingerprint only on a binding found again after redaction", () => {
    const targetFingerprint = "c".repeat(64);
    const restored = { ...bindingRequest(), outcome: "resolved", heuristicFlagged: true };
    for (const referenceShape of ["fingerprint", "user-selected"]) {
      for (const outcome of ["resolved", "target-missing"]) {
        expect(
          isClientBindingIngestRequest({ ...restored, outcome, referenceShape, targetFingerprint }),
        ).toBe(true);
      }
    }
    for (const patch of [
      { outcome: "resolved", referenceShape: "uuid" },
      { outcome: "resolved", referenceShape: "opaque", heuristicFlagged: false },
      { outcome: "target-missing", referenceShape: "redacted", heuristicFlagged: false },
      {
        outcome: "candidates-offered",
        referenceShape: "redacted",
        candidateCount: 1,
        disambiguatedCount: 0,
      },
    ]) {
      expect(isClientBindingIngestRequest({ ...restored, ...patch, targetFingerprint })).toBe(
        false,
      );
    }
    for (const malformed of [
      "1404206d-9ab6-4bca-8853-813867352087",
      "c".repeat(63),
      "C".repeat(64),
      7,
    ]) {
      expect(
        isClientBindingIngestRequest({
          ...restored,
          referenceShape: "fingerprint",
          targetFingerprint: malformed,
        }),
      ).toBe(false);
    }
  });

  it("accepts a heuristic flag only for a server-issued UUID", () => {
    expect(
      isClientBindingIngestRequest({
        ...bindingRequest(),
        outcome: "resolved",
        referenceShape: "uuid",
        heuristicFlagged: true,
      }),
    ).toBe(true);
    for (const referenceShape of ["opaque", "redacted"]) {
      expect(
        isClientBindingIngestRequest({
          ...bindingRequest(),
          referenceShape,
          heuristicFlagged: true,
        }),
      ).toBe(false);
    }
  });

  // #3557 review: the window's own id reaches the server whole (it logs only its digest), so two
  // windows can never share one; it is held to the shape persistence restores.
  it("accepts a window reference up to its bound in the safe alphabet", () => {
    for (const windowRef of ["files", "chat-mfr3k2x1-2", "w".repeat(128), "a.b_c-1"]) {
      expect(isClientBindingIngestRequest({ ...bindingRequest(), windowRef })).toBe(true);
    }
  });

  it("bounds the related correlation ids and the deciding load count", () => {
    for (const decidingLoadCount of [1, CLIENT_BINDING_DECIDING_LOADS_MAX]) {
      expect(isClientBindingIngestRequest({ ...bindingRequest(), decidingLoadCount })).toBe(true);
    }
    for (const decidingLoadCount of [0, CLIENT_BINDING_DECIDING_LOADS_MAX + 1, 1.5, "17"]) {
      expect(isClientBindingIngestRequest({ ...bindingRequest(), decidingLoadCount })).toBe(false);
    }
    const related = Array.from(
      { length: CLIENT_BINDING_RELATED_CORRELATIONS_MAX },
      (_value, index) => `ui_list-load-${String(index).padStart(4, "0")}`,
    );
    expect(
      isClientBindingIngestRequest({ ...bindingRequest(), relatedCorrelationIds: related }),
    ).toBe(true);
    expect(
      isClientBindingIngestRequest({
        ...bindingRequest(),
        relatedCorrelationIds: [...related, "ui_list-load-9999"],
      }),
    ).toBe(false);
  });

  it.each([
    ["a non-object", "binding"],
    ["another kind", { kind: "stage" }],
    ["an unknown surface", { surface: "files-window" }],
    ["an unknown outcome", { outcome: "restored" }],
    ["an unknown reference shape", { referenceShape: "chat-123" }],
    ["a non-boolean heuristic flag", { heuristicFlagged: "false" }],
    ["a missing heuristic flag", { heuristicFlagged: undefined }],
    ["a missing window reference", { windowRef: undefined }],
    ["an empty window reference", { windowRef: "" }],
    ["an oversized window reference", { windowRef: "w".repeat(129) }],
    ["a window reference outside the safe alphabet", { windowRef: "chat 1" }],
    ["a window reference joining two window ids", { windowRef: "files-1~chat-1" }],
    ["a non-string window reference", { windowRef: 7 }],
    ["a browser digest instead of the reference", { windowDigest: "a".repeat(64) }],
    ["an oversized correlation id", { correlationId: "c".repeat(129) }],
    ["a related id that is not a string", { relatedCorrelationIds: [7] }],
    ["related ids that are not a list", { relatedCorrelationIds: "ui_list-load-0001" }],
    ["an undeclared field", { chatId: "chat-123" }],
  ])("refuses %s", (_label, patch) => {
    const value = typeof patch === "string" ? patch : { ...bindingRequest(), ...patch };
    expect(isClientBindingIngestRequest(value)).toBe(false);
  });
});

// #3557 review: the browser and the server budget their reports by one rule. Only a missing target
// or an exhausted project open (#4126 review) is a binding failure (an offer and a person's
// decisions are routine), and only a recovery is a routine session repair.
describe("client report budgets", () => {
  it("classifies exactly the missing target and the exhausted project open as binding failures", () => {
    expect(
      CLIENT_BINDING_OUTCOMES.filter((outcome) => CLIENT_BINDING_FAILURE_OUTCOMES.has(outcome)),
    ).toEqual(["target-missing", "project-open-exhausted"]);
  });

  it("classifies exactly the recoveries as routine session repairs", () => {
    expect(
      CLIENT_SESSION_REPAIR_OUTCOMES.filter((outcome) =>
        CLIENT_SESSION_REPAIR_ROUTINE_OUTCOMES.has(outcome),
      ),
    ).toEqual(["replayed", "stream-repaired", "repair-acknowledged"]);
  });

  it("classifies live, discarded and retry failures as git-client failures", () => {
    expect(
      CLIENT_GIT_CLIENT_OPERATION_OUTCOMES.filter((outcome) =>
        CLIENT_GIT_CLIENT_OPERATION_FAILURE_OUTCOMES.has(outcome),
      ),
    ).toEqual(["discarded-failed", "retry-failed", "failed"]);
  });

  // PR #3625 review: a retry superseded by a newer automatic read is discarded evidence, never a
  // failure of the read itself — it must spend the routine budget alongside a recovery, exactly
  // like a discarded-succeeded add-repository result.
  it("classifies retry-superseded as routine, not a git-client failure", () => {
    expect(CLIENT_GIT_CLIENT_OPERATION_FAILURE_OUTCOMES.has("retry-superseded")).toBe(false);
    expect(CLIENT_GIT_CLIENT_OPERATION_OUTCOMES).toContain("retry-superseded");
  });
});

describe("git-client operation settlement vocabulary", () => {
  it.each(["started", "succeeded", "failed"])("restricts %s to repository additions", (outcome) => {
    for (const operation of CLIENT_GIT_CLIENT_OPERATION_KINDS) {
      const report = {
        ...validRequest(),
        correlationId: "repository-attempt-0001",
        gitClientOperation: { operation, outcome },
      };
      expect(isClientDiagnosticIngestRequest(report)).toBe(
        operation === "repository-clone" || operation === "repository-register",
      );
      expect(
        isClientDiagnosticIngestRequest({
          ...report,
          gitClientOperation: { operation, outcome, reason: "git-error" },
        }),
      ).toBe(false);
    }
  });
  it("accepts every operation paired with every outcome from its own family", () => {
    const discardOperations = CLIENT_GIT_CLIENT_OPERATION_KINDS.filter(
      (operation) => operation.startsWith("repository-") || operation === "checkout-selection",
    );
    const retryOperations = CLIENT_GIT_CLIENT_OPERATION_KINDS.filter(
      (operation) => !discardOperations.includes(operation),
    );
    const discardOutcomes = CLIENT_GIT_CLIENT_OPERATION_OUTCOMES.filter((outcome) =>
      outcome.startsWith("discarded-"),
    );
    const retryOutcomes = CLIENT_GIT_CLIENT_OPERATION_OUTCOMES.filter((outcome) =>
      outcome.startsWith("retry-"),
    );
    for (const operation of discardOperations) {
      for (const outcome of discardOutcomes) {
        expect(
          isClientDiagnosticIngestRequest({
            ...validRequest(),
            correlationId: "ui_repo-0001",
            gitClientOperation: { operation, outcome },
          }),
        ).toBe(true);
      }
    }
    for (const operation of retryOperations) {
      for (const outcome of retryOutcomes) {
        expect(
          isClientDiagnosticIngestRequest({
            ...validRequest(),
            gitClientOperation: { operation, outcome },
          }),
        ).toBe(true);
      }
    }
  });
});

// PR #3625 review: a manual retry's attempt line mints its own correlation id up front so a later
// supersession is still joinable to it, mirroring the stage lifecycle's own correlation contract.
describe("isClientGitRetryAttemptIngestRequest", () => {
  function attemptRequest(): Record<string, unknown> {
    return { kind: "git-retry-attempt", operation: "status-read", correlationId: "ui_retry-0001" };
  }

  it("accepts a well-formed retry attempt", () => {
    expect(isClientGitRetryAttemptIngestRequest(attemptRequest())).toBe(true);
  });

  it("accepts every retriable read operation and refuses a discard operation", () => {
    // Keyed by the type, so a new retriable read fails to compile here until it is listed, and then
    // fails this test until the guard's own set accepts it.
    const retriable: Readonly<Record<ClientGitRetryOperation, true>> = {
      "status-read": true,
      "branches-read": true,
      "summary-read": true,
    };
    for (const operation of Object.keys(retriable)) {
      expect(isClientGitRetryAttemptIngestRequest({ ...attemptRequest(), operation })).toBe(true);
    }
    for (const operation of ["repository-clone", "repository-register"]) {
      expect(isClientGitRetryAttemptIngestRequest({ ...attemptRequest(), operation })).toBe(false);
    }
  });

  it.each([
    ["a missing correlation id", { correlationId: undefined }],
    ["an oversized correlation id", { correlationId: "c".repeat(129) }],
    ["a non-string correlation id", { correlationId: 7 }],
    ["an unknown operation", { operation: "write-file" }],
    ["a mismatched kind", { kind: "stage" }],
    ["an undeclared field", { extra: "x" }],
  ])("refuses %s", (_label, patch) => {
    expect(isClientGitRetryAttemptIngestRequest({ ...attemptRequest(), ...patch })).toBe(false);
  });
});

// #3557 review: the stage lifecycle carries one client-minted id across both phases.
describe("isClientStageIngestRequest correlation", () => {
  it("accepts a well-formed correlation id on either phase and refuses a malformed one", () => {
    const started = { kind: "stage", stage: "chat bind", phase: "started", ordinal: 1 };
    const settled = { ...started, phase: "settled", durationMs: 5 };
    expect(isClientStageIngestRequest({ ...started, correlationId: "ui_stage-0001" })).toBe(true);
    expect(isClientStageIngestRequest({ ...settled, correlationId: "ui_stage-0001" })).toBe(true);
    expect(isClientStageIngestRequest({ ...started, correlationId: "c".repeat(129) })).toBe(false);
    expect(isClientStageIngestRequest({ ...settled, correlationId: 42 })).toBe(false);
  });
});

// #3557 review: the stale-session repair links the denied request, the repair and the replay.
describe("isClientSessionRepairIngestRequest", () => {
  function repairRequest(): Record<string, unknown> {
    return {
      kind: "session-repair",
      outcome: "replayed",
      correlationId: "ui_denied-0001",
      repairCorrelationId: "ui_repair-0001",
    };
  }

  it("accepts every closed outcome with the repair's correlation id", () => {
    for (const outcome of CLIENT_SESSION_REPAIR_OUTCOMES) {
      const streamOnly = outcome === "stream-repaired" || outcome === "repair-acknowledged";
      const stream = streamOnly ? { stream: "run-events" } : {};
      expect(isClientSessionRepairIngestRequest({ ...repairRequest(), outcome, ...stream })).toBe(
        true,
      );
    }
    expect(
      isClientSessionRepairIngestRequest({
        ...repairRequest(),
        outcome: "replay-failed",
        errorKind: "unavailable",
      }),
    ).toBe(true);
  });

  it.each([
    ["a non-object", "session-repair"],
    ["another kind", { kind: "binding" }],
    ["an unknown outcome", { outcome: "healed" }],
    ["a missing denied-request id", { correlationId: undefined }],
    ["a malformed repair id", { repairCorrelationId: "" }],
    ["an error kind outside the closed vocabulary", { errorKind: "gateway-exploded" }],
    ["an undeclared field", { path: "/api/files" }],
    ["an unknown stream", { stream: "chat-tokens" }],
    ["a stream repair that names no stream", { outcome: "stream-repaired" }],
    ["an acknowledged repair that names no stream", { outcome: "repair-acknowledged" }],
    ["a stream on a replayed request", { stream: "run-events" }],
    ["a stream on a failed replay", { outcome: "replay-failed", stream: "run-events" }],
  ])("refuses %s", (_label, patch) => {
    const value = typeof patch === "string" ? patch : { ...repairRequest(), ...patch };
    expect(isClientSessionRepairIngestRequest(value)).toBe(false);
  });

  // #3557 review: every outcome follows a repair attempt whose id the page minted before sending it,
  // so a report that cannot name that attempt is refused instead of recorded as complete.
  it("refuses every outcome without the repair request's id", () => {
    for (const outcome of CLIENT_SESSION_REPAIR_OUTCOMES) {
      const streamOnly = outcome === "stream-repaired" || outcome === "repair-acknowledged";
      const stream = streamOnly ? { stream: "run-events" } : {};
      const report: Record<string, unknown> = { ...repairRequest(), outcome, ...stream };
      expect(
        isClientSessionRepairIngestRequest({ ...report, repairCorrelationId: undefined }),
      ).toBe(false);
      const { repairCorrelationId: _omitted, ...withoutRepairId } = report;
      expect(isClientSessionRepairIngestRequest(withoutRepairId)).toBe(false);
    }
  });

  // #3557 review: a stream repair reports under its failure streak, naming its stream.
  it("accepts every stream on a stream repair and on a failed repair", () => {
    for (const stream of CLIENT_SESSION_REPAIR_STREAMS) {
      for (const outcome of ["stream-repaired", "repair-failed"]) {
        expect(isClientSessionRepairIngestRequest({ ...repairRequest(), outcome, stream })).toBe(
          true,
        );
      }
    }
  });
});

describe("capture diagnostic vocabulary", () => {
  it.each([
    ["voiceCaptureReason", CLIENT_VOICE_CAPTURE_REASONS],
    ["voiceCaptureError", CLIENT_VOICE_CAPTURE_ERRORS],
  ] as const)("accepts exactly the closed %s vocabulary", (field, vocabulary) => {
    const request = {
      ...validRequest(),
      kind: "voice-dialogue",
      voiceDialogueStage: "capture-renewal-failed",
    };
    for (const value of vocabulary) {
      expect(isClientDiagnosticIngestRequest({ ...request, [field]: value })).toBe(true);
      expect(isClientDiagnosticIngestRequest({ ...request, [field]: `${value}-extra` })).toBe(
        false,
      );
      expect(isClientDiagnosticIngestRequest({ ...request, [field]: ` ${value}` })).toBe(false);
    }
    for (const value of ["", null, 0, {}, []]) {
      expect(isClientDiagnosticIngestRequest({ ...request, [field]: value })).toBe(false);
    }
  });

  it.each(["voiceCaptureReason", "voiceCaptureError"])("rejects hostile %s", (field) => {
    expect(
      isClientDiagnosticIngestRequest({
        message: "capture",
        clientTs: "2026-09-19T00:00:00.000Z",
        kind: "voice-dialogue",
        voiceDialogueStage: "capture-renewal-failed",
        [field]: "private arbitrary error text",
      }),
    ).toBe(false);
  });
});

describe("client module and markdown identity boundaries", () => {
  const base = { message: "diagnostic", clientTs: "2026-09-19T00:00:00.000Z" };
  it.each([
    "git-sync",
    "git-history",
    "git-read",
    "widget-locale",
    "browser-approval",
    "update-startup",
    "task-workspace-binding",
    "window-help-button",
  ])("accepts the closed module %s", (moduleLoadFailure) => {
    expect(isClientDiagnosticIngestRequest({ ...base, moduleLoadFailure })).toBe(true);
  });
  it("accepts the known module and a short provider message identity", () => {
    expect(isClientDiagnosticIngestRequest({ ...base, moduleLoadFailure: "git-sync" })).toBe(true);
    expect(
      isClientDiagnosticIngestRequest({
        ...base,
        markdownLayout: { messageId: "msg_1", listStart: 1, listIndex: 0, depth: 0 },
      }),
    ).toBe(true);
  });
  it.each(["", "private text", "https://private.invalid", "x".repeat(129)])(
    "rejects hostile message identity %s",
    (messageId) => {
      expect(
        isClientDiagnosticIngestRequest({
          ...base,
          markdownLayout: { messageId, listStart: 1, listIndex: 0, depth: 0 },
        }),
      ).toBe(false);
    },
  );
  it("accepts a table-only count without inventing list coordinates", () => {
    expect(
      isClientDiagnosticIngestRequest({
        ...base,
        kind: "markdown-layout",
        markdownLayout: { messageId: "msg_1", escapedPipeCount: 3 },
      }),
    ).toBe(true);
  });
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_000_000_000, "private text"])(
    "rejects an invalid table escape count %s",
    (escapedPipeCount) => {
      expect(
        isClientDiagnosticIngestRequest({
          ...base,
          kind: "markdown-layout",
          markdownLayout: { escapedPipeCount },
        }),
      ).toBe(false);
    },
  );
  it("still rejects incomplete list coordinates, even alongside a table count", () => {
    expect(
      isClientDiagnosticIngestRequest({
        ...base,
        markdownLayout: { listStart: 1, escapedPipeCount: 3 },
      }),
    ).toBe(false);
    expect(isClientDiagnosticIngestRequest({ ...base, markdownLayout: {} })).toBe(false);
  });
  it("rejects an unregistered module name", () => {
    expect(
      isClientDiagnosticIngestRequest({ ...base, moduleLoadFailure: "private module URL" }),
    ).toBe(false);
  });
});

describe("client error evidence trust boundary", () => {
  const base = { message: "failure", clientTs: "2026-09-19T00:00:00.000Z" };
  const frame = "dist/ui/static/_next/static/chunks/1wntg-7ptuw73.js:12:345";
  const evidence = { errorClass: "TypeError", frames: [frame], causeChain: ["Error"] };
  it("keeps persisted digest coordinates separate from untrusted browser wire frames", () => {
    const persisted = `dist/ui/static/_next/static/chunks/sha256-${"a".repeat(64)}.js:12:345`;
    expect(isClientDiagnosticFrame(persisted)).toBe(false);
    expect(isPersistedClientDiagnosticFrame(persisted)).toBe(true);
    expect(isPersistedClientDiagnosticFrame(frame)).toBe(false);
    expect(isPersistedClientDiagnosticFrame(null)).toBe(false);
    expect(isPersistedClientDiagnosticFrame(persisted.replace("12:345", "123456789:345"))).toBe(
      false,
    );
    expect(
      isClientDiagnosticIngestRequest({
        ...base,
        errorEvidence: { ...evidence, frames: [persisted] },
      }),
    ).toBe(false);
  });
  it("accepts the bounded closed evidence shape", () => {
    expect(isClientDiagnosticIngestRequest({ ...base, errorEvidence: evidence })).toBe(true);
  });
  it.each([
    { ...evidence, errorClass: "PrivateCustomer" },
    { ...evidence, frames: ["https://private.invalid/file.js:1:2"] },
    { ...evidence, frames: ["dist/ui/static/_next/static/chunks/../private.js:1:2"] },
    { ...evidence, frames: Array.from({ length: 9 }, () => frame) },
    { ...evidence, causeChain: ["private cause"] },
    { ...evidence, causeChain: Array.from({ length: 6 }, () => "Error") },
  ])("rejects hostile or unbounded evidence", (errorEvidence) => {
    expect(isClientDiagnosticIngestRequest({ ...base, errorEvidence })).toBe(false);
  });
});

it("preserves the closed native DOMException class for browser error events", () => {
  expect(clientErrorClass(new DOMException("private device detail", "NotReadableError"))).toBe(
    "NotReadableError",
  );
});

describe("coding history scope diagnostic contract", () => {
  const scope = {
    reason: "repository-mismatch",
    taskId: "chat-one",
    requestedScopeId: "scope-one",
    currentScopeId: "scope-two",
  };
  const request = (codingHistoryScope: unknown): unknown => ({
    message: "history scope outcome",
    clientTs: "2026-09-20T00:00:00.000Z",
    correlationId: "ui_history-load-0001",
    codingHistoryScope,
  });
  it("accepts opaque identities and optional workspace references", () => {
    expect(isClientDiagnosticIngestRequest(request(scope))).toBe(true);
    expect(
      isClientDiagnosticIngestRequest(
        request({
          ...scope,
          requestedWorkspaceId: "ws-one",
          currentWorkspaceId: "ws-two",
          targetWorkspaceId: "ws-target",
        }),
      ),
    ).toBe(true);
  });
  it.each([
    null,
    { ...scope, reason: "unknown" },
    { ...scope, taskId: undefined },
    { ...scope, requestedScopeId: "/private/repo" },
    { ...scope, currentWorkspaceId: "secret key" },
    { ...scope, content: "private" },
  ])("rejects invalid scope data: %s", (invalid) => {
    expect(isClientDiagnosticIngestRequest(request(invalid))).toBe(false);
  });
});

describe("coding issue diagnostic outcome", () => {
  it.each([
    [undefined, true],
    ["multiple-issues", true],
    ["unknown", false],
    ["https://github.com/private/repo/issues/1", false],
    [null, false],
  ])("validates the closed outcome %s", (codingIssueOutcome, expected) => {
    expect(
      isClientDiagnosticIngestRequest({
        message: "issue outcome",
        clientTs: "2026-09-20T00:00:00.000Z",
        codingIssueOutcome,
      }),
    ).toBe(expected);
  });
});

it.each(["started", "succeeded", "failed"])(
  "requires correlation for repository lifecycle %s",
  (outcome) => {
    const request = {
      ...validRequest(),
      gitClientOperation: { operation: "repository-clone", outcome },
    };
    expect(isClientDiagnosticIngestRequest(request)).toBe(false);
    expect(
      isClientDiagnosticIngestRequest({ ...request, correlationId: "repository-attempt-0001" }),
    ).toBe(true);
  },
);

describe.each(["repository-clone", "repository-register"])(
  "%s lifecycle join keys",
  (operation) => {
    it.each(["started", "succeeded", "failed"])("rejects unsafe IDs for %s", (outcome) => {
      for (const correlationId of ["x", "1234567", "unsafe id", "unsafe/id", "x".repeat(129)]) {
        expect(
          isClientDiagnosticIngestRequest({
            ...validRequest(),
            correlationId,
            gitClientOperation: { operation, outcome },
          }),
        ).toBe(false);
      }
      for (const correlationId of ["12345678", "ui.repository-0001_test", "x".repeat(128)]) {
        expect(
          isClientDiagnosticIngestRequest({
            ...validRequest(),
            correlationId,
            gitClientOperation: { operation, outcome },
          }),
        ).toBe(true);
      }
    });
  },
);

it.each(["discarded-succeeded", "discarded-failed"])(
  "requires a joinable ID for a repository %s settlement",
  (outcome) => {
    for (const operation of ["repository-clone", "repository-register"]) {
      for (const correlationId of [undefined, "x", "unsafe id"]) {
        expect(
          isClientDiagnosticIngestRequest({
            ...validRequest(),
            correlationId,
            gitClientOperation: { operation, outcome },
          }),
        ).toBe(false);
      }
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "ui_repo-0001",
          gitClientOperation: { operation, outcome },
        }),
      ).toBe(true);
    }
  },
);

it.each([undefined, null, { unknown: 1 }, { postsFailed: -1 }, { postsFailed: 1_000_001 }])(
  "rejects a final loss report with invalid counts: %j",
  (loss) => {
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), kind: "delivery-loss", loss }),
    ).toBe(false);
  },
);

describe("closed diagnostic navigation and render context", () => {
  it.each([
    ["git sync outcome", "started"],
    ["git sync outcome", "settled"],
    ["git conflict controls blocked", "started"],
    ["git conflict controls blocked", "settled"],
  ])("accepts %s %s without repository content", (stage, phase) => {
    const report = {
      kind: "stage",
      stage,
      phase,
      ordinal: 1,
      ...(phase === "settled" ? { durationMs: 0 } : {}),
    };
    expect(isClientStageIngestRequest(report)).toBe(true);
    expect(isClientStageIngestRequest({ ...report, repositoryRoot: "/private/repository" })).toBe(
      false,
    );
  });
  it.each(["applied", "unavailable", "failed", "dropped", "stale", "cancelled", "deferred"])(
    "accepts settled navigation outcome %s only on a navigation stage",
    (navigationOutcome) => {
      const base = {
        kind: "stage",
        phase: "settled",
        ordinal: 1,
        durationMs: 2,
        navigationOutcome,
      };
      expect(isClientStageIngestRequest({ ...base, stage: "editor project selection" })).toBe(true);
      expect(isClientStageIngestRequest({ ...base, stage: "editor watch recovery" })).toBe(true);
      expect(isClientStageIngestRequest({ ...base, stage: "files directory load" })).toBe(true);
      expect(isClientStageIngestRequest({ ...base, stage: "files source preview" })).toBe(true);
      expect(isClientStageIngestRequest({ ...base, stage: "files source reveal" })).toBe(true);
      expect(isClientStageIngestRequest({ ...base, stage: "files directory navigation" })).toBe(
        true,
      );
      expect(isClientStageIngestRequest({ ...base, stage: "files project selection" })).toBe(true);
      expect(isClientStageIngestRequest({ ...base, stage: "chat connector selection" })).toBe(true);
      expect(isClientStageIngestRequest({ ...base, stage: "chat connector refresh" })).toBe(true);
      expect(isClientStageIngestRequest({ ...base, stage: "modal focus restoration" })).toBe(true);
      expect(isClientStageIngestRequest({ ...base, stage: "chat bind" })).toBe(false);
      expect(
        isClientStageIngestRequest({
          ...base,
          stage: "editor project selection",
          phase: "started",
        }),
      ).toBe(false);
    },
  );
  it("rejects unknown outcomes and confines render failure to a caught render boundary", () => {
    expect(
      isClientStageIngestRequest({
        kind: "stage",
        stage: "editor project selection",
        phase: "settled",
        ordinal: 1,
        durationMs: 2,
        navigationOutcome: "CustomerFile",
      }),
    ).toBe(false);
    for (const renderFailure of ["shell", "window-body"])
      expect(
        isClientDiagnosticIngestRequest({ ...validRequest(), kind: "boundary", renderFailure }),
      ).toBe(true);
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        kind: "window-error",
        renderFailure: "shell",
      }),
    ).toBe(false);
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        kind: "boundary",
        renderFailure: "CustomerFile",
      }),
    ).toBe(false);
  });
});

// Initiating a browser download is routine evidence and never proof of an OS save.
describe("support report download evidence", () => {
  it("accepts only automatic or manual initiation without report content", () => {
    for (const supportReportDelivery of ["automatic", "manual"])
      expect(isClientDiagnosticIngestRequest({ ...validRequest(), supportReportDelivery })).toBe(
        true,
      );
    for (const supportReportDelivery of ["saved", "uploaded", { text: "private report" }, 1])
      expect(isClientDiagnosticIngestRequest({ ...validRequest(), supportReportDelivery })).toBe(
        false,
      );
  });
});

describe("bounded source-preview stage evidence", () => {
  const stage = {
    kind: "stage",
    stage: "files source preview",
    phase: "settled",
    ordinal: 1,
    durationMs: 1,
    navigationOutcome: "applied",
  };
  it.each(["too-large", "unsupported"] as const)(
    "accepts closed binary reason %s",
    (binaryReason) => {
      expect(
        isClientStageIngestRequest({
          ...stage,
          preview: { previewKind: "binary", sourceTextBytesRead: 0, canEdit: false, binaryReason },
        }),
      ).toBe(true);
    },
  );
  it("retains legacy binary metadata without inventing a reason", () => {
    expect(
      isClientStageIngestRequest({
        ...stage,
        preview: { previewKind: "binary", sourceTextBytesRead: 0, canEdit: false },
      }),
    ).toBe(true);
  });
  it.each(["text", "image", "binary"])(
    "refuses private or mismatched binary reasons for %s",
    (previewKind) => {
      expect(
        isClientStageIngestRequest({
          ...stage,
          preview: {
            previewKind,
            sourceTextBytesRead: 0,
            canEdit: false,
            binaryReason: "/private/customer",
          },
        }),
      ).toBe(false);
      if (previewKind !== "binary")
        expect(
          isClientStageIngestRequest({
            ...stage,
            preview: {
              previewKind,
              sourceTextBytesRead: 0,
              canEdit: false,
              binaryReason: "too-large",
            },
          }),
        ).toBe(false);
    },
  );
  it("accepts the bounded text-only byte count and independent editing capability", () => {
    expect(
      isClientStageIngestRequest({
        ...stage,
        preview: { previewKind: "text", sourceTextBytesRead: 2_097_152, canEdit: false },
      }),
    ).toBe(true);
  });
  it.each([
    { previewKind: "text", sourceTextBytesRead: -1, canEdit: false },
    { previewKind: "text", sourceTextBytesRead: 2_097_153, canEdit: false },
    { previewKind: "binary", sourceTextBytesRead: 1, canEdit: false },
    { previewKind: "image", sourceTextBytesRead: 0, canEdit: true },
    { previewKind: "customer.html", sourceTextBytesRead: 0, canEdit: false },
    { previewKind: "text", sourceTextBytesRead: 1, canEdit: false, content: "private" },
  ])("rejects unsafe preview metadata %j", (preview) => {
    expect(isClientStageIngestRequest({ ...stage, preview })).toBe(false);
  });
  it("refuses preview metadata on another stage or before a response", () => {
    const preview = { previewKind: "text", sourceTextBytesRead: 10, canEdit: false };
    expect(isClientStageIngestRequest({ ...stage, stage: "chat bind", preview })).toBe(false);
    expect(isClientStageIngestRequest({ ...stage, phase: "started", preview })).toBe(false);
  });
});

describe("browser support report preparation evidence", () => {
  it("accepts bounded local cause evidence separately from the triggering transport kind", () => {
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        supportReportPreparation: {
          outcome: "failed",
          errorKind: "internal",
          originalErrorKind: "unavailable",
          durationMs: 12,
          errorEvidence: { errorClass: "TypeError", frames: [], causeChain: ["RangeError"] },
        },
      }),
    ).toBe(true);
  });

  it("accepts a failed attempt without manufactured artifact metadata", () => {
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        supportReportPreparation: {
          outcome: "failed",
          errorKind: "unavailable",
          durationMs: 12,
        },
      }),
    ).toBe(true);
  });
  it.each([
    { outcome: "failed", errorKind: "internal", durationMs: 12, originalErrorKind: "private" },
    {
      outcome: "failed",
      errorKind: "internal",
      durationMs: 12,
      errorEvidence: { errorClass: "PrivateClass", frames: [], causeChain: [] },
    },
    {
      outcome: "failed",
      errorKind: "internal",
      durationMs: 12,
      errorEvidence: {
        errorClass: "Error",
        frames: ["/Users/customer/private.ts:1:2"],
        causeChain: [],
      },
    },
    {
      outcome: "failed",
      errorKind: "internal",
      durationMs: 12,
      errorEvidence: { errorClass: "Error", frames: [], causeChain: ["secret"] },
    },
    { outcome: "failed", errorKind: "invented", durationMs: 12 },
    { outcome: "failed", errorKind: "unavailable", durationMs: -1 },
    { outcome: "failed", errorKind: "unavailable", durationMs: 12, reportBytes: 1024 },
    { outcome: "failed", errorKind: "unavailable", durationMs: 12, message: "private detail" },
  ])("refuses incoherent failed preparation %j", (supportReportPreparation) => {
    expect(isClientDiagnosticIngestRequest({ ...validRequest(), supportReportPreparation })).toBe(
      false,
    );
  });

  const prepared = {
    reportBytes: 1024,
    evidenceScope: "client-only",
    completeness: "complete",
    loss: "none",
    availabilityReason: "service-unavailable",
  };
  it.each(["client-only-selected", "correlation-unavailable"])(
    "accepts the limited artifact reason without an outage claim: %s",
    (availabilityReason) => {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          supportReportPreparation: { ...prepared, availabilityReason },
        }),
      ).toBe(true);
    },
  );
  it("rejects contradictory client-only integrity and server-unavailability claims", () => {
    for (const patch of [
      { completeness: "partial" },
      { loss: "event-dropped" },
      { availabilityReason: undefined },
      { evidenceScope: "server" },
    ])
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          supportReportPreparation: { ...prepared, ...patch },
        }),
      ).toBe(false);
    const { availabilityReason: _reason, ...server } = { ...prepared, evidenceScope: "server" };
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), supportReportPreparation: server }),
    ).toBe(true);
  });
  it("accepts only the closed body-free canonical disposition", () => {
    expect(
      isClientDiagnosticIngestRequest({ ...validRequest(), supportReportPreparation: prepared }),
    ).toBe(true);
    for (const failure of [
      { kind: "boundary" },
      { errorKind: "internal" },
      { supportReportDelivery: "manual" },
    ])
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          ...failure,
          supportReportPreparation: prepared,
        }),
      ).toBe(false);
    for (const reportBytes of [0, -1, MAX_SUPPORT_REPORT_BYTES + 1, 1.5, "123"])
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          supportReportPreparation: { ...prepared, reportBytes },
        }),
      ).toBe(false);
    for (const patch of [
      { evidenceScope: "private" },
      { completeness: "saved" },
      { loss: "all" },
      { availabilityReason: "network detail" },
      { reportJson: "private report" },
      { fileName: "/private/report" },
    ])
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          supportReportPreparation: { ...prepared, ...patch },
        }),
      ).toBe(false);
  });
});

describe("Files scope ownership decision evidence", () => {
  it.each(["timeout-blocked", "timeout-rejected", "conflict-retried"])(
    "does not accept a recovery summary count on %s",
    (decision) => {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "queue-blocking-attempt",
          filesScopeDecision: { decision, rejectionCount: 1 },
        }),
      ).toBe(false);
    },
  );
  it.each([0, 1, 25, Number.MAX_SAFE_INTEGER])(
    "accepts exact recovery rejection count %s",
    (rejectionCount) => {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "queue-blocking-attempt",
          filesScopeDecision: {
            decision: "timeout-recovered",
            mutationSurface: "files",
            rejectionCount,
          },
        }),
      ).toBe(true);
    },
  );
  it.each([-1, 0.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "2"])(
    "rejects malformed recovery rejection count %s",
    (rejectionCount) => {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "queue-blocking-attempt",
          filesScopeDecision: { decision: "timeout-recovered", rejectionCount },
        }),
      ).toBe(false);
    },
  );
  it.each([
    "timeout-blocked",
    "timeout-recovered",
    "timeout-rejected",
    "request-superseded",
    "acknowledged",
    "ack-invalidated",
  ])("accepts the closed queue lifecycle decision %s", (decision) => {
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        correlationId: "scope-decision-123",
        filesScopeDecision: { decision },
      }),
    ).toBe(true);
  });
  it.each(["files", "local-knowledge", "git-change"])(
    "accepts the shared grounding queue surface %s without private references",
    (mutationSurface) => {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "scope-decision-123",
          filesScopeDecision: { decision: "timeout-rejected", mutationSurface },
        }),
      ).toBe(true);
    },
  );
  const decision = {
    decision: "blocked-ambiguous",
    sourceCount: 3,
    candidateCount: 2,
    bindingFingerprint: "a".repeat(64),
  };
  it("rejects forged or failure-shaped decisions before they can consume routine capacity", () => {
    for (const patch of [
      { decision: "private root" },
      { sourceCount: -1 },
      { candidateCount: 1.5 },
      { bindingFingerprint: "/private/customer/root" },
      { root: "/private/customer/root" },
      { mutationSurface: "/private/customer/root" },
    ])
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "scope-decision-123",
          filesScopeDecision: { ...decision, ...patch },
        }),
      ).toBe(false);
    for (const patch of [
      { correlationId: undefined },
      { kind: "boundary" },
      { errorKind: "internal" },
      { moduleLoadFailure: "git-sync" },
      { errorEvidence: { errorClass: "Error", frames: [], causeChain: [] } },
      { supportReportDelivery: "manual" },
    ])
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "scope-decision-123",
          ...patch,
          filesScopeDecision: decision,
        }),
      ).toBe(false);
  });
});

describe("citation highlight diagnostic contract", () => {
  const request = (citationHighlight: unknown, correlationId = "highlight-123"): boolean =>
    isClientDiagnosticIngestRequest({ ...validRequest(), correlationId, citationHighlight });

  it("accepts a framed passage with boxes and the other outcomes with none", () => {
    expect(request({ outcome: "framed", boxCount: 1 })).toBe(true);
    expect(request({ outcome: "framed", boxCount: CLIENT_CITATION_HIGHLIGHT_BOX_MAX })).toBe(true);
    for (const outcome of ["not-found", "no-passage", "no-text"]) {
      expect(request({ outcome, boxCount: 0 })).toBe(true);
    }
  });

  it.each([
    { outcome: "framed", boxCount: 0 },
    { outcome: "not-found", boxCount: 1 },
    { outcome: "framed", boxCount: CLIENT_CITATION_HIGHLIGHT_BOX_MAX + 1 },
    { outcome: "framed", boxCount: 1.5 },
    { outcome: "located", boxCount: 1 },
    { outcome: "framed", boxCount: 1, passage: "Altlasten" },
    { outcome: "framed" },
    "framed",
  ])("rejects the incoherent or extended report %j", (citationHighlight) => {
    expect(request(citationHighlight)).toBe(false);
  });

  it("requires the report's correlation id", () => {
    const { correlationId: _omitted, ...withoutCorrelation } = {
      ...validRequest(),
      correlationId: "highlight-123",
    };
    expect(
      isClientDiagnosticIngestRequest({
        ...withoutCorrelation,
        citationHighlight: { outcome: "framed", boxCount: 1 },
      }),
    ).toBe(false);
  });
});

describe("citation activation diagnostic contract", () => {
  const activation = { reason: "matched", outcome: "opened", rootCount: 2, matchCount: 1 };
  it("accepts only declared decisions, outcomes and safe coherent counts", () => {
    for (const reason of ["matched", "unmatched", "absent", "malformed", "ambiguous"]) {
      const matchCount = reason === "ambiguous" ? 2 : reason === "matched" ? 1 : 0;
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "citation-action-123",
          citationActivation: { ...activation, reason, matchCount },
        }),
      ).toBe(true);
    }
    for (const outcome of [
      "opened",
      "open-refused",
      "picker-opened",
      "picker-dismissed",
      "refused",
    ]) {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "citation-action-123",
          citationActivation: { ...activation, reason: "absent", matchCount: 0, outcome },
        }),
      ).toBe(true);
    }
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        correlationId: "citation-action-123",
        citationActivation: { ...activation, rootCount: Number.MAX_SAFE_INTEGER },
      }),
    ).toBe(false);
  });
  it.each([
    { rootCount: CLIENT_KNOWLEDGE_CATALOG_COUNT_MAX, accepted: true },
    { rootCount: CLIENT_KNOWLEDGE_CATALOG_COUNT_MAX + 1, accepted: false },
  ])("enforces the declared diagnostic bound $rootCount", ({ rootCount, accepted }) => {
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        correlationId: "citation-action-123",
        citationActivation: { ...activation, rootCount },
      }),
    ).toBe(accepted);
  });
  it.each([undefined, "", "/customer/private?secret=token"])(
    "requires an original action correlation: %s",
    (correlationId) => {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId,
          citationActivation: activation,
        }),
      ).toBe(false);
    },
  );
  it.each([
    { reason: "absent", outcome: "opened", rootCount: 0, matchCount: 0 },
    { reason: "malformed", outcome: "picker-opened", rootCount: 0, matchCount: 0 },
    { reason: "absent", outcome: "picker-dismissed", rootCount: 0, matchCount: 0 },
    { reason: "unmatched", outcome: "open-refused", rootCount: 0, matchCount: 0 },
  ])("rejects impossible navigation states %j", (citationActivation) => {
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        correlationId: "citation-action-123",
        citationActivation,
      }),
    ).toBe(false);
  });
  it.each(["unmatched", "malformed"])(
    "retains opened after explicit source selection for %s identity",
    (reason) => {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "citation-action-123",
          citationActivation: { reason, outcome: "opened", rootCount: 1, matchCount: 0 },
        }),
      ).toBe(true);
    },
  );
  it.each([
    { reason: "private/path" },
    { outcome: "unknown" },
    { rootCount: -1 },
    { rootCount: 1.5 },
    { rootCount: Number.MAX_SAFE_INTEGER + 1 },
    { matchCount: 3 },
    { matchCount: -1 },
    { matchCount: 0 },
    { path: "secret.txt" },
    { fingerprint: "a1".repeat(32) },
  ])("rejects hostile or incoherent activation metadata %j", (overrides) => {
    expect(
      isClientDiagnosticIngestRequest({
        ...validRequest(),
        correlationId: "citation-action-123",
        citationActivation: { ...activation, ...overrides },
      }),
    ).toBe(false);
  });
  it.each(["kind", "errorKind", "filesScopeDecision", "answerCopy", "selectDismissal"])(
    "does not mix citation activation with a different diagnostic family: %s",
    (key) => {
      expect(
        isClientDiagnosticIngestRequest({
          ...validRequest(),
          correlationId: "citation-action-123",
          citationActivation: activation,
          [key]: key === "kind" ? "other" : {},
        }),
      ).toBe(false);
    },
  );
});

it("keeps source reveal outcome separate from source byte-read counts", () => {
  const base = {
    kind: "stage",
    phase: "settled",
    stage: "files source reveal",
    ordinal: 1,
    durationMs: 2,
    navigationOutcome: "applied",
  };
  expect(isClientStageIngestRequest(base)).toBe(true);
  expect(
    isClientStageIngestRequest({
      ...base,
      preview: {
        previewKind: "text",
        sourceTextBytesRead: 32,
        canEdit: false,
      },
    }),
  ).toBe(false);
  expect(isClientStageIngestRequest({ ...base, phase: "started" })).toBe(false);
});

it.each([MAX_RECURSIVE_TEXT_FILE_BYTES, MAX_RECURSIVE_TEXT_FILE_BYTES + 1])(
  "validates preview counts against the shared source ceiling (%s)",
  (sourceTextBytesRead) => {
    expect(
      isClientStageIngestRequest({
        kind: "stage",
        stage: "files source preview",
        phase: "settled",
        ordinal: 1,
        durationMs: 2,
        preview: { previewKind: "text", sourceTextBytesRead, canEdit: false },
      }),
    ).toBe(sourceTextBytesRead === MAX_RECURSIVE_TEXT_FILE_BYTES);
  },
);

it.each(["workspace-sync-idle", "workspace-sync-active", "workspace-sync-pull-pending"])(
  "accepts only the closed workspace polling activity %s (#4321)",
  (composerActivity) => {
    const report = {
      message: "Workspace polling state changed.",
      clientTs: "2026-11-08T00:00:00.000Z",
      composerActivity,
    };
    expect(isClientDiagnosticIngestRequest(report)).toBe(true);
    expect(
      isClientDiagnosticIngestRequest({
        ...report,
        composerActivity: `${composerActivity}-private`,
      }),
    ).toBe(false);
  },
);

it.each(["skill-connection-unavailable", "chat-navigation-superseded", "chat-catalog-reconciled"])(
  "accepts only the closed Chat activity %s",
  (composerActivity) => {
    const report = {
      message: "Chat activity.",
      clientTs: "2026-11-16T00:00:00.000Z",
      composerActivity,
    };
    expect(isClientDiagnosticIngestRequest(report)).toBe(true);
    expect(
      isClientDiagnosticIngestRequest({
        ...report,
        composerActivity: `${composerActivity}-private`,
      }),
    ).toBe(false);
  },
);

describe("coding task composer submission evidence (#3877)", () => {
  const submission = {
    kind: "start",
    outcome: "attempted",
    normalization: "trim",
    displayedDigest: "a".repeat(64),
    submittedDigest: "b".repeat(64),
    draftMatchesInput: false,
    inputCharacterCount: 42,
    submittedCharacterCount: 40,
  };
  const report = {
    message: "Closed submission attempt",
    clientTs: "2026-10-07T00:00:00.000Z",
    composerActivity: "coding-task-submission",
    composerSubmission: submission,
  };
  it("accepts captured input disagreement and explicit trim without a visibility or acceptance claim", () => {
    expect(isClientDiagnosticIngestRequest(report)).toBe(true);
    expect(
      isClientDiagnosticIngestRequest({
        ...report,
        composerSubmission: {
          ...submission,
          kind: "follow-up",
          draftMatchesInput: true,
        },
      }),
    ).toBe(true);
  });
  it.each([
    { kind: "delete" },
    { outcome: "accepted" },
    { normalization: "rewrite" },
    { displayedDigest: "PRIVATE_TASK_BODY" },
    { submittedDigest: "a".repeat(63) },
    { draftMatchesInput: "true" },
    { inputCharacterCount: -1 },
    { submittedCharacterCount: 65_537 },
    { inputCharacterCount: 1.5 },
    { privateBody: "PRIVATE_TASK_CANARY" },
  ])("rejects unbounded or content-bearing context %j", (invalid) => {
    expect(
      isClientDiagnosticIngestRequest({
        ...report,
        composerSubmission: { ...submission, ...invalid },
      }),
    ).toBe(false);
  });
  it("requires submission facts on that activity and refuses facts on a different activity", () => {
    expect(isClientDiagnosticIngestRequest({ ...report, composerSubmission: undefined })).toBe(
      false,
    );
    expect(
      isClientDiagnosticIngestRequest({ ...report, composerActivity: "coding-task-reset" }),
    ).toBe(false);
    expect(isClientDiagnosticIngestRequest({ ...report, composerActivity: undefined })).toBe(false);
  });
});

it("accepts only closed catalog/selection stage evidence with truthful bounded counts", () => {
  const modelCatalog = {
    surface: "chat",
    source: "background",
    outcome: "held",
    configuredModelCount: 2,
    usableModelCount: 1,
    selectionProvenance: "human",
    selectionDigest: "a".repeat(64),
  };
  const request = {
    kind: "stage",
    stage: "model selection availability",
    phase: "settled",
    ordinal: 1,
    durationMs: 0,
    modelCatalog,
  };
  expect(isClientStageIngestRequest(request)).toBe(true);
  for (const invalid of [
    { ...modelCatalog, modelId: "PRIVATE_MODEL" },
    { ...modelCatalog, usableModelCount: 3 },
    { ...modelCatalog, configuredModelCount: 1_000_001 },
    { ...modelCatalog, selectionDigest: "PRIVATE_MODEL" },
    { ...modelCatalog, selectionProvenance: undefined },
    { ...modelCatalog, outcome: "changed" },
    { ...modelCatalog, source: "PRIVATE_ENDPOINT" },
  ])
    expect(isClientStageIngestRequest({ ...request, modelCatalog: invalid })).toBe(false);
  expect(isClientStageIngestRequest({ ...request, stage: "chat bind" })).toBe(false);
  expect(isClientStageIngestRequest({ ...request, phase: "started", durationMs: undefined })).toBe(
    false,
  );
  expect(isClientStageIngestRequest({ ...request, modelCatalog: undefined })).toBe(false);
  expect(
    isClientStageIngestRequest({
      ...request,
      stage: "gateway catalog adoption",
      modelCatalog: {
        surface: "coding-workbench",
        source: "workbench",
        outcome: "adopted",
        configuredModelCount: 2,
        usableModelCount: 1,
      },
    }),
  ).toBe(true);
});

it("accepts only stage-specific closed gateway profile outcomes", () => {
  const report = {
    kind: "stage",
    stage: "gateway profile refresh",
    phase: "settled",
    ordinal: 1,
    durationMs: 5,
    correlationId: "profile-read-123",
    parentCorrelationId: "catalog-read-123",
    gatewayProfile: { outcome: "adopted", catalogReread: "skipped" },
  };
  expect(isClientStageIngestRequest(report)).toBe(true);
  for (const gatewayProfile of [
    { outcome: "adopted", catalogReread: "maybe" },
    { outcome: "failed", catalogReread: "requested" },
    { outcome: "adopted", catalogReread: "skipped", endpoint: "PRIVATE-URL" },
  ])
    expect(isClientStageIngestRequest({ ...report, gatewayProfile })).toBe(false);
  expect(isClientStageIngestRequest({ ...report, stage: "window chunk" })).toBe(false);
  expect(isClientStageIngestRequest({ ...report, phase: "started" })).toBe(false);
});

it("keeps browser approval lifecycle evidence closed and free of key or approval identities", () => {
  const started = {
    kind: "stage",
    stage: "browser approval",
    phase: "started",
    ordinal: 1,
    browserApproval: { operation: "key-load" },
  };
  const settled = {
    ...started,
    phase: "settled",
    durationMs: 0,
    browserApproval: { operation: "key-load", outcome: "available" },
  };
  expect(isClientStageIngestRequest(started)).toBe(true);
  expect(isClientStageIngestRequest(settled)).toBe(true);
  expect(isClientStageIngestRequest({ ...started, browserApproval: undefined })).toBe(false);
  expect(
    isClientStageIngestRequest({ ...settled, browserApproval: { operation: "key-load" } }),
  ).toBe(false);
  expect(isClientStageIngestRequest({ ...settled, phase: "started" })).toBe(false);
  expect(isClientStageIngestRequest({ ...settled, stage: "window chunk" })).toBe(false);
  for (const browserApproval of [
    { operation: "private-key", outcome: "available" },
    { operation: "key-load", outcome: "private contents" },
    { operation: "key-load", outcome: "available", privateKey: {} },
    { operation: "key-load", outcome: "available", approvalId: "private-identity" },
  ]) {
    expect(isClientStageIngestRequest({ ...settled, browserApproval })).toBe(false);
  }
});

describe("coding request timeout evidence (#4109)", () => {
  const report = (codingRequestTimeout: unknown, extra: Record<string, unknown> = {}): unknown => ({
    ...validRequest(),
    correlationId: "ui_request-timeout-0001",
    codingRequestTimeout,
    ...extra,
  });

  it("names every call kind the Workbench bounds with a deadline", () => {
    expect([...CLIENT_CODING_RUNTIME_CALLS]).toEqual([
      "status",
      "readiness",
      "snapshot",
      "start",
      "approval",
      "stop",
      "takeover",
      "retry",
      "recovery-ack",
      "pause",
      "resume",
      "follow-up",
      "revert",
      "inbox",
      "research-revoke",
      "question-answer",
      "question-reject",
    ]);
  });

  it.each(CLIENT_CODING_RUNTIME_CALLS)("accepts a %s timeout with its deadline", (call) => {
    expect(isClientDiagnosticIngestRequest(report({ call, deadlineMs: 15_000 }))).toBe(true);
  });

  it("accepts the report without a correlation id and at the deadline bound", () => {
    const body = {
      ...validRequest(),
      codingRequestTimeout: { call: "stop", deadlineMs: CLIENT_CODING_REQUEST_DEADLINE_MS_MAX },
    };
    expect(isClientDiagnosticIngestRequest(body)).toBe(true);
  });

  it.each([
    ["an unknown call", { call: "launch", deadlineMs: 15_000 }],
    ["a missing call", { deadlineMs: 15_000 }],
    ["a call that is not a string", { call: 7, deadlineMs: 15_000 }],
    ["a negative deadline", { call: "stop", deadlineMs: -1 }],
    ["a zero deadline", { call: "stop", deadlineMs: 0 }],
    ["a fractional deadline", { call: "stop", deadlineMs: 1.5 }],
    ["a deadline above the bound", { call: "stop", deadlineMs: 3_600_001 }],
    ["a deadline that is not a number", { call: "stop", deadlineMs: "15000" }],
    ["a missing deadline", { call: "stop" }],
    ["an extra field", { call: "stop", deadlineMs: 15_000, runId: "run-1" }],
  ])("refuses %s", (_name, codingRequestTimeout) => {
    expect(isClientDiagnosticIngestRequest(report(codingRequestTimeout))).toBe(false);
  });

  it("refuses a report that is not an object", () => {
    for (const value of [null, "stop", 15_000, ["stop", 15_000]]) {
      expect(isClientDiagnosticIngestRequest(report(value))).toBe(false);
    }
  });

  it("refuses the report beside another closed report or a failure field", () => {
    const timeout = { call: "stop", deadlineMs: 15_000 };
    expect(
      isClientDiagnosticIngestRequest(
        report(timeout, {
          codingWorkbenchInteraction: { interaction: "pending-decision-focused" },
        }),
      ),
    ).toBe(false);
    expect(isClientDiagnosticIngestRequest(report(timeout, { kind: "other" }))).toBe(false);
    expect(isClientDiagnosticIngestRequest(report(timeout, { errorKind: "timeout" }))).toBe(false);
  });
});

describe("server instance identity (#4370)", () => {
  it.each(["a".repeat(32), "0123456789abcdef".repeat(2)])("accepts %s", (value) => {
    expect(isServerInstanceId(value)).toBe(true);
  });

  it.each([
    undefined,
    null,
    42,
    "",
    "A".repeat(32),
    "a".repeat(31),
    "a".repeat(33),
    `${"a".repeat(32)}\n`,
    `${"a".repeat(31)}g`,
    ["a".repeat(32)],
  ])("refuses a value outside the closed shape: %s", (value) => {
    expect(isServerInstanceId(value)).toBe(false);
  });
});
