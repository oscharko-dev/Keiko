import { expectDiagnosticWireAccepted } from "@/test-utils/diagnostic-wire";
// The client diagnostic sink: the redaction rule it makes enforceable, and the reason its default
// buffers instead of dropping.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_DIAGNOSTIC_LOSS_COUNT_MAX,
  CLIENT_STAGE_DURATION_MS_MAX,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  clientDiagnosticFailureFacts,
  recordClientDiagnosticLoss,
  reportClientDiagnostic,
  reportFilesScopeDecision,
  reportModelCatalogStage,
  reportGatewayProfileRefresh,
  currentGlobalClientFailure,
  resetClientDiagnosticWriter,
  restoreClientDiagnosticLoss,
  setClientDiagnosticWriter,
  takeClientDiagnosticLoss,
  type ClientDiagnosticMeta,
} from "./client-diagnostics";
import { clientErrorSummary, correlationIdOf } from "./client-error-summary";

// The shared setup installs the application's console transport for every test, which is what the
// rest of the suite should exercise. These cases are about the sink BEFORE any transport exists, so
// they establish that precondition explicitly rather than assuming an empty sink.
beforeEach(() => {
  resetClientDiagnosticWriter();
});

afterEach(() => {
  resetClientDiagnosticWriter();
});

describe("reportClientDiagnostic", () => {
  it("routes through the installed transport and never touches the console itself", () => {
    const written: string[] = [];
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setClientDiagnosticWriter((message) => written.push(message));

    reportClientDiagnostic("workspace-state: pull failed (network error)");

    expect(written).toEqual(["workspace-state: pull failed (network error)"]);
    // The sink owns the contract, not a transport: it is the transport module that may write to a
    // console, so this module must not — no matter which writer is installed.
    expect(consoleWarn).not.toHaveBeenCalled();
    consoleWarn.mockRestore();
  });

  // This is the property that rules out the obvious "no-op until a host installs a writer" default.
  // Diagnostics raised during module init, hydration, or an early boot crash all happen before any
  // host code can run — which is exactly when they matter most (AGENTS.md §7: no silent failures).
  it("holds diagnostics raised before a transport exists and delivers them in order", () => {
    reportClientDiagnostic("boot: first");
    reportClientDiagnostic("boot: second");

    const written: string[] = [];
    setClientDiagnosticWriter((message) => written.push(message));

    expect(written).toEqual(["boot: first", "boot: second"]);
  });

  it("delivers the buffer exactly once, not again to the next transport", () => {
    reportClientDiagnostic("boot: only");
    const first: string[] = [];
    setClientDiagnosticWriter((message) => first.push(message));

    const second: string[] = [];
    setClientDiagnosticWriter((message) => second.push(message));

    expect(first).toEqual(["boot: only"]);
    expect(second).toEqual([]);
  });

  // A failing poll loop can raise one diagnostic per tick while the BFF restarts. The pre-transport
  // buffer is bounded so that storm cannot grow without limit; the oldest go first because a storm's
  // later entries describe the same fault as its first.
  it("bounds the pre-transport buffer and drops the oldest first", () => {
    for (let index = 0; index < 150; index += 1) reportClientDiagnostic(`tick ${String(index)}`);

    const written: string[] = [];
    setClientDiagnosticWriter((message) => written.push(message));

    expect(written).toHaveLength(100);
    expect(written[0]).toBe("tick 50");
    expect(written.at(-1)).toBe("tick 149");
    // #3532: the 50 evicted records are counted, never silently gone.
    expect(takeClientDiagnosticLoss()).toEqual({ bufferEvicted: 50 });
  });

  it("discards anything held when the sink is reset", () => {
    reportClientDiagnostic("boot: dropped by reset");
    resetClientDiagnosticWriter();

    const written: string[] = [];
    setClientDiagnosticWriter((message) => written.push(message));

    expect(written).toEqual([]);
  });

  // Wave 5 follow-up (epic #3233): the second argument is how a call site that holds an ApiError
  // hands its correlation id to a transport, without folding it into the message string.
  it("passes a supplied correlationId through to the installed writer", () => {
    const received: (ClientDiagnosticMeta | undefined)[] = [];
    setClientDiagnosticWriter((_message, meta) => received.push(meta));

    reportClientDiagnostic("desktop shell crashed", { correlationId: "req-abc12345" });

    expect(received).toEqual([{ correlationId: "req-abc12345" }]);
  });

  it("passes undefined meta through unchanged when the caller has no correlation id", () => {
    const received: (ClientDiagnosticMeta | undefined)[] = [];
    setClientDiagnosticWriter((_message, meta) => received.push(meta));

    reportClientDiagnostic("workspace-state: local persistence parse failed");

    expect(received).toEqual([undefined]);
  });

  // The pre-transport buffer must replay each record's OWN meta, not lose it or leak a later
  // record's id onto an earlier one — the same in-order guarantee the plain-message buffering test
  // above already covers for `message`.
  it("replays buffered diagnostics with their original correlationId, each kept separate", () => {
    reportClientDiagnostic("boot: first", { correlationId: "req-boot-000001" });
    reportClientDiagnostic("boot: second");
    reportClientDiagnostic("boot: third", { correlationId: "req-boot-000003" });

    const received: (ClientDiagnosticMeta | undefined)[] = [];
    setClientDiagnosticWriter((_message, meta) => received.push(meta));

    expect(received).toEqual([
      { correlationId: "req-boot-000001" },
      undefined,
      { correlationId: "req-boot-000003" },
    ]);
  });
});

