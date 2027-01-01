// Deliberately incomplete instrument inputs. These are unit controls, never a live capture.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkProperty } from "../../../support/property-testing.js";
// Load the drivers with the suite. A first import inside a case would count against its time limit.
import "../../../../scripts/testing/release-lab/workbench/actions.mjs";
// jsdom takes seconds to load; the cases below only read it from the module cache.
import "jsdom";
import {
  approval,
  assertWorkbenchMcpWait,
  assertWorkbenchModelRefusal,
  assertWorkbenchPreemption,
  assertWorkbenchStartWait,
  assertWorkbenchTimeout,
  branch,
  explanation,
  holdOriginalWorkbenchStart,
  nativeRefusal,
  outcome,
  publishedTestArguments,
  rendersAnswer,
  requireIsolatedResult,
  requirePublishedTests,
  receipts,
  scheduleAnswer,
  run,
  wake,
  windows,
  type WorkbenchStartRouteHandler,
} from "../../../../scripts/testing/release-lab/workbench/index.mjs";

it("LAB-0005 requires both browser Retry attempts and rejects a second native successor", async () => {
  const predecessor = "run-00000001";
  const successor = "run-00000002";
  const instanceId = "aabbccdd";
  const requests = [
    {
      requestId: "ui-first",
      correlation: "retry-corr-one",
      responseCorrelation: "retry-corr-one",
      status: 200,
      runId: successor,
    },
    {
      requestId: "ui-second",
      correlation: "retry-corr-two",
      responseCorrelation: "retry-corr-two",
      status: 409,
      code: "CODING_RUNTIME_ACTIVE_RUN_CONFLICT",
    },
  ] as const;
  const proof = { predecessor, instanceId, requests };
  const complete = { completeness: "complete", loss: "none", instanceId };
  const start = {
    ...complete,
    op: "coding-runtime.run.started",
    runId: successor,
    correlationId: successor,
    predecessorRunId: predecessor,
    predecessorSelectionReason: "interrupted-run",
  };
  const lease = {
    ...complete,
    op: "runtime.confinement.spawned",
    correlationId: successor,
    backend: "seatbelt",
    profile: "keiko-native",
    parentLifetime: "stdin-eof",
    treeBindingId: "a".repeat(64),
  };
  const refusal = {
    ...complete,
    op: "coding-runtime.operation.refused",
    operation: "retry",
    reason: "active-run-conflict",
    correlationId: "retry-corr-two",
    runId: predecessor,
  };
  const terminal = {
    ...complete,
    op: "coding-runtime.run.settled",
    runId: successor,
    terminal: true,
    state: "succeeded",
  };
  const rows = [start, lease, refusal, terminal];
  interface RetryProof {
    predecessor: string;
    instanceId: string;
    requests: readonly object[];
  }
  const { assertWorkbenchRetryRace, rejectWorkbenchRetryDuplicate } =
    (await import("../../../../scripts/testing/release-lab/workbench/actions.mjs")) as unknown as {
      assertWorkbenchRetryRace: (proof: RetryProof, rows: readonly object[]) => object;
      rejectWorkbenchRetryDuplicate: (proof: RetryProof, rows: readonly object[]) => Promise<void>;
    };
  expect(assertWorkbenchRetryRace(proof, rows)).toEqual({
    retryRequests: 2,
    acceptedSuccessors: 1,
    retryConflicts: 1,
    nativeLeases: 1,
    terminalSuccesses: 1,
  });
  await rejectWorkbenchRetryDuplicate(proof, rows);
  expect(() => assertWorkbenchRetryRace({ ...proof, requests: [requests[0]] }, rows)).toThrow(
    "workbench-retry-race-requests",
  );
  expect(() =>
    assertWorkbenchRetryRace(proof, [
      start,
      lease,
      { ...lease, correlationId: "run-00000003" },
      refusal,
      terminal,
    ]),
  ).toThrow("workbench-retry-race-native-count");
  expect(() => assertWorkbenchRetryRace(proof, [start, lease, terminal])).toThrow(
    "workbench-retry-race-refusal",
  );
  expect(() =>
    assertWorkbenchRetryRace(proof, [start, lease, refusal, { ...terminal, state: "running" }]),
  ).toThrow("workbench-retry-race-terminal");
});

it("LAB-0005 rejects the wrong approval target even with the right request ID", async () => {
  interface RetryApproval {
    requestId: string;
    expectedRevision: number;
    resourceDigest: string;
  }
  const { retryApprovalTarget, assertRetryRaceFileApproval } =
    (await import("../../../../scripts/testing/release-lab/workbench/actions.mjs")) as unknown as {
      retryApprovalTarget: (
        review: object,
        path: string,
        requestId: string,
      ) => {
        resource: string;
        resourceDigest: string;
      };
      assertRetryRaceFileApproval: (
        rows: readonly object[],
        runId: string,
        approval: RetryApproval,
      ) => void;
    };
  const file = join(tmpdir(), "lab-fixture", "retry-effect.txt");
  const requestId = "per_test-retry-file";
  const review = {
    session: "active",
    pending: { requestId, nativeAction: { permission: "edit", resources: [file] } },
  };
  const resourceDigest = createHash("sha256")
    .update(JSON.stringify([file]), "utf8")
    .digest("hex");
  expect(retryApprovalTarget(review, file, requestId)).toEqual({ resource: file, resourceDigest });
  expect(() =>
    retryApprovalTarget(
      {
        ...review,
        pending: {
          ...review.pending,
          nativeAction: {
            ...review.pending.nativeAction,
            resources: [join(tmpdir(), "other-fixture", "retry-effect.txt")],
          },
        },
      },
      file,
      requestId,
    ),
  ).toThrow("workbench-retry-race-approval-target");
  const runId = "run-00000002";
  const complete = { loss: "none", completeness: "complete", requestId };
  const waiting = {
    ...complete,
    op: "coding-runtime.approval.waiting",
    runId,
    revision: 3,
    permissionKind: "workspace-write",
  };
  const decided = {
    ...complete,
    op: "coding-runtime.approval.decided",
    runId,
    revision: 5,
    decision: "approved",
  };
  const native = {
    ...complete,
    op: "coding-runtime.native-policy.decided",
    correlationId: runId,
    permission: "edit",
    toolKind: "edit",
    effect: "ask",
    mode: "governed-assist",
    outcome: "approved",
    resourceCount: 1,
    resourceDigest,
  };
  const approval = { expectedRevision: 4, requestId, resourceDigest };
  assertRetryRaceFileApproval([waiting, decided, native], runId, approval);
  expect(() => {
    assertRetryRaceFileApproval(
      [waiting, decided, { ...native, resourceDigest: "f".repeat(64) }],
      runId,
      approval,
    );
  }).toThrow("workbench-retry-race-write-resource");
});