// #3532: the page's own delivery-loss ledger — closed keys, bounded counts, handed to a transport
// once and given back exactly when that delivery fails.
describe("client diagnostic loss ledger", () => {
  it("has nothing to hand over while nothing was lost", () => {
    expect(takeClientDiagnosticLoss()).toBeUndefined();
  });

  it("hands the counts over once and clears them", () => {
    recordClientDiagnosticLoss("postsThrottled");
    recordClientDiagnosticLoss("postsThrottled");
    recordClientDiagnosticLoss("rejectionsSuppressed", 4);

    expect(takeClientDiagnosticLoss()).toEqual({ postsThrottled: 2, rejectionsSuppressed: 4 });
    expect(takeClientDiagnosticLoss()).toBeUndefined();
  });

  // Regression: an absent key used to be restored as `undefined`, which took the default count of
  // one and invented a loss of every other kind on each failed delivery.
  it("restores exactly the counts a failed delivery gives back", () => {
    restoreClientDiagnosticLoss({ errorsSuppressed: 3 });
    restoreClientDiagnosticLoss(undefined);

    expect(takeClientDiagnosticLoss()).toEqual({ errorsSuppressed: 3 });
  });

  it("ignores invalid counts and saturates at the contract ceiling", () => {
    recordClientDiagnosticLoss("postsFailed", 0);
    recordClientDiagnosticLoss("postsFailed", -2);
    recordClientDiagnosticLoss("postsFailed", 1.5);
    expect(takeClientDiagnosticLoss()).toBeUndefined();

    recordClientDiagnosticLoss("bufferEvicted", CLIENT_DIAGNOSTIC_LOSS_COUNT_MAX);
    recordClientDiagnosticLoss("bufferEvicted", 10);
    expect(takeClientDiagnosticLoss()).toEqual({ bufferEvicted: CLIENT_DIAGNOSTIC_LOSS_COUNT_MAX });
  });

  it("clears counted loss when the sink is reset", () => {
    recordClientDiagnosticLoss("postsFailed");
    resetClientDiagnosticWriter();

    expect(takeClientDiagnosticLoss()).toBeUndefined();
  });
});

describe("correlationIdOf", () => {
  it("recovers a string correlationId from any error-shaped object that carries one", () => {
    const apiErrorShaped = Object.assign(new Error("boom"), { correlationId: "req-xyz12345" });

    expect(correlationIdOf(apiErrorShaped)).toBe("req-xyz12345");
  });

  it("returns undefined for an error with no correlationId, or a non-error thrown value", () => {
    expect(correlationIdOf(new Error("boom"))).toBeUndefined();
    expect(correlationIdOf("plain string throw")).toBeUndefined();
    expect(correlationIdOf(undefined)).toBeUndefined();
    expect(correlationIdOf(null)).toBeUndefined();
  });

  it("ignores a non-string correlationId field rather than passing it through unchecked", () => {
    const malformed = Object.assign(new Error("boom"), { correlationId: 12345 });

    expect(correlationIdOf(malformed)).toBeUndefined();
  });
});

describe("clientErrorSummary", () => {
  // The sink takes a string, so an error can only reach it through this function — which is exactly
  // how the type stops a raw Error, its stack, or its message from reaching a surface users
  // screenshot into bug reports.
  it("yields the error class and never its message or stack", () => {
    const error = new TypeError("/Users/someone/secret-project/app.ts is not a function");

    const summary = clientErrorSummary(error);

    expect(summary).toBe("TypeError");
    expect(summary).not.toContain("secret-project");
    expect(summary).not.toContain("is not a function");
  });

  it("names a nameless error rather than emitting an empty diagnostic", () => {
    const error = new Error("boom");
    error.name = "   ";

    expect(clientErrorSummary(error)).toBe("Error");
  });

  it("describes a thrown non-error by its type, without quoting it", () => {
    expect(clientErrorSummary("s3cr3t-token-value")).toBe("string");
    expect(clientErrorSummary({ token: "s3cr3t" })).toBe("object");
    expect(clientErrorSummary(undefined)).toBe("undefined");
  });
});

it("routes Files ownership decisions without replacing a real global failure", async () => {
  const priorFailure = currentGlobalClientFailure();
  const written: { message: string; meta: ClientDiagnosticMeta | undefined }[] = [];
  setClientDiagnosticWriter((message, meta) => written.push({ message, meta }));
  reportFilesScopeDecision("ui_scope-decision-0001", {
    decision: "restored",
    sourceCount: 3,
    candidateCount: 2,
    bindingFingerprint: "a".repeat(64),
  });
  await expectDiagnosticWireAccepted(written);
  expect(written).toEqual([
    {
      message: "Keiko Files scope ownership decision.",
      meta: {
        correlationId: "ui_scope-decision-0001",
        filesScopeDecision: {
          decision: "restored",
          sourceCount: 3,
          candidateCount: 2,
          bindingFingerprint: "a".repeat(64),
        },
      },
    },
  ]);
  expect(currentGlobalClientFailure()).toBe(priorFailure);
});

it("links a refused scope action to its blocker without making the routine event a global error", () => {
  const priorFailure = currentGlobalClientFailure();
  const writer = vi.fn();
  setClientDiagnosticWriter(writer);
  reportFilesScopeDecision(
    "ui_refused-action-0001",
    {
      decision: "timeout-rejected",
      mutationSurface: "git-change",
    },
    "ui_blocking-action-0001",
  );
  expect(writer).toHaveBeenCalledExactlyOnceWith("Keiko Files scope ownership decision.", {
    correlationId: "ui_refused-action-0001",
    parentCorrelationId: "ui_blocking-action-0001",
    filesScopeDecision: { decision: "timeout-rejected", mutationSurface: "git-change" },
  });
  expect(currentGlobalClientFailure()).toBe(priorFailure);
});