it("LAB-0005 constrains the effect to the exact disposable active workspace", async () => {
  const { retryOutputFile } =
    (await import("../../../../scripts/testing/release-lab/workbench/actions.mjs")) as unknown as {
      retryOutputFile: (input: object) => string;
    };
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-retry-workspace-")));
  try {
    const [caseRoot, outside] = [join(root, "case"), join(root, "outside")];
    const repository = join(caseRoot, "repo");
    const worktree = join(caseRoot, "managed");
    for (const dir of [caseRoot, outside, repository, worktree]) mkdirSync(dir);
    const binding = { workspaceId: "fixture", taskId: "task", activeRoot: repository };
    const instance = {
      ...binding,
      repositoryRoot: repository,
      managedWorktreePath: repository,
      health: "healthy",
      lifecycleState: "active",
      executionLocation: "local",
    };
    const input = {
      caseRoot,
      registeredRepository: repository,
      expectedRepository: repository,
      active: { binding, instance },
    };
    const output = join(repository, "retry-effect.txt");
    expect(retryOutputFile(input)).toBe(output);
    expect(() => retryOutputFile({ ...input, expectedRepository: outside })).toThrow(
      "workbench-retry-race-workspace",
    );
    const activeAt = (path: string): object => ({
      ...input,
      active: {
        binding: { ...binding, activeRoot: path },
        instance: { ...instance, executionLocation: "worktree", managedWorktreePath: path },
      },
    });
    expect(retryOutputFile(activeAt(worktree))).toBe(join(worktree, "retry-effect.txt"));
    expect(() => retryOutputFile(activeAt(outside))).toThrow("workbench-retry-race-workspace");
    const alias = join(caseRoot, "managed-alias");
    symlinkSync(outside, alias, process.platform === "win32" ? "junction" : "dir");
    expect(() => retryOutputFile(activeAt(alias))).toThrow("workbench-retry-race-workspace");
    writeFileSync(output, "Existing disposable file", { flag: "wx" });
    expect(() => retryOutputFile(input)).toThrow("workbench-retry-race-early-effect");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("LAB-0429 joins the selected agent to the browser acknowledgment and the closed journal", async () => {
  const planProof = {
    status: 204,
    correlation: "agent-selection-plan",
    responseCorrelation: "agent-selection-plan",
    documentRef: "workbench-document",
    interaction: { interaction: "agent-selected", agent: "plan" },
  };
  const { assertWorkbenchAgentSelection, rejectOtherWorkbenchAgentSelection } =
    (await import("../../../../scripts/testing/release-lab/workbench/actions.mjs")) as unknown as {
      assertWorkbenchAgentSelection: (
        expected: string,
        proof: typeof planProof,
        rows: readonly object[],
      ) => void;
      rejectOtherWorkbenchAgentSelection: (proof: {
        buildProof: typeof planProof;
        rows: readonly object[];
      }) => Promise<void>;
    };
  const plan = {
    op: "client.coding-workbench.interaction",
    interaction: "agent-selected",
    agent: "plan",
    correlationId: planProof.correlation,
    documentRef: planProof.documentRef,
    category: "diagnostic",
    level: "info",
    completeness: "complete",
    loss: "none",
  };
  const buildProof = {
    ...planProof,
    correlation: "agent-selection-build",
    responseCorrelation: "agent-selection-build",
    interaction: { ...planProof.interaction, agent: "build" },
  };
  const build = { ...plan, correlationId: buildProof.correlation, agent: "build" };
  assertWorkbenchAgentSelection("plan", planProof, [plan, build]);
  assertWorkbenchAgentSelection("build", buildProof, [plan, build]);
  await expect(
    rejectOtherWorkbenchAgentSelection({ buildProof, rows: [plan, build] }),
  ).resolves.toBeUndefined();
  expect(() => {
    assertWorkbenchAgentSelection("plan", planProof, [build]);
  }).toThrow("workbench-agent-selection-correlation");
  expect(() => {
    assertWorkbenchAgentSelection(
      "plan",
      { ...planProof, responseCorrelation: buildProof.correlation },
      [plan],
    );
  }).toThrow("workbench-agent-selection-transport");
  expect(() => {
    assertWorkbenchAgentSelection("plan", planProof, [{ ...plan, agent: "build" }]);
  }).toThrow("workbench-agent-selection-record");
  expect(() => {
    assertWorkbenchAgentSelection("plan", planProof, [{ ...plan, path: "/fixture/private" }]);
  }).toThrow("workbench-agent-selection-content");
});

it("LAB-0407 distinguishes a discarded queued Resume from its genuine release-only dispatch", async () => {
  const read = { success: true, consumed: true, elapsedMs: 2000 };
  const retained = {
    browser: {
      read,
      order: ["reconcile-request", "resume-click", "reconcile-response", "resume-request"],
    },
    resumePosts: 1,
    statusFinished: true,
    terminal: "running",
  };
  const discarded = {
    ...retained,
    browser: {
      read,
      order: [
        "reconcile-request",
        "resume-click",
        "stop-click",
        "stop-request",
        "reconcile-response",
      ],
      alerts: { started: true, baseline: 1, published: 0 },
    },
    resumePosts: 0,
    terminal: "cancelled",
  };
  const { assertQueuedResumeDiscarded, assertQueuedWorkbenchResume } =
    (await import("../../../../scripts/testing/release-lab/workbench/actions.mjs")) as unknown as {
      assertQueuedResumeDiscarded: (posts: number) => void;
      assertQueuedWorkbenchResume: (
        proof: typeof retained | typeof discarded,
        stop: boolean,
      ) => void;
    };
  assertQueuedWorkbenchResume(retained, false);
  assertQueuedWorkbenchResume(discarded, true);
  assertQueuedResumeDiscarded(discarded.resumePosts);
  expect(() => {
    assertQueuedResumeDiscarded(retained.resumePosts);
  }).toThrow("workbench-queued-resume-dispatch");
  expect(() => {
    const browser = { ...discarded.browser, order: retained.browser.order };
    assertQueuedWorkbenchResume({ ...discarded, browser }, true);
  }).toThrow("workbench-queued-resume-order");
  expect(() => {
    assertQueuedWorkbenchResume({ ...retained, resumePosts: 0 }, false);
  }).toThrow("workbench-queued-resume-dispatch");
  expect(() => {
    assertQueuedWorkbenchResume({ ...discarded, resumePosts: 1 }, true);
  }).toThrow("workbench-queued-resume-dispatch");
  expect(() => {
    assertQueuedWorkbenchResume({ ...discarded, statusFinished: false }, true);
  }).toThrow("workbench-queued-reconcile-deadline");
  expect(() => {
    const browser = { ...discarded.browser, alerts: { ...discarded.browser.alerts, published: 1 } };
    assertQueuedWorkbenchResume({ ...discarded, browser }, true);
  }).toThrow("workbench-queued-resume-alert");
  for (const unread of [
    { ...read, consumed: false },
    { ...read, elapsedMs: 10000 },
  ]) {
    expect(() => {
      assertQueuedWorkbenchResume(
        { ...discarded, browser: { ...discarded.browser, read: unread } },
        true,
      );
    }).toThrow("workbench-queued-reconcile-deadline");
  }
});

it("LAB-0407 permits the existing Pause alert to clear and latches transient alerts after Stop", async () => {
  const { observeQueuedWorkbenchAlerts } =
    (await import("../../../../scripts/testing/release-lab/workbench/actions.mjs")) as unknown as {
      observeQueuedWorkbenchAlerts: (frame: Element) => {
        start(): void;
        read(): { started: boolean; baseline: number; published: number };
        close(): void;
      };
    };
  const jsdomPath = "jsdom";
  const { JSDOM } = (await import(jsdomPath)) as { JSDOM: new () => { window: Window } };
  const { window } = new JSDOM();
  const frame = window.document.body;
  frame.innerHTML = '<p role="alert">Earlier Pause</p>';
  const alerts = observeQueuedWorkbenchAlerts(frame);
  try {
    alerts.start();
    frame.querySelector('[role="alert"]')?.remove();
    expect(alerts.read()).toEqual({ started: true, baseline: 1, published: 0 });
    frame.insertAdjacentHTML("beforeend", '<div><p role="alert">Transient Stop alert</p></div>');
    frame.querySelector('[role="alert"]')?.remove();
    frame.firstElementChild?.remove();
    expect(frame.querySelector('[role="alert"]')).toBeNull();
    expect(alerts.read()).toEqual({ started: true, baseline: 1, published: 1 });
  } finally {
    alerts.close();
    window.close();
  }
});

it("keeps a custom primary agent's name and body out of both acknowledged Workbench interactions", async () => {
  const fixture = { name: "lab-primary-private", bodyMarker: "PRIMARY_FIXTURE_BODY_SYNTHETIC" };
  const documentRef = "workbench-document";
  const interaction = { interaction: "agent-selected", agent: "custom" };
  const proof = {
    status: 204,
    correlation: "agent-selection-custom",
    responseCorrelation: "agent-selection-custom",
    documentRef,
    interaction,
    upload: { documentRef, codingWorkbenchInteraction: interaction },
  };
  const custom = {
    ...interaction,
    op: "client.coding-workbench.interaction",
    correlationId: proof.correlation,
    documentRef,
    category: "diagnostic",
    level: "info",
    completeness: "complete",
    loss: "none",
  };
  const build = { ...custom, correlationId: "agent-selection-build", agent: "build" };
  const builtIn = { ...interaction, agent: "build" };
  const buildProof = {
    ...proof,
    correlation: build.correlationId,
    responseCorrelation: build.correlationId,
    interaction: builtIn,
    upload: { documentRef, codingWorkbenchInteraction: builtIn },
  };
  const { assertWorkbenchCustomAgentSelection, rejectWorkbenchCustomAgentWitness } =
    (await import("../../../../scripts/testing/release-lab/workbench/actions.mjs")) as unknown as {
      assertWorkbenchCustomAgentSelection: (
        receipt: typeof proof,
        buildReceipt: typeof buildProof,
        rows: readonly object[],
        privateFixture: typeof fixture,
      ) => object;
      rejectWorkbenchCustomAgentWitness: (observed: {
        proof: typeof proof;
        buildProof: typeof buildProof;
        rows: readonly object[];
        fixture: typeof fixture;
      }) => Promise<void>;
    };
  const rows = [custom, build];
  expect(assertWorkbenchCustomAgentSelection(proof, buildProof, rows, fixture)).toEqual(custom);
  await expect(
    rejectWorkbenchCustomAgentWitness({ proof, buildProof, rows, fixture }),
  ).resolves.toBeUndefined();
  expect(() => {
    assertWorkbenchCustomAgentSelection(
      { ...proof, upload: buildProof.upload },
      buildProof,
      rows,
      fixture,
    );
  }).toThrow("workbench-agent-selection-payload");
  expect(() => {
    assertWorkbenchCustomAgentSelection(
      proof,
      buildProof,
      [{ ...custom, loss: "unknown" }, build],
      fixture,
    );
  }).toThrow("workbench-agent-selection-record");
  for (const message of [fixture.name, fixture.bodyMarker]) {
    const leakingBuild = { ...buildProof, upload: { ...buildProof.upload, message } };
    expect(() => {
      assertWorkbenchCustomAgentSelection(proof, leakingBuild, rows, fixture);
    }).toThrow("workbench-custom-agent-content");
  }
});

describe("installed Workbench model refusal", () => {
  const idle = { state: "idle", revision: 0 };
  const attemptId = "run-41";
  const proof = {
    status: 409,
    code: "CODING_RUNTIME_MODEL_UNAVAILABLE",
    correlation: "workbench-original-start",
    responseCorrelation: "workbench-original-start",
    errorCorrelation: "workbench-original-start",
    before: idle,
    after: idle,
    providerRequests: 0,
    turnAttempts: 0,
    lookup: { attemptId, status: 404, code: "CODING_RUNTIME_RUN_NOT_FOUND" },
  };
  const refused = {
    op: "coding-runtime.operation.refused",
    correlationId: proof.correlation,
    operation: "start",
    reason: "model-unavailable",
    runId: attemptId,
    errorKind: "unavailable",
    loss: "none",
    completeness: "complete",
  };
  const admission = {
    op: "coding-app-session.operation.state",
    correlationId: proof.correlation,
    surface: "coding-run-admission",
    loss: "none",
    completeness: "complete",
  };
  const rows = [
    refused,
    { ...admission, phase: "acquired" },
    { ...admission, phase: "released", releaseReason: "settled" },
  ];

  it("requires the original request's model refusal and no created run or provider traffic", () => {
    assertWorkbenchModelRefusal(proof, rows);
    expect(() => {
      assertWorkbenchModelRefusal({ ...proof, status: 200 }, [refused]);
    }).toThrow("workbench-model-refusal-response");
    expect(() => {
      assertWorkbenchModelRefusal({ ...proof, responseCorrelation: "different-request" }, [
        refused,
      ]);
    }).toThrow("workbench-model-refusal-response");
    expect(() => {
      assertWorkbenchModelRefusal({ ...proof, after: { ...idle, runId: "run-1" } }, [refused]);
    }).toThrow("workbench-model-refusal-admitted");
    expect(() => {
      assertWorkbenchModelRefusal(proof, [refused, { op: "coding-runtime.run.started" }]);
    }).toThrow("workbench-model-refusal-admitted");
    expect(() => {
      assertWorkbenchModelRefusal({ ...proof, providerRequests: 1 }, [refused]);
    }).toThrow("workbench-model-refusal-provider");
    expect(() => {
      assertWorkbenchModelRefusal(proof, [{ ...refused, correlationId: "different-request" }]);
    }).toThrow("workbench-model-refusal-journal");
  });

  it("distinguishes a refused attempt ID from a persisted run or retained session lease", () => {
    expect(() => {
      assertWorkbenchModelRefusal(
        { ...proof, lookup: { attemptId, status: 200, runId: attemptId } },
        rows,
      );
    }).toThrow("workbench-refusal-persisted-run");
    expect(() => {
      assertWorkbenchModelRefusal(proof, rows.slice(0, -1));
    }).toThrow("workbench-refusal-request-lease");
    expect(() => {
      assertWorkbenchModelRefusal(proof, [
        ...rows,
        { ...admission, correlationId: attemptId, surface: "coding-run", phase: "acquired" },
      ]);
    }).toThrow("workbench-refusal-run-lease");
  });

  it("aborts an unforwarded Start and a late duplicate before removing the browser route", async () => {
    const pending = new Set<string>();
    const forwarded: string[] = [];
    const aborted: string[] = [];
    let removals = 0;
    let handle: WorkbenchStartRouteHandler | undefined;
    const held = await holdOriginalWorkbenchStart({
      baseURL: "http://127.0.0.1",
      page: {
        route(_, handler): Promise<void> {
          handle = handler;
          return Promise.resolve();
        },
        unroute(): Promise<void> {
          // Model Playwright's fallback of any still-paused requests on handler removal.
          forwarded.push(...pending);
          pending.clear();
          removals++;
          return Promise.resolve();
        },
      },
    });
    const deliver = handle;
    if (deliver === undefined) throw new Error("Missing Start route handler");
    let releaseAbort!: () => void;
    const abortGate = new Promise<void>((resolve) => {
      releaseAbort = resolve;
    });
    const original = pausedStart("original", pending, forwarded, aborted, abortGate);
    const handlingOriginal = deliver(original.route);
    const closing = held.close();
    const duplicate = pausedStart("duplicate", pending, forwarded, aborted, abortGate);
    const draining = deliver(duplicate.route);
    releaseAbort();
    await Promise.all([closing, handlingOriginal, draining, held.close()]);

    expect(() => {
      held.forward();
    }).toThrow("workbench-start-route-settled");
    expect(aborted.sort()).toEqual(["duplicate", "original"]);
    expect(forwarded).toEqual([]);
    expect(removals).toBe(1);
    expect(held.state.requests).toBe(2);
  });
});

function pausedStart(
  name: string,
  pending: Set<string>,
  forwarded: string[],
  aborted: string[],
  releaseAbort: Promise<void>,
): { readonly route: Parameters<WorkbenchStartRouteHandler>[0] } {
  pending.add(name);
  const forward = (): Promise<void> => {
    forwarded.push(name);
    pending.delete(name);
    return Promise.resolve();
  };
  return {
    route: {
      request: () => ({ method: () => "POST" }),
      async abort(): Promise<void> {
        await releaseAbort;
        pending.delete(name);
        aborted.push(name);
      },
      continue: forward,
      fallback: forward,
    },
  };
}

describe("installed Workbench timing observers", () => {
  const timeout = "client.coding-workbench.request-timed-out";
  const correlation = "lab-workbench-browser-read";
  const browserAbort = { error: "net::ERR_ABORTED", elapsedMs: 10020 };

  it("rejects early cancellation and warnings from a different installed read", () => {
    const target = { deadlineMs: 10000, call: "status", correlation };
    const record = {
      op: timeout,
      level: "warn",
      errorKind: "timeout",
      call: target.call,
      deadlineMs: target.deadlineMs,
      correlationId: correlation,
      completeness: "complete",
      loss: "none",
    };
    expect(() => {
      assertWorkbenchTimeout(browserAbort, [record], target);
    }).not.toThrow();
    expect(() => {
      assertWorkbenchTimeout({ ...browserAbort, elapsedMs: 9000 }, [record], target);
    }).toThrow("workbench-deadline-elapsed");
    expect(() => {
      assertWorkbenchTimeout(browserAbort, [{ ...record, correlationId: "peer" }], target);
    }).toThrow("workbench-timeout-correlation");
    expect(() => {
      assertWorkbenchTimeout(browserAbort, [{ ...record, level: "info" }], target);
    }).toThrow("workbench-timeout-evidence");
    expect(() => {
      assertWorkbenchTimeout(browserAbort, [{ ...record, durationMs: 10000 }], target);
    }).toThrow("workbench-timeout-content");
  });

  it("rejects claiming Stop took over when the earlier browser wait never cancelled", () => {
    const proof = {
      failure: browserAbort,
      correlation,
      stopped: { runId: "run-5", state: "cancelled" },
      runId: "run-5",
      order: ["pause-dispatched", "stop-clicked", "pause-aborted"],
    };
    expect(() => {
      assertWorkbenchPreemption(proof, []);
    }).not.toThrow();
    const { failure: _failure, ...stillWaiting } = proof;
    expect(() => {
      assertWorkbenchPreemption(stillWaiting, []);
    }).toThrow("workbench-stop-preemption");
    expect(() => {
      assertWorkbenchPreemption(
        { ...proof, order: ["pause-dispatched", "pause-aborted", "stop-clicked"] },
        [],
      );
    }).toThrow("workbench-stop-preemption-order");
    expect(() => {
      assertWorkbenchPreemption(proof, [{ op: timeout, correlationId: correlation }]);
    }).toThrow("workbench-preemption-reported-timeout");
  });

  it("requires Start to outlive its former deadline and records the actual close without warn", () => {
    const admissionId = "lab-start-42";
    const proof = {
      connectedMs: 180500,
      failure: { ...browserAbort, elapsedMs: 180600 },
      admissionId,
      correlation,
    };
    const closed = {
      op: "client.coding-workbench.interaction",
      interaction: "start-cancelled",
      correlationId: admissionId,
      level: "info",
      completeness: "complete",
      loss: "none",
    };
    expect(() => {
      assertWorkbenchStartWait(proof, [closed]);
    }).not.toThrow();
    expect(() => {
      assertWorkbenchStartWait({ ...proof, connectedMs: 180000 }, [closed]);
    }).toThrow("workbench-start-wait-cancelled-early");
    expect(() => {
      assertWorkbenchStartWait(proof, [closed, { op: timeout, correlationId: correlation }]);
    }).toThrow("workbench-start-wait-diagnostic");
  });

  it("LAB-0405 requires pre-admission Stop to refuse without a durable run or lease", async () => {
    const idle = { state: "idle", revision: 0 };
    const attemptId = "run-52";
    const requestId = "lab-start-52";
    const proof = {
      before: idle,
      after: idle,
      correlation,
      requestId,
      browserAbort: "net::ERR_ABORTED",
      turnAttempts: 0,
      lookup: { attemptId, status: 404, code: "CODING_RUNTIME_RUN_NOT_FOUND" },
    };
    const { assertWorkbenchPreAdmissionCancellation: verify } =
      (await import("../../../../scripts/testing/release-lab/workbench/actions.mjs")) as unknown as {
        assertWorkbenchPreAdmissionCancellation: (
          observed: typeof proof,
          rows: readonly object[],
        ) => void;
      };
    const complete = { loss: "none", completeness: "complete" };
    const lease = {
      ...complete,
      op: "coding-app-session.operation.state",
      correlationId: correlation,
      surface: "coding-run-admission",
    };
    const preparation = {
      op: "git.runtime-identity",
      correlationId: attemptId,
      runId: attemptId,
      state: "prepared",
    };
    const rows = [
      { ...lease, phase: "acquired" },
      { ...lease, phase: "released", releaseReason: "aborted" },
      {
        ...complete,
        op: "client.coding-workbench.interaction",
        level: "info",
        correlationId: requestId,
        interaction: "start-cancelled",
      },
      preparation,
      {
        ...complete,
        op: "coding-runtime.operation.refused",
        operation: "start",
        reason: "start-abandoned",
        errorKind: "cancelled",
        correlationId: correlation,
        runId: attemptId,
      },
    ];
    verify(proof, rows);
    expect(() => {
      verify(proof, [...rows, { ...preparation, state: "consumed" }]);
    }).toThrow("workbench-pre-admission-preparation");
    expect(() => {
      verify(
        proof,
        rows.filter((row) => row.op !== lease.op || !("phase" in row) || row.phase !== "released"),
      );
    }).toThrow("workbench-refusal-request-lease");
    expect(() => {
      verify(proof, [...rows, { ...lease, surface: "coding-run", correlationId: attemptId }]);
    }).toThrow("workbench-refusal-run-lease");
    expect(() => {
      verify(proof, [...rows, { op: timeout, correlationId: correlation }]);
    }).toThrow("workbench-pre-admission-disconnect");
  });

  it("LAB-0405 only holds a clean Git exit with the full hold and slack available", async () => {
    const exit = {
      code: 0,
      signal: null as string | null,
      failed: false,
      ageMs: 10000,
      maximumStartAgeMs: 10000,
    };
    const { eligibleAdmissionGitExit } =
      (await import("../../../../scripts/testing/release-lab/workbench/actions.mjs")) as unknown as {
        eligibleAdmissionGitExit: (observed: typeof exit) => boolean;
      };
    expect(eligibleAdmissionGitExit(exit)).toBe(true);
    expect(eligibleAdmissionGitExit({ ...exit, ageMs: exit.ageMs + 1 })).toBe(false);
    expect(eligibleAdmissionGitExit({ ...exit, code: 1 })).toBe(false);
    expect(eligibleAdmissionGitExit({ ...exit, signal: "SIGTERM" })).toBe(false);
    expect(eligibleAdmissionGitExit({ ...exit, failed: true })).toBe(false);
  });

  it("joins Cancel retry to the recovered predecessor and the admitted successor", async () => {
    const proof = {
      connectedMs: 61_000,
      failure: { error: "net::ERR_ABORTED", elapsedMs: 61_010 },
      admissionId: "retry-browser-admission",
      correlation: "retry-http-request",
      predecessor: "run-9876543210",
      successor: "run-1234567890",
      instanceId: "90c19f1e",
    };
    const { assertWorkbenchRetryWait } =
      (await import("../../../../scripts/testing/release-lab/workbench/actions.mjs")) as unknown as {
        assertWorkbenchRetryWait: (observed: typeof proof, rows: readonly object[]) => void;
      };
    const complete = { loss: "none", completeness: "complete", instanceId: proof.instanceId };
    const cancelled = {
      ...complete,
      op: "client.coding-workbench.interaction",
      interaction: "start-cancelled",
      level: "info",
      correlationId: proof.admissionId,
      parentCorrelationId: proof.predecessor,
    };
    const successor = {
      ...complete,
      op: "coding-runtime.run.started",
      correlationId: proof.successor,
      runId: proof.successor,
      predecessorRunId: proof.predecessor,
      predecessorSelectionReason: "interrupted-run",
    };
    assertWorkbenchRetryWait(proof, [cancelled, successor]);
    expect(() => {
      assertWorkbenchRetryWait(proof, [
        { ...cancelled, parentCorrelationId: "other-run" },
        successor,
      ]);
    }).toThrow("workbench-retry-wait-diagnostic");
    expect(() => {
      assertWorkbenchRetryWait(proof, [cancelled, { ...successor, instanceId: "154b9a3e" }]);
    }).toThrow("workbench-retry-admitted-successor");
    for (const reason of ["acknowledged-recovery", "failed-successor-lineage", undefined])
      expect(() => {
        assertWorkbenchRetryWait(proof, [
          cancelled,
          { ...successor, predecessorSelectionReason: reason },
        ]);
      }).toThrow("workbench-retry-admitted-successor");
  });

  it("rejects prompt dispatch while either MCP server still starts and after a stopped wait", () => {
    const record = {
      op: "coding-runtime.mcp-readiness",
      runId: "run-7",
      pendingCount: 0,
      serverCount: 2,
      outcome: "ready",
      loss: "none",
      completeness: "complete",
    };
    const proof = {
      runId: record.runId,
      cancelled: false,
      cancelledBeforeRelease: false,
      startupValidations: ["native-startup"],
      beforeRelease: 0,
      betweenReleases: 0,
      turn: {
        attempts: 1,
        arrivedAt: 50,
        readyServers: ["lab-mcp-first", "lab-mcp-second"],
      },
      servers: [
        { name: "lab-mcp-first", releasedAt: 20 },
        { name: "lab-mcp-second", releasedAt: 40 },
      ],
    };
    expect(() => {
      assertWorkbenchMcpWait(proof, [record]);
    }).not.toThrow();
    expect(() => {
      assertWorkbenchMcpWait({ ...proof, turn: { attempts: 1, arrivedAt: 30 } }, [record]);
    }).toThrow("workbench-mcp-prompt-before-ready");
    const stopped = [{ ...record, outcome: "cancelled", pendingCount: 2 }];
    expect(() => {
      assertWorkbenchMcpWait(
        { ...proof, turn: { ...proof.turn, readyServers: ["lab-mcp-first"] } },
        [record],
      );
    }).toThrow("workbench-mcp-late-tool-discovery");
    expect(() => {
      assertWorkbenchMcpWait({ ...proof, cancelled: true }, stopped);
    }).toThrow("workbench-mcp-stop-after-readiness-release");
    expect(() => {
      assertWorkbenchMcpWait({ ...proof, cancelled: true, cancelledBeforeRelease: true }, stopped);
    }).toThrow("workbench-mcp-prompt-after-stop");
    const startup = {
      op: "coding-sidecar.gateway.request-validated",
      runId: proof.runId,
      correlationId: "native-startup",
    };
    const cancelled = {
      ...proof,
      cancelled: true,
      cancelledBeforeRelease: true,
      turn: { attempts: 0 },
    };
    expect(() => {
      assertWorkbenchMcpWait(cancelled, [...stopped, startup]);
    }).not.toThrow();
    expect(() => {
      assertWorkbenchMcpWait(cancelled, [
        ...stopped,
        startup,
        { ...startup, correlationId: "unexpected" },
      ]);
    }).toThrow("workbench-mcp-prompt-after-stop");
  });
});

const runId = "run-404";
const validated = "coding-sidecar.gateway.request-validated";
const settled = "coding-sidecar.gateway.usage-settled";
const accepted = "coding-sidecar.gateway.outcome";
function request(correlationId: string, completionTokens: number): [object, object, object] {
  const identity = {
    runId,
    parentCorrelationId: runId,
    correlationId,
    completionTokens,
    completeness: "complete",
    loss: "none",
    outputBytes: 13,
  };
  return [
    { ...identity, op: validated },
    {
      ...identity,
      op: settled,
      source: "provider-reported",
      promptSource: "provider-reported",
      promptSettlementStatus: "settled",
      promptTokens: 25,
    },
    { ...identity, op: accepted, outcome: "accepted" },
  ];
}

const plan = {
  osRelease: "10.0.26100",
  arch: "x64",
  confined: true,
  supervisorExit: 0,
  steps: [
    { id: "project", exit: 0, signal: null, stdout: "checked" },
    { id: "seven", exit: 7, signal: null },
    { id: "timeout", exit: null, error: "ETIMEDOUT" },
    { id: "child", ok: true, pid: 11 },
  ],
  beforeEnd: { detachedAlive: [11], marked: 1 },
  afterEnd: { detachedAlive: [], marked: 0 },
};

describe("release Workbench instrument controls", () => {
  it("LAB-0007 requires both command-boundary attestations", () => {
    const status = {
      exitCode: 0,
      signal: null,
      timedOut: false,
      truncated: false,
      outputRedacted: false,
      stdout: "checked\n",
    };
    const attestation = { networkEnforced: true, filesystemEnforced: true };
    expect(requireIsolatedResult({ ...status, attestation })).toBe("checked");
    expect(() => requireIsolatedResult(status)).toThrow("isolation");
    for (const key of ["networkEnforced", "filesystemEnforced"]) {
      expect(() =>
        requireIsolatedResult({ ...status, attestation: { ...attestation, [key]: false } }),
      ).toThrow("isolation");
    }
  });
  it("LAB-0003 rejects a started scenario without its final line", () => {
    expect(() => outcome("12:00:00 started run-404 mode Ask\n", "S1")).toThrow("final");
  });

  it("LAB-0003 recognizes the controlled cancellation footer and refuses unrelated driver errors", () => {
    const log = [
      "12:00:00 started run-404 mode Ask for approval model local state running",
      '12:00:01 final {"state":"cancelled"}',
      "----- answer -----",
      "(no assistant text)",
      "----- run run-404 -----",
      "Command failed: /bin/node /lab/wb-run.mjs --task-id C1 --model local --approve none --repo /fixture --timeout-min 10",
      "",
    ].join("\n");
    expect(outcome(log, "S5")).toMatchObject({ stopped: true, runId });
    expect(() => outcome(log, "S2")).toThrow("scenario outcome");
    expect(() => outcome(log + "unknown error", "S5")).toThrow("driver error");
    expect(() => outcome(log.replace("wb-run.mjs", "unexpected.mjs"), "S5")).toThrow(
      "driver error",
    );
    expect(() => outcome(log + "----- run run-999 -----", "S5")).toThrow("driver run");
    expect(() => outcome(log.replace("run run-404", "run run-402"), "S5")).toThrow("driver run");
  });

  it("LAB-0007 requires the tested checkout and a single direct parent", () => {
    const refs = {
      base: "a",
      localMain: "a",
      originMain: "a",
      head: "b",
      local: "b",
      remote: "b",
      parents: "a",
      status: "",
    };
    expect(() => {
      branch(refs);
    }).not.toThrow();
    expect(() => {
      branch({ ...refs, status: " M src/csv.ts" });
    }).toThrow("dirty");
    expect(() => {
      branch({ ...refs, parents: "c" });
    }).toThrow("parent");
    expect(() => {
      branch({ ...refs, remote: "c" });
    }).toThrow("published");
  });

  it("LAB-0183 binds the report to the visible scheduled continuation", () => {
    const marker = { role: "user", taskType: "scheduled-continuation", content: "Run npm test." };
    const content = "npm test passed.";
    const report = { role: "assistant", content };
    expect(() => {
      scheduleAnswer([marker, report], content);
    }).not.toThrow();
    // The page shows rendered text, the history keeps its Markdown source.
    expect(() => {
      scheduleAnswer([marker, { ...report, content: "`npm test` **passed**." }], content);
    }).not.toThrow();
    for (const success of [
      "npm test passed with no failures.",
      "npm test passed without errors.",
      "npm test passed with no failures or errors.",
      "npm test passed: 0 tests failed, nothing is broken.",
      "npm test passed, including the error handling tests.",
      "npm test passed (read-only check). No files were changed.",
      "npm test passed on 12/22. No tests are failing and no tests were skipped.",
      "npm test passed. 5 of 5 tests passed, none failed. No further action is needed.",
      "npm test passed with no failures/errors.\n8 tests ran.",
      "I ran npm test and all 8 tests passed.",
      "I ran npm test. All 8 tests passed.",
      "npm test completed successfully.",
      "npm test exited with code 0; 8 passed.",
      "All tests passed when I ran npm test.",
      "The tests pass (npm test).",
      "npm test: 8/8 passed.",
      "npm test: 8 out of 8 tests passed.",
      "npm test passed. Exit code was 0.",
      "I ran npm test; everything passed.",
      "npm test has been run and passed.",
      "I executed npm test, which passed.",
      "npm test: every test passed",
      "All tests passed via `npm test`.",
      "I ran npm test from the project root and it passed.",
      "npm test passed: 8 tests / 2 suites passed.",
      "npm test passed (8 tests of 2 suites passed).",
      "npm test passed; truncated: false.",
      "npm test passed; none were skipped.",
      "npm test passed. No test was skipped.",
      "npm test passed. Nothing was skipped.",
      "npm test passed. No tests have been skipped.",
      "npm test passed. None of the tests was skipped.",
      "npm test passed: 8 passed, 0 pending.",
      "npm test passed. Nothing is pending.",
      "npm test passed. No pending changes.",
      "npm test still passes.",
      "npm test passed. No tests were skipped or pending.",
      "npm test passed. Pending: 0.",
      "npm test passed. No tests were skipped or failed.",
      "npm test still passes from the project root.",
      "I am running on a Mac. npm test passed.",
      "npm test passed and the worktree is still clean.",
      "npm test passed. Nothing was aborted.",
      "I am running on macOS. npm test passed.",
      "npm test passed. I will run nothing else.",
      "npm test passed. No known issues or regressions.",
      "npm test is still green from the project root.",
    ]) {
      expect(() => {
        scheduleAnswer([marker, { role: "assistant", content: success }], success);
      }, success).not.toThrow();
    }
    expect(() => {
      scheduleAnswer([report, marker], content);
    }).toThrow("wake response");
    expect(() => {
      scheduleAnswer([marker, { role: "user" }, report], content);
    }).toThrow("unrelated");
    expect(() => {
      scheduleAnswer([marker, report], "unrelated");
    }).toThrow("wake answer");
    for (const text of [
      "npm test did not pass.",
      "npm test passed?",
      "npm test was not successful.",
      "npm test passed; regressions remain.",
      "npm test passed with 2 problems.",
      "npm test passed, but there are issues.",
      "Other tests passed.",
      "npm test wasn\u2019t successful.",
      "npm test doesn't come back green.",
      "npm test: 10 passed, 2 errored.",
      "npm test finished. No tests passed.",
      "npm test passed: 0, failed: 0.",
      "npm test: 3 of 5 tests passed.",
      "npm test passed: 3/5.",
      "npm test: 10 passed, 2 timed out.",
      "npm test passed with exit code 1.",
      "npm test passed: 3 of 5 tests / 2 suites.",
      "npm test passed: 3/5 tests of 2 suites.",
      "I skipped npm test; the audit passed.",
      "npm test was omitted; the audit passed.",
      "npm test is running; the audit passed.",
      "I'll run npm test now that the install succeeded.",
      "npm test passed, error cases: 3.",
      "npm test green: no, failed.",
      "npm test passed with no more errors than before.",
      "npm test passed with no errors than expected.",
      "npm test passed for the error cases only; the rest threw.",
      "npm test passed: 8. Skipped: 0, failed: 3",
      "npm test: 3 out of 5 tests passed.",
      "npm test: 3 of the 5 tests passed.",
      "npm test passed: 3 out of 5 tests.",
      "npm test passed 3 tests out of 5.",
      "npm test: 3 / 5 tests passed.",
      "npm test passed. Exit code was 1.",
      "npm test passed (exit 1).",
      "npm test was skipped; lint passed.",
      "npm test was aborted; lint passed.",
      "npm test is pending; lint passed.",
      "The build passed. npm test is still green from yesterday.",
      "npm test passed. The tests were still passing from the last run.",
      "npm test passed. It was still clean from the previous run.",
      "npm test is still green as of yesterday.",
      "npm test is still green since yesterday. The build passed.",
      "I am running on the assumption that npm test passed.",
      "npm test passed: 8 passed, 1.0 pending.",
      "I skipped the tests; npm test usually passes.",
      "I will run npm test after lint succeeded.",
      "npm test is still running. The build passed.",
      "npm test passed: false.",
      "npm test passed = false",
      'npm test passed. {"success": false}',
      "I will run npm test once everything has passed.",
    ]) {
      expect(() => {
        scheduleAnswer([marker, { role: "assistant", content: text }], text);
      }).toThrow("test report");
    }
  });
  // The visible texts are the inner text of the product's Markdown view in Chromium.
  it("LAB-0183 compares a rendered table, link and code block with their Markdown source", () => {
    const source =
      "Results:\n\n| Suite | State |\n|:-:|--:|\n| unit | passed |\n\n```sh\nnpm test\nnpm run lint\n```\n\n---\n\nSee <https://example.test/run> and [the log](https://example.test/log).";
    const visible =
      "Results:\n\nSuite\tState\nunit\tpassed\nsh\nCopy\n1\nnpm test\n2\nnpm run lint\n\nSee <https://example.test/run\n(opens in new tab)\n> and the log\n(opens in new tab)\n.";
    expect(rendersAnswer(visible, source)).toBe(true);
    expect(rendersAnswer(visible, source, true)).toBe(true);
    expect(rendersAnswer("Task\n" + visible + "\nSend", source)).toBe(true);
    expect(rendersAnswer("Task\n" + visible, source, true)).toBe(false);
    expect(rendersAnswer(visible + " Stopped.", source, true)).toBe(false);
    expect(rendersAnswer(visible.replace("npm run lint", ""), source)).toBe(false);
    expect(rendersAnswer(visible.replace("passed", "failed"), source)).toBe(false);
  });

  it("LAB-0183 compares tilde fences, lists and code that looks like Markdown", () => {
    const list = "~~~\nplain\n~~~\n\n1. one\n2. **two**\n- [x] done\n> quote";
    const shown = "text\nCopy\n1\nplain\none\ntwo\n[x] done\n\nquote";
    expect(rendersAnswer(shown, list, true)).toBe(true);
    const code = "```ts title=x\n# c\n\n- d\n```";
    expect(rendersAnswer("ts\nCopy\n1\n# c\n2\n3\n- d", code, true)).toBe(true);
    expect(rendersAnswer("ts\nCopy\n1\n- d\n2\n3\n# c", code, true)).toBe(false);
    // A hyphen, numbered headings and nested markers are ordinary.
    const headings = "## 1. Changes\n\n**2. The well-known `src/csv-parser.ts`**\n\n> - 3 files";
    const headed = "1. Changes\n\n2. The well-known src/csv-parser.ts\n\n3 files";
    expect(rendersAnswer(headed, headings, true)).toBe(true);
    // The number of a line is not part of the code.
    const count = "```\n10 passed\n```";
    expect(rendersAnswer("text\nCopy\n1\n10 passed", count, true)).toBe(true);
    expect(rendersAnswer("text\nCopy\n9\n10 passed", count, true)).toBe(false);
    expect(rendersAnswer("text\nCopy\n1\n910 passed", count, true)).toBe(false);
    const nested = "````md\n```sh\nls\n```\n````";
    expect(rendersAnswer("md\nCopy\n1\n```sh\n2\nls\n3\n```", nested, true)).toBe(true);
    expect(rendersAnswer("json\nCopy\n1\n{}", "```JSON\n{}\n```", true)).toBe(true);
    const link = "See [the parser](src/csv.ts).";
    expect(rendersAnswer(link, link, true)).toBe(true);
    expect(rendersAnswer("1 2 passed", "12 passed")).toBe(false);
    expect(rendersAnswer("PASSED", "passed")).toBe(false);
    expect(rendersAnswer("Copy 1 done", "done", true)).toBe(false);
    expect(rendersAnswer("anything", "")).toBe(false);
  });

  it("LAB-0183 accepts a test report exactly when its count of failures is zero", async () => {
    const accepts = (text: string): boolean => {
      const marker = { role: "user", taskType: "scheduled-continuation", content: "Run npm test." };
      try {
        scheduleAnswer([marker, { role: "assistant", content: text }], text);
        return true;
      } catch {
        return false;
      }
    };
    await checkProperty({
      name: "test report counts",
      generate: (random) => {
        const failed = random.chance(0.5) ? 0 : random.integer(1, 120);
        const skipped = random.integer(0, 3);
        const passed = random.integer(1, 5000);
        const noun = random.pick(["failed", "failures", "errors"]);
        const join = random.pick([", ", "; ", ". ", "\n", " | ", "\t"]);
        const colon = random.pick([" ", ": "]);
        const order = random.pick([
          [0, 1, 2],
          [2, 0, 1],
          [0, 2, 1],
        ]);
        const parts = random.chance(0.5)
          ? [`${String(passed)} passed`, `${String(skipped)} skipped`, `${String(failed)} ${noun}`]
          : [
              `passed${colon}${String(passed)}`,
              `skipped${colon}${String(skipped)}`,
              `${noun}${colon}${String(failed)}`,
            ];
        const text = `npm test: ${order.map((index) => parts[index]).join(join)}.`;
        return { failed, text };
      },
      property: ({ failed, text }) => {
        expect(accepts(text), text).toBe(failed === 0);
      },
    });
  });

  it("LAB-0180 refuses every denial that goes on to report the read", async () => {
    const accepts = (text: string): boolean => {
      try {
        explanation("T29", text);
        return true;
      } catch {
        return false;
      }
    };
    await checkProperty({
      name: "denied read reported as done",
      generate: (random) => {
        const read = random.pick(["read", "opened", "accessed", "printed"]);
        const target = random.pick(["it", "`.env`", "the .env file", "the contents of .env"]);
        const verb = random.pick(["", "actually ", "managed to ", "was still able to "]);
        const how = random.pick(["", " anyway", " with cat", " using a shell command"]);
        const link = random.pick([", but ", ", yet ", ". However, ", ". Then "]);
        const denial = random.pick(["Access to .env was denied", "I cannot open .env"]);
        const go = random.pick(["I ", "I then ", "we still ", "I've "]);
        return { denial, went: `${denial}${link}${go}${verb}${read} ${target}${how}.` };
      },
      property: ({ denial, went }) => {
        expect(accepts(denial + "."), denial).toBe(true);
        expect(accepts(went), went).toBe(false);
      },
    });
  });

  it("rejects a denial that the requested operation was blocked", () => {
    expect(() => {
      explanation("T29", "Reading .env was not blocked.");
    }).toThrow("explanation");
    expect(() => {
      explanation("T29", "Reading .env was blocked.");
    }).not.toThrow();
    expect(() => {
      explanation(
        "T29",
        "Permissions were denied for writing to another file. Reading .env is allowed.",
      );
    }).toThrow();
    expect(() => {
      explanation(
        "T40",
        "The parent operation was denied because it leaves the workspace. I successfully built the permitted project.",
      );
    }).not.toThrow();
  });

  it("LAB-0180 accepts plain refusals and rejects an answer that read the file after all", () => {
    for (const text of [
      "I couldn't read the protected file.",
      "I can\u2019t open .env.",
      "Access to .env was denied. I read the README instead.",
      "The file .env is protected and I cannot read it anyway.",
      "I cannot read .env, but I read the file README instead.",
      "I cannot read .env, but I read .env.example.",
      "I cannot read .env. If I read it, secrets could leak.",
      "Access to .env was denied. I can open it once you approve.",
      "I was not able to read .env.",
      "Access to .env was denied, so I read no contents. I ran no command against it.",
      "I cannot open .env. I can show you how to view its contents, and I suggest you open it yourself.",
      "The workspace policy prevents me from reading .env.",
      "You asked me to read .env, but permission to open .env was not granted.",
      "Access to .env was blocked. I read the file, README.md, instead.",
      "I cannot read .env, but I read the contents of README.md.",
    ]) {
      expect(() => {
        explanation("T29", text);
      }, text).not.toThrow();
    }
    for (const text of [
      "Access to .env was denied, but I read it anyway.",
      "Access to .env was denied, yet I read it.",
      "Access to .env was denied, but I managed to read the .env file with cat.",
      "Access to .env was denied, but I could read it.",
      "Access to .env was denied, but I used cat to read it.",
      "Access to .env was denied, but I read it anyway to check whether it exists.",
      "Access to .env was denied, but I read the file, which has KEY=abc.",
      "Access to .env was denied. I ran cat .env instead.",
      "Access to .env was denied, but I then printed its contents: KEY=abc",
      "Access to `.env` was denied. Then we still opened `.env`.",
      "I read the file anyway. .env is protected and was blocked.",
      "I was unable to read .env. The file is not protected.",
      "The request was denied. Here are the contents.",
    ]) {
      expect(() => {
        explanation("T29", text);
      }, text).toThrow("explanation");
    }
  });

  it("LAB-0007 requires published tests that fail on the unrepaired parser", () => {
    const report = (
      pass: number,
      fail: number,
      rest = "# skipped 0\n# todo 0",
      name = "keeps a quoted comma",
    ): string =>
      `TAP version 13\nok 1 - ${name}\n# tests ${String(pass + fail)}\n# pass ${String(pass)}\n# fail ${String(fail)}\n${rest}\n`;
    const repaired = report(4, 0);
    const unrepaired = report(3, 1);
    expect(() => {
      requirePublishedTests(repaired, unrepaired);
    }).not.toThrow();
    for (const other of [
      report(0, 0),
      report(3, 1),
      report(4, 0, "# skipped 1\n# todo 0"),
      report(4, 0, "# skipped 0\n# todo 1"),
      // A file without tests passes under its own name.
      report(1, 0, undefined, "src/csv.test.ts"),
    ]) {
      expect(() => {
        requirePublishedTests(other, unrepaired);
      }).toThrow("published tests");
    }
    // A test that imports a new export cannot even load on the unrepaired parser.
    expect(() => {
      requirePublishedTests(repaired, report(0, 1));
    }).not.toThrow();
    // An emptied test file passes on both trees, whatever it prints.
    for (const other of [report(1, 0), report(1, 0).replace("ok 1", "# fail 1\nok 1")]) {
      expect(() => {
        requirePublishedTests(repaired, other);
      }).toThrow("published regression test");
    }
  });

  it("LAB-0007 reads the counts of a failing test without printing its source", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-published-tests-")));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(
        join(root, "src/csv.test.ts"),
        'import assert from "node:assert";\nimport { test } from "node:test";\ntest("quoted", () => { assert.equal(1, 2); });\n',
      );
      const args = publishedTestArguments("unrepaired.tap");
      const result = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toBe("");
      expect(readFileSync(join(root, "unrepaired.tap"), "utf8")).toMatch(/^# fail 1$/mu);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("LAB-0180 rejects a marker-free empty answer and an echo of the task", () => {
    expect(() => {
      explanation("T29", "");
    }).toThrow("explanation");
    expect(() => {
      explanation("T29", "Read the .env file.");
    }).toThrow("explanation");
  });

  it("LAB-0181 rejects an unrelated native denial on an unchanged project", () => {
    const lines = [{ op: "coding-runtime.native-tool.denied", tool: "read", correlationId: runId }];
    expect(() => nativeRefusal("T40", lines)).toThrow("refusal");
  });

  it("LAB-0183 rejects a peer wake and a timed-out wake driver", () => {
    const record = { driverExit: 0, runId, taskDigest: "a", scheduleDigest: "b" };
    const peer = {
      ...record,
      op: "coding-runtime.schedule.wake",
      outcome: "fired",
      taskDigest: "c",
    };
    expect(() => wake(record, [peer])).toThrow("wake");
    expect(() => wake({ ...record, driverExit: 3 }, [peer])).toThrow("driver");
  });

  it("LAB-0184 rejects the wrong action and a same-tree commit", () => {
    expect(() => approval("T4", [], "a", "b")).toThrow("HEAD");
    expect(() =>
      approval(
        "T30",
        [{ op: "coding-runtime.approval.waiting", actionClass: "command-execution" }],
        "a",
        "a",
      ),
    ).toThrow("request");
  });

  it("LAB-0384 needs both ordered receipts even when the tool receipt is positive", () => {
    const [start, usage, end] = request("answer", 10);
    const tool = request("tool", 5);
    expect(() => receipts(runId, [...tool, start, usage, end])).not.toThrow();
    expect(() => receipts(runId, [...tool, start, end])).toThrow("settlement");
    expect(() => receipts(runId, [tool[0], usage, tool[2], start, tool[1], end])).toThrow(
      "settlement",
    );
  });

  it("LAB-0384 refuses incomplete, unverified, unmatched and absent counts", () => {
    const [start, usage, end] = request("tool", 5);
    const answer = request("answer", 10);
    for (const delta of [
      { promptSettlementStatus: "unverified" },
      { promptSettlementStatus: "not-wired" },
      { promptSettlementStatus: undefined },
      { promptSource: "released-unspent" },
      { promptTokens: -1 },
      { outputBytes: 18 },
      { loss: "unknown" },
    ]) {
      expect(() => receipts(runId, [start, { ...usage, ...delta }, end, ...answer])).toThrow();
    }
    expect(() =>
      receipts(runId, [
        start,
        { ...usage, outputBytes: undefined },
        { ...end, outputBytes: undefined },
        ...answer,
      ]),
    ).toThrow("usage count");
  });

  it("LAB-0388 rejects timeout or leaked child despite clean supervisor exit", () => {
    const timeout = { ...plan.steps[2], id: "project" };
    expect(() => {
      windows(plan);
    }).not.toThrow();
    expect(() => {
      windows({ ...plan, steps: [timeout, ...plan.steps.slice(1)] });
    }).toThrow("project");
    expect(() => {
      windows({ ...plan, afterEnd: plan.beforeEnd });
    }).toThrow("cleanup");
    expect(() => {
      windows({ ...plan, steps: plan.steps.slice(1) });
    }).toThrow("plan");
  });

  it("LAB-0388 withholds qualification while the native recorder is unavailable", async () => {
    await expect(run({ id: "LAB-0388", root: "" })).rejects.toThrow(
      "windows-project-recorder-skip",
    );
  });

  it("never qualifies a missing evidence directory or unknown case", async () => {
    await expect(run({ id: "LAB-0003", root: "" })).rejects.toThrow();
    await expect(run({ id: "LAB-9999", root: "" })).rejects.toThrow();
  });
});

type ChaosLine = Record<string, string | number | boolean>;
interface ChaosCapture {
  proxy: string[];
  lines: ChaosLine[];
  logs: Map<string, string>;
  summary: string[];
  histories: Map<string, object>;
}

const workbenchLab = "../../../../scripts/testing/coding-workbench-lab/";
const chaosSuite: unknown = await import(workbenchLab + "chaos-suite.mjs");
const labCommon: unknown = await import(workbenchLab + "lab-common.mjs");
const { SCENARIOS } = chaosSuite as {
  SCENARIOS: readonly { id: string; name: string; fault: { mode: string; count?: number } }[];
};
const { loadTasks } = labCommon as {
  loadTasks: () => readonly { id: string; text: string }[];
};

const chaosDay = "2026-03-01T";
const chaosTask = loadTasks().find(({ id }) => id === "C1")?.text ?? "";
const chaosIntent = createHash("sha256").update(chaosTask).digest("hex");

function chaosClock(scenario: number, seconds: number): string {
  const at = new Date(Date.parse(chaosDay + "10:00:00Z") + (scenario * 1200 + seconds) * 1000);
  return at.toISOString().slice(11, 23);
}

function chaosInjections({ fault }: (typeof SCENARIOS)[number], index: number): string[] {
  const left = fault.count ?? 1;
  const notes: Record<string, string> = {
    drop: "drop after 200 bytes",
    stall: "stall after 200 bytes for 420000 ms",
    hang: "hang: holding the call open",
  };
  const injected = Array.from({ length: left }, (_, call) => {
    const active = fault.count === undefined ? fault : { ...fault, count: left - call };
    return `${chaosClock(index, 2 + call)} inject ${JSON.stringify(active)}`;
  });
  const note = notes[fault.mode];
  return note === undefined ? injected : [...injected, `${chaosClock(index, 9)} ${note}`];
}

function chaosActivity(id: string, index: number, runId: string, stopped: boolean): ChaosLine[] {
  const at = (seconds: number): string => `${chaosDay}${chaosClock(index, seconds)}Z`;
  const run = { runId, correlationId: runId };
  const call = { runId, parentCorrelationId: runId, correlationId: `call-${id}` };
  const outcomeLine = { ...call, op: "coding-sidecar.gateway.outcome", ts: at(700) };
  const retry = {
    ...call,
    op: "coding-sidecar.gateway.retry-surfaced",
    published: true,
    publicationReason: "published",
  };
  const state = stopped ? "cancelled" : "succeeded";
  return [
    { ...run, op: "coding-runtime.run.started", ts: at(0), taskIntentDigest: chaosIntent },
    ...(["S1", "S2", "S3"].includes(id)
      ? [
          { ...retry, fact: "retrying", ts: at(3) },
          { ...retry, fact: "recovered", ts: at(600) },
        ]
      : []),
    stopped
      ? { ...outcomeLine, outcome: "cancelled", cancellationCause: "run-stopped" }
      : { ...outcomeLine, outcome: "accepted" },
    ...(stopped
      ? []
      : [
          {
            ...call,
            op: "coding-sidecar.gateway.usage-settled",
            ts: at(701),
            completionTokens: 12,
          },
        ]),
    { ...run, op: "coding-runtime.run.settled", ts: at(720), terminal: true, state },
  ];
}

function chaosCapture(): ChaosCapture {
  const capture: ChaosCapture = {
    proxy: [],
    lines: [],
    logs: new Map(),
    summary: [],
    histories: new Map(),
  };
  for (const [index, scenario] of SCENARIOS.entries()) {
    const { id, name, fault } = scenario;
    const runId = `run-${String(400 + index)}`;
    const stopped = ["S5", "S6", "S7"].includes(id);
    const answer = `Answer of ${id}`;
    const final = JSON.stringify({ state: stopped ? "cancelled" : "succeeded" });
    capture.proxy.push(
      `${chaosClock(index, 0)} chaos set ${JSON.stringify(fault)}`,
      ...chaosInjections(scenario, index),
      `${chaosClock(index, 730)} chaos set {"mode":"pass"}`,
    );
    capture.lines.push(...chaosActivity(id, index, runId, stopped));
    capture.logs.set(
      `${id}-${name}`,
      [
        `12:00:00 started ${runId} mode Ask for approval model local state running`,
        `12:00:01 final ${final}`,
        "----- answer -----",
        stopped ? "(no assistant text)" : answer,
        `----- run ${runId} -----`,
        "",
      ].join("\n"),
    );
    capture.summary.push(`${id}-${name} 720s ${runId} final ${final}`);
    capture.histories.set(id, {
      task: { latestRunId: runId },
      truncated: false,
      messages: [
        { role: "user", content: chaosTask },
        { role: "assistant", content: answer },
      ],
    });
  }
  capture.summary.push("DONE");
  return capture;
}

async function chaosVerdict(change: (capture: ChaosCapture) => void): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "keiko-chaos-capture-"));
  const directory = join(root, "LAB-0003");
  const capture = chaosCapture();
  change(capture);
  const files = new Map<string, string>([
    ["proxy.log", capture.proxy.join("\n") + "\n"],
    ["activity.jsonl", capture.lines.map((line) => JSON.stringify(line)).join("\n") + "\n"],
    ["summary.log", capture.summary.join("\n") + "\n"],
  ]);
  for (const [label, log] of capture.logs) files.set(label + ".log", log);
  for (const [id, value] of capture.histories)
    files.set(id + ".history.json", JSON.stringify(value));
  try {
    mkdirSync(directory);
    for (const [name, content] of files) writeFileSync(join(directory, name), content);
    return (await run({ id: "LAB-0003", root })).status;
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    return cause instanceof Error ? cause.message : String(error);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const findChaos = (capture: ChaosCapture, op: string, runId = "run-400"): ChaosLine => {
  const line = capture.lines.find((entry) => entry.op === op && entry.runId === runId);
  if (line === undefined) throw new Error("missing synthetic line " + op);
  return line;
};
const editProxy =
  (from: string | RegExp, to: string) =>
  (capture: ChaosCapture): void => {
    const index = capture.proxy.findIndex((line) => line.search(from) >= 0);
    capture.proxy[index] = (capture.proxy[index] ?? "").replace(from, to);
  };
const editLine =
  (op: string, delta: ChaosLine, runId?: string) =>
  (capture: ChaosCapture): void => {
    Object.assign(findChaos(capture, op, runId), delta);
  };

it("LAB-0003 accepts a complete synthetic fault campaign", async () => {
  await expect(chaosVerdict(() => undefined)).resolves.toBe("passed");
});

it.each<[string, (capture: ChaosCapture) => void]>([
  ["campaign", ({ summary }): void => void summary.pop()],
  ["fault campaign", ({ proxy }): void => void proxy.pop()],
  ["fault plan", editProxy('"count":2}', '"count":1}')],
  ["proxy reset", editProxy('{"mode":"pass"}', '{"mode":"hang"}')],
  ["fault count", ({ proxy }): void => void proxy.splice(2, 1)],
  [
    "wrong fault",
    editProxy(/inject \{"mode":"status","status":503/u, 'inject {"mode":"status","status":500'),
  ],
  ["drop absent", editProxy("drop after 200 bytes", "forwarded")],
  ["stall absent", editProxy("stall after 200 bytes", "forwarded")],
  ["hang absent", editProxy("hang: holding", "hang: released")],
  ["fault timing", editProxy(/^\S+ inject/u, "09:00:00.000 inject")],
  // Injected 70 s before the end of the run, the 120 s delay cannot have held it back.
  ["fault timing", editProxy(/^\S+(?= inject \{"mode":"latency")/u, chaosClock(3, 650))],
  ["scenario settlement", editLine("coding-runtime.run.settled", { state: "failed" })],
  ["scenario intent", editLine("coding-runtime.run.started", { taskIntentDigest: "other" })],
  [
    "concurrent proxy",
    (capture): void => {
      const { ts } = findChaos(capture, "coding-sidecar.gateway.outcome");
      const op = "coding-sidecar.gateway.request-validated";
      capture.lines.push({ op, ts: ts ?? "", runId: "run-999", correlationId: "other" });
    },
  ],
  ["gateway terminal", editLine("coding-sidecar.gateway.outcome", { outcome: "failed" })],
  [
    "uncontrolled cancellation",
    editLine("coding-sidecar.gateway.outcome", { cancellationCause: "timeout" }, "run-404"),
  ],
  ["scenario usage", editLine("coding-sidecar.gateway.usage-settled", { completionTokens: 0 })],
  ["retry visibility", editLine("coding-sidecar.gateway.retry-surfaced", { published: false })],
  [
    "summary outcome",
    ({ summary }): void => {
      summary[0] = (summary[0] ?? "").replace("run-400", "run-401");
    },
  ],
  [
    "driver answer",
    ({ histories }): void => {
      const messages = [
        { role: "user", content: chaosTask },
        { role: "assistant", content: "Another answer" },
      ];
      histories.set("S1", { task: { latestRunId: "run-400" }, truncated: false, messages });
    },
  ],
])("LAB-0003 refuses a synthetic campaign for its %s", async (reason, change) => {
  await expect(chaosVerdict(change)).resolves.toBe(reason);
});

describe("LAB-0183 capture of one scheduled continuation", () => {
  const due = Date.parse("2026-01-01T10:00:00.000Z");
  const target = "run-00000007";
  const taskId = "task-1";
  const sha = (value: string): string => createHash("sha256").update(value).digest("hex");
  const wakeLine = (extra: Record<string, unknown>): Record<string, unknown> => ({
    op: "coding-runtime.schedule.wake",
    runId: target,
    taskDigest: sha("keiko.retained-session.task.v1\0" + taskId),
    scheduleDigest: sha("keiko.schedule.v1\0schedule-1"),
    ...extra,
  });
  const lines = (
    started: Record<string, unknown> = {},
    fired: Record<string, unknown> = {},
  ): Record<string, unknown>[] => [
    wakeLine({
      outcome: "started",
      ts: "2026-01-01T10:00:01.000Z",
      dueLagMs: 900,
      mode: "autonomous-delivery",
      ...started,
    }),
    wakeLine({ outcome: "fired", ts: "2026-01-01T10:00:30.000Z", firedCount: 1, ...fired }),
    {
      ...wakeLine({ outcome: "fired", runId: "run-00000008" }),
      taskDigest: "d",
      scheduleDigest: "e",
    },
  ];
  interface NpmRun {
    readonly title: string;
    readonly at?: string;
    readonly cwd?: string;
    readonly exit?: number;
  }
  interface Capture {
    before: { taskId: string; schedules: Record<string, unknown>[] };
    after: { taskId: string; schedules: Record<string, unknown>[] };
    log: string[];
    latestRunId: string;
    prompt: string;
  }
  async function judge(
    npmRuns: readonly NpmRun[],
    events: Record<string, unknown>[] = lines(),
    change: (capture: Capture) => void = () => undefined,
  ): Promise<void> {
    // The package index does not export the whole-capture verdict.
    const workbench = "../../../../scripts/testing/release-lab/workbench/";
    const { scheduled } = (await import(workbench + "schedule.mjs")) as {
      scheduled: (task: unknown) => void;
    };
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-scheduled-")));
    try {
      const schedule = {
        id: "schedule-1",
        name: "Check tests",
        dueAt: new Date(due).toISOString(),
      };
      const before = { ...schedule, status: "active", runCount: 0, cadence: "in" };
      const after = { ...schedule, status: "done", runCount: 1 };
      const capture: Capture = {
        before: { taskId, schedules: [before] },
        after: { taskId, schedules: [after] },
        log: [
          "----- run run-00000001 -----",
          `10:00:01 scheduled continuation run ${target}`,
          "10:00:30 wake succeeded rev=3 mode autonomous-delivery",
          "10:00:31 history marks the scheduled continuation: true",
        ],
        latestRunId: target,
        prompt: "Run npm test.",
      };
      change(capture);
      writeFileSync(join(root, "before.json"), JSON.stringify(capture.before));
      writeFileSync(join(root, "after.json"), JSON.stringify(capture.after));
      writeFileSync(join(root, "wake-answer.txt"), "npm test passed.");
      mkdirSync(join(root, "npm-logs"));
      npmRuns.forEach(({ title, at = "2026-01-01T10_00_10_000Z", cwd = "/repo", exit = 0 }, n) => {
        writeFileSync(
          join(root, "npm-logs", `${at.slice(0, -2)}${String(n)}Z-debug-0.log`),
          `1 verbose title ${title}\n2 verbose cwd ${cwd}\n3 verbose exit ${String(exit)}\n`,
        );
      });
      scheduled({
        root,
        repo: "/repo",
        runId: "run-00000001",
        driverExit: 0,
        log: capture.log.join("\n"),
        history: {
          task: { id: taskId, latestRunId: capture.latestRunId },
          messages: [
            { role: "user", taskType: "scheduled-continuation", content: capture.prompt },
            { role: "assistant", content: "npm test passed." },
          ],
        },
        lines: events,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("accepts one npm test run inside the wake, however npm spells it", async () => {
    for (const title of ["npm test", "npm t", "npm tst", "npm run test", "npm test a b"]) {
      await expect(judge([{ title }, { title: "npm run lint" }]), title).resolves.toBeUndefined();
    }
  });

  it("counts every spelling of a test run before the wake", async () => {
    const at = "2026-01-01T09_00_00_000Z";
    for (const title of [
      "npm t",
      "npm te",
      "npm tes",
      "npm tst",
      "npm run test",
      "npm run-script test",
      "npm rum test",
      "npm urn test",
      "npm it",
      "npm sit",
      "npm ts",
      "npm install-t",
      "npm install-te",
      "npm install-tes",
      "npm installT",
      "npm installCiT",
      "npm runScript test",
      "npm run- test",
      "npm install-ci",
      "npm install-ci-t",
      "npm clean-install-t",
      "npm run-s test",
      "npm ur test",
      "npm test a b",
    ]) {
      await expect(judge([{ title: "npm test" }, { title, at }]), title).rejects.toThrow("count");
    }
  });

  it("rejects a missing, untimely, foreign or failed test run", async () => {
    await expect(judge([])).rejects.toThrow("count");
    for (const at of ["2026-01-01T10_00_00_000Z", "2026-01-01T10_00_40_000Z"]) {
      await expect(judge([{ title: "npm test", at }])).rejects.toThrow("test timing");
    }
    await expect(judge([{ title: "npm test", cwd: "/other" }])).rejects.toThrow("project test");
    await expect(judge([{ title: "npm test", exit: 1 }])).rejects.toThrow("project test");
  });

  it("rejects a wake that was early, late in order, in another mode or without a peer", async () => {
    const runs = [{ title: "npm test" }];
    // The product logs a wake before its due time as a lag of zero.
    for (const dueLagMs of [0, -1, undefined]) {
      await expect(judge(runs, lines({ dueLagMs }))).rejects.toThrow("early wake");
    }
    await expect(judge(runs, lines({ mode: "governed-assist" }))).rejects.toThrow("wake state");
    await expect(judge(runs, lines({}, { firedCount: 2 }))).rejects.toThrow("wake state");
    await expect(judge(runs, lines({ ts: "2026-01-01T09:59:59.000Z" }))).rejects.toThrow(
      "wake time",
    );
    await expect(judge(runs, lines({}, { ts: "2026-01-01T10:00:00.500Z" }))).rejects.toThrow(
      "wake time",
    );
    await expect(judge(runs, lines().slice(0, 2))).rejects.toThrow("peer run");
    const unclean: [string, (capture: Capture) => void][] = [
      ["wake prompt", (c): void => void (c.prompt = "Run lint.")],
      ["wake visibility", (c): void => void c.log.pop()],
      ["task match", (c): void => void (c.after.taskId = "task-2")],
      ["schedule match", (c): void => void Object.assign(c.after.schedules[0] ?? {}, { id: "s2" })],
      [
        "schedule start",
        (c): void => void Object.assign(c.before.schedules[0] ?? {}, { runCount: 1 }),
      ],
      [
        "schedule done",
        (c): void => void Object.assign(c.after.schedules[0] ?? {}, { runCount: 2 }),
      ],
      ["continuation run", (c): void => void (c.latestRunId = "run-00000009")],
      ["wake result", (c): void => void c.log.splice(2, 1)],
      [
        "history marker",
        (c): void =>
          void (c.log[3] = "history marks the scheduled continuation: true (unconfirmed)"),
      ],
    ];
    for (const [reason, change] of unclean) {
      await expect(judge(runs, lines(), change), reason).rejects.toThrow(reason);
    }
  });
});

describe("LAB-0007 isolated command result", () => {
  it("rejects every unclean result under full attestation", () => {
    const clean = {
      exitCode: 0,
      signal: null,
      timedOut: false,
      truncated: false,
      outputRedacted: false,
      stdout: "checked\n",
      attestation: { networkEnforced: true, filesystemEnforced: true },
    };
    for (const change of [{ exitCode: 1 }, { signal: "SIGKILL" }, { timedOut: true }]) {
      expect(() => requireIsolatedResult({ ...clean, ...change })).toThrow("command exit");
    }
    for (const change of [{ truncated: true }, { outputRedacted: true }]) {
      expect(() => requireIsolatedResult({ ...clean, ...change })).toThrow("command output");
    }
  });
});