describe("clientDiagnosticFailureFacts", () => {
  it.each([
    [{}, []],
    [{ kind: "window-error" }, ["kind:window-error"]],
    [{ renderFailure: "shell" }, ["render:shell"]],
    [{ moduleLoadFailure: "git-sync" }, ["module:git-sync"]],
    [{ moduleLoadFailure: "git-read" }, ["module:git-read"]],
    [{ moduleLoadFailure: "widget-locale" }, ["module:widget-locale"]],
    [{ moduleLoadFailure: "browser-approval" }, ["module:browser-approval"]],
    [{ moduleLoadFailure: "update-startup" }, ["module:update-startup"]],
    [{ moduleLoadFailure: "task-workspace-binding" }, ["module:task-workspace-binding"]],
    [{ moduleLoadFailure: "window-help-button" }, ["module:window-help-button"]],
    [{ failureStage: "files source preview" }, ["stage:files-source-preview"]],
    [{ failureStage: "jira human input" }, ["stage:jira-human-input"]],
  ] as const)("retains only the canonical closed context for %j", (meta, context) => {
    expect(clientDiagnosticFailureFacts(meta)).toEqual({ errorKind: "unknown", context });
  });

  it("preserves classified errors and bounded frames without the diagnostic prose", () => {
    const errorEvidence = { errorClass: "TypeError" as const, frames: [], causeChain: [] };
    expect(clientDiagnosticFailureFacts({ errorKind: "internal", errorEvidence })).toEqual({
      errorKind: "internal",
      context: [],
      errorEvidence,
    });
  });
});

it("records the genuine catalog read latency on an adoption and keeps a selection instant", () => {
  const received: (ClientDiagnosticMeta | undefined)[] = [];
  setClientDiagnosticWriter((_message, meta) => received.push(meta));
  const evidence = {
    surface: "chat" as const,
    source: "background" as const,
    outcome: "changed" as const,
    configuredModelCount: 2,
    usableModelCount: 2,
  };
  reportModelCatalogStage("gateway catalog adoption", evidence, "catalog-request-1", 1_234.6);
  reportModelCatalogStage("gateway catalog adoption", evidence, "catalog-request-2", -5);
  reportModelCatalogStage("gateway catalog adoption", evidence, "catalog-request-3", Number.NaN);
  reportModelCatalogStage("gateway catalog adoption", evidence, "catalog-request-4", 2 ** 40);
  reportModelCatalogStage("gateway catalog adoption", evidence, "catalog-request-5");
  const settled = received.flatMap((meta) =>
    meta?.stageReport?.phase === "settled" ? [meta.stageReport.durationMs] : [],
  );
  expect(settled).toEqual([1_235, 0, 0, CLIENT_STAGE_DURATION_MS_MAX, 0]);
});

it("emits one paired instant model decision without publishing a global failure", () => {
  const received: (ClientDiagnosticMeta | undefined)[] = [];
  setClientDiagnosticWriter((_message, meta) => received.push(meta));
  reportModelCatalogStage(
    "model selection availability",
    {
      surface: "chat",
      source: "background",
      outcome: "held",
      configuredModelCount: 2,
      usableModelCount: 1,
      selectionProvenance: "human",
    },
    "catalog-request-123",
  );
  expect(received).toHaveLength(2);
  expect(received[0]?.correlationId).toBe(received[1]?.correlationId);
  expect(received.map((meta) => meta?.parentCorrelationId)).toEqual([
    "catalog-request-123",
    "catalog-request-123",
  ]);
  expect(received[0]?.stageReport).toEqual({
    stage: "model selection availability",
    phase: "started",
    ordinal: 1,
  });
  expect(received[1]?.stageReport).toMatchObject({
    stage: "model selection availability",
    phase: "settled",
    ordinal: 1,
    durationMs: 0,
    modelCatalog: { outcome: "held", selectionProvenance: "human" },
  });
  expect(currentGlobalClientFailure()).toBeNull();
});

it("keeps an actual profile read and its settlement on one supplied request identity", () => {
  const received: (ClientDiagnosticMeta | undefined)[] = [];
  setClientDiagnosticWriter((_message, meta) => received.push(meta));
  reportGatewayProfileRefresh("profile-read-123", "catalog-read-123");
  reportGatewayProfileRefresh("profile-read-123", "catalog-read-123", {
    durationMs: 47,
    evidence: { outcome: "adopted", catalogReread: "skipped" },
  });
  expect(received.map((meta) => meta?.correlationId)).toEqual([
    "profile-read-123",
    "profile-read-123",
  ]);
  expect(received[1]?.stageReport).toMatchObject({
    phase: "settled",
    durationMs: 47,
    gatewayProfile: { outcome: "adopted", catalogReread: "skipped" },
  });
  expect(currentGlobalClientFailure()).toBeNull();
});
