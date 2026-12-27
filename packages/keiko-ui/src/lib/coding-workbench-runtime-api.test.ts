import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "./client-diagnostics";
import { genericDescriptionArtifact } from "../app/components/desktop/widgets/coding-workbench/_workbenchDescriptionStatusTestSupport";
import {
  answerCodingWorkbenchRuntimeQuestion,
  codingWorkbenchFailureStatus,
  codingWorkbenchRuntimeActionError,
  codingWorkbenchRuntimeApiError,
  decideCodingWorkbenchRuntimeApproval,
  getCodingWorkbenchRuntimeReadiness,
  getCodingWorkbenchRuntimeDescriptionDraft,
  getCodingWorkbenchRuntimeSnapshot,
  getCodingWorkbenchRuntimeStatus,
  listCodingWorkbenchRuntimeQuestions,
  newCodingWorkbenchRuntimeRequestId,
  parseCodingWorkbenchRuntimeEvent,
  retryCodingWorkbenchRuntime,
  revertCodingWorkbenchRuntime,
  resumeCodingWorkbenchRuntime,
  startCodingWorkbenchRuntime,
  stopCodingWorkbenchRuntime,
  submitCodingWorkbenchRuntimeFollowUp,
  takeOverCodingWorkbenchRuntime,
} from "./coding-workbench-runtime-api";

const EXPECTED_ROOT = "/work/displayed-repository";

const UPDATED_AT = "2026-07-13T12:00:00.000Z";

// Keep start replay assertions scoped to their owning transport; browser renewal is tested separately.
vi.mock("./browser-approval-client", () => ({
  createLocalBrowserApprovalClient: vi
    .fn()
    .mockReturnValue({ restore: vi.fn().mockResolvedValue(false) }),
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function snapshot(): Record<string, unknown> {
  return {
    schemaVersion: "1",
    state: "awaiting-approval",
    revision: 3,
    updatedAt: UPDATED_AT,
    runId: "run-1",
    pendingPermission: {
      requestId: "permission-1",
      kind: "delivery-substrate",
      actionClass: "delivery-substrate",
      reasonCode: "approval-required",
      actionKind: "push",
      scopeLabel: "workspace-scope",
      risk: "high",
      policyReason: "approval-required",
      expiresAt: "2026-07-13T12:05:00.000Z",
    },
  };
}

describe("Coding Workbench runtime API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetClientDiagnosticWriter();
  });

  it.each(["start", "retry"] as const)(
    "admits exactly one %s when readiness completes beyond the old browser deadline",
    async (call) => {
      vi.useFakeTimers();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((delay): AbortSignal => {
        const deadline = new AbortController();
        setTimeout(
          () => deadline.abort(new DOMException("Deadline expired", "TimeoutError")),
          delay,
        );
        return deadline.signal;
      });
      try {
        const admitted = vi.fn(() => jsonResponse(snapshot()));
        const fetchMock = vi.fn(async (_path: string, init: RequestInit): Promise<Response> => {
          await new Promise<void>((ready) => setTimeout(ready, 180_001));
          init.signal?.throwIfAborted();
          return admitted();
        });
        vi.stubGlobal("fetch", fetchMock);
        const request = {
          requestId: "slow-readiness",
          requestedMode: "supervised-coding",
          taskIntent: "verify readiness",
          expectedWorkspace: { root: EXPECTED_ROOT },
        } as const;
        const response =
          call === "start"
            ? startCodingWorkbenchRuntime(request)
            : retryCodingWorkbenchRuntime("previous-run", request);
        const result = response.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(180_001);
        await expect(result).resolves.toMatchObject({ runId: "run-1" });
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(admitted).toHaveBeenCalledOnce();
      } finally {
        timeout.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("repairs a restarted app session and retries only a start rejected before its body was read", async () => {
    const reports: { message: string; meta: unknown }[] = [];
    setClientDiagnosticWriter((message, meta) => {
      reports.push({ message, meta });
    });
    const denied = jsonResponse(
      {
        error: {
          code: "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
          message: "Runtime request was rejected.",
        },
        preBodySessionDenied: true,
      },
      403,
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(denied)
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse(snapshot()));
    vi.stubGlobal("fetch", fetchMock);
    const input = {
      requestId: "start-after-restart",
      taskIntent: "add a bounded test",
      requestedMode: "supervised-coding",
      expectedWorkspace: { root: EXPECTED_ROOT },
    } as const;

    await expect(startCodingWorkbenchRuntime(input)).resolves.toMatchObject({ runId: "run-1" });

    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls.map(([path]) => path)).toEqual([
      "/api/coding-workbench/runtime/runs",
      "/api/coding-workbench/app-session/local-session",
      "/api/coding-workbench/runtime/runs",
    ]);
    expect(calls[2]?.[1].body).toBe(calls[0]?.[1].body);
    const deniedId = new Headers(calls[0]?.[1].headers).get("X-Keiko-Correlation-Id");
    expect(new Headers(calls[2]?.[1].headers).get("X-Keiko-Correlation-Id")).toBe(deniedId);
    expect(reports).toEqual([
      {
        message: "[keiko] coding start session repair: replayed",
        meta: {
          correlationId: deniedId,
          sessionRepairReport: {
            outcome: "replayed",
            repairCorrelationId: expect.any(String),
          },
        },
      },
    ]);
  });

  it("replays a start the ingress refused before any handler ran exactly once after repair", async () => {
    const denied = jsonResponse(
      {
        error: {
          code: "BROWSER_SESSION_REQUIRED",
          message: "Connect a browser to use this route.",
        },
        preBodySessionDenied: true,
      },
      401,
    );
    const fetchMock = vi.fn((path: string) =>
      Promise.resolve(
        path === "/api/coding-workbench/runtime/runs"
          ? fetchMock.mock.calls.filter(([called]) => called === path).length === 1
            ? denied
            : jsonResponse(snapshot())
          : jsonResponse({}),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      startCodingWorkbenchRuntime({
        requestId: "start-after-ingress-refusal",
        taskIntent: "add a bounded test",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
      }),
    ).resolves.toMatchObject({ runId: "run-1" });

    const starts = (fetchMock.mock.calls as unknown as [string, RequestInit][]).filter(
      ([path]) => path === "/api/coding-workbench/runtime/runs",
    );
    expect(starts).toHaveLength(2);
    expect(starts[1]?.[1].body).toBe(starts[0]?.[1].body);
    expect(new Headers(starts[1]?.[1].headers).get("X-Keiko-Correlation-Id")).toBe(
      new Headers(starts[0]?.[1].headers).get("X-Keiko-Correlation-Id"),
    );
  });

  // #4673: Start owns the repair of its marked ingress refusal; the shared client never repairs it
  // first, so a successful repair is followed by exactly one replay and a failed one by none.
  it.each([
    { outcome: "a successful", repairStatus: 200, replays: 1 },
    { outcome: "a failed", repairStatus: 503, replays: 0 },
  ])(
    "repairs a marked ingress refusal once after $outcome repair",
    async ({ repairStatus, replays }) => {
      const runsPath = "/api/coding-workbench/runtime/runs";
      const repairPath = "/api/coding-workbench/app-session/local-session";
      const fetchMock = vi.fn((path: string) => {
        if (path === repairPath) return Promise.resolve(jsonResponse({}, repairStatus));
        const first = fetchMock.mock.calls.filter(([called]) => called === runsPath).length === 1;
        return Promise.resolve(
          first
            ? jsonResponse(
                {
                  error: { code: "BROWSER_SESSION_REQUIRED", message: "Connect a browser." },
                  preBodySessionDenied: true,
                },
                401,
              )
            : jsonResponse(snapshot()),
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const started = startCodingWorkbenchRuntime({
        requestId: `start-one-repair-${String(repairStatus)}`,
        taskIntent: "add a bounded test",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
      });
      if (replays === 1) await expect(started).resolves.toMatchObject({ runId: "run-1" });
      else await expect(started).rejects.toMatchObject({ status: 401 });

      const paths = fetchMock.mock.calls.map(([path]) => path);
      expect(paths.filter((path) => path === repairPath)).toHaveLength(1);
      expect(paths.filter((path) => path === runsPath)).toHaveLength(1 + replays);
    },
  );

  it("never replays a start refused by the ingress without its pre-body marker", async () => {
    const fetchMock = vi.fn((path: string) =>
      Promise.resolve(
        path === "/api/coding-workbench/runtime/runs"
          ? jsonResponse(
              { error: { code: "BROWSER_SESSION_REQUIRED", message: "Connect a browser." } },
              401,
            )
          : jsonResponse({}),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      startCodingWorkbenchRuntime({
        requestId: "unmarked-ingress-refusal",
        taskIntent: "implement",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
      }),
    ).rejects.toMatchObject({ status: 401 });
    expect(
      fetchMock.mock.calls.filter(([path]) => path === "/api/coding-workbench/runtime/runs"),
    ).toHaveLength(1);
  });

  it("does not replay a start refused after the server read its body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
            message: "Runtime request was rejected.",
          },
        },
        403,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      startCodingWorkbenchRuntime({
        requestId: "post-body-refusal",
        taskIntent: "implement",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing marker", undefined, 403, "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED"],
    ["false marker", false, 403, "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED"],
    ["string marker", "true", 403, "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED"],
    ["numeric marker", 1, 403, "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED"],
    ["wrong status", true, 409, "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED"],
    ["wrong code", true, 403, "CODING_RUNTIME_INVALID_INTENT"],
  ] as const)("never replays a start with %s", async (_case, marker, status, code) => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          error: { code, message: "Runtime request was rejected." },
          ...(marker === undefined ? {} : { preBodySessionDenied: marker }),
        },
        status,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      startCodingWorkbenchRuntime({
        requestId: "non-replayable-start",
        taskIntent: "implement",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
      }),
    ).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a failed session repair without replaying the start", async () => {
    const reports: { message: string; meta: unknown }[] = [];
    setClientDiagnosticWriter((message, meta) => reports.push({ message, meta }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
              message: "Runtime request was rejected.",
            },
            preBodySessionDenied: true,
          },
          403,
        ),
      )
      .mockResolvedValueOnce(jsonResponse({}, 503));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      startCodingWorkbenchRuntime({
        requestId: "repair-failed-start",
        taskIntent: "implement",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reports).toContainEqual({
      message: "[keiko] coding start session repair: repair-failed",
      meta: expect.objectContaining({
        sessionRepairReport: expect.objectContaining({
          outcome: "repair-failed",
          errorKind: "unavailable",
        }),
      }),
    });
  });

  it("reports a failed replay without attempting a third start", async () => {
    const reports: { message: string; meta: unknown }[] = [];
    setClientDiagnosticWriter((message, meta) => reports.push({ message, meta }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
              message: "Runtime request was rejected.",
            },
            preBodySessionDenied: true,
          },
          403,
        ),
      )
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: "UNAVAILABLE", message: "Unavailable" } }, 503),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      startCodingWorkbenchRuntime({
        requestId: "replay-failed-start",
        taskIntent: "implement",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(reports).toContainEqual({
      message: "[keiko] coding start session repair: replay-failed",
      meta: expect.objectContaining({
        sessionRepairReport: expect.objectContaining({
          outcome: "replay-failed",
          errorKind: "unavailable",
        }),
      }),
    });
  });

  it("preserves a closed issue refusal from the mounted error envelope without retrying as generic", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          error: { code: "CODING_RUNTIME_INVALID_INTENT", message: "Issue binding refused" },
          issueBindingFailure: "repository-mismatch",
        },
        409,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    let failure: unknown;
    try {
      await startCodingWorkbenchRuntime({
        requestId: "issue-start",
        taskIntent: "implement",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
        issueRef: "#42",
        expectedIssueBindingDigest: "a".repeat(64),
      });
    } catch (error) {
      failure = error;
    }
    expect(codingWorkbenchRuntimeApiError(failure)).toMatchObject({
      code: "CODING_RUNTIME_INVALID_INTENT",
      issueBindingFailure: "repository-mismatch",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toMatchObject({
      issueRef: "#42",
      expectedIssueBindingDigest: "a".repeat(64),
    });
  });

  // #3603: a start refused because the chosen model's window cannot hold a coding run's prompt
  // keeps that closed reason; a reason outside the vocabulary never reaches the Workbench.
  it.each([
    ["model-context-window-insufficient", "model-context-window-insufficient"],
    ["model-verification-pending", "model-verification-pending"],
    ["<script>alert(1)</script>", undefined],
    [42, undefined],
  ] as const)("reads the model refusal reason %s from a refused start", async (sent, kept) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          {
            error: {
              code: "CODING_RUNTIME_MODEL_UNAVAILABLE",
              message: "Runtime request was rejected.",
            },
            modelRefusalReason: sent,
          },
          409,
        ),
      ),
    );
    let failure: unknown;
    try {
      await startCodingWorkbenchRuntime({
        requestId: "model-start",
        taskIntent: "implement",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
      });
    } catch (error) {
      failure = error;
    }
    const projected = codingWorkbenchRuntimeApiError(failure);
    expect(projected.code).toBe("CODING_RUNTIME_MODEL_UNAVAILABLE");
    expect(projected.modelRefusalReason).toBe(kept);
    if (kept === undefined) expect(projected).not.toHaveProperty("modelRefusalReason");
  });

  it.each([
    ["ACTIVE_RUN_CONFLICT", "runtime-slot-held", "runtime-slot-held"],
    ["ACTIVE_RUN_CONFLICT", "unknown", undefined],
    ["ACTIVE_RUN_CONFLICT", ["run-starting"], undefined],
    ["MODEL_UNAVAILABLE", "run-starting", undefined],
  ] as const)(
    "keeps only a known cause for a refused Retry (%s, %s)",
    async (reason, sent, kept) => {
      const code = `CODING_RUNTIME_${reason}`;
      const response = jsonResponse({ error: { code, message: "Refused" }, slotHold: sent }, 409);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      const failed = await retryCodingWorkbenchRuntime("previous-run", {
        requestId: "retry-held",
        taskIntent: "retry the task",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
      }).catch(codingWorkbenchRuntimeApiError);
      expect(failed).toMatchObject({ code });
      if (kept === undefined) expect(failed).not.toHaveProperty("slotHold");
      else expect(failed).toMatchObject({ slotHold: kept });
    },
  );

  it.each([
    ["files-changed", "files-changed"],
    ["not-possible", "not-possible"],
    ["a-file-path", undefined],
  ] as const)("keeps only a known reason for a refused undo (%s)", async (sent, kept) => {
    const code = "CODING_RUNTIME_INVALID_INTENT";
    const response = jsonResponse(
      { error: { code, message: "Refused" }, revertRefusalReason: sent },
      400,
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const failed = await revertCodingWorkbenchRuntime("run-1", {
      requestId: "revert-refused",
      expectedRevision: 1,
      action: "undo",
    }).catch(codingWorkbenchRuntimeApiError);
    expect(failed).toMatchObject({ code });
    if (kept === undefined) expect(failed).not.toHaveProperty("revertRefusalReason");
    else expect(failed).toMatchObject({ revertRefusalReason: kept });
  });

  it.each([
    ["UNPROTECTED_CHOICE_REQUIRED", "blocked", "blocked"],
    ["UNPROTECTED_CHOICE_REQUIRED", "unanswered", "unanswered"],
    ["UNPROTECTED_CHOICE_REQUIRED", "allowed", undefined],
    ["UNPROTECTED_CHOICE_REQUIRED", ["blocked"], undefined],
    ["ACTIVE_RUN_CONFLICT", "blocked", undefined],
  ] as const)("asks only for a known reason (%s, %s)", async (reason, sent, kept) => {
    const code = `CODING_RUNTIME_${reason}`;
    const response = jsonResponse(
      { error: { code, message: "Refused" }, unprotectedReason: sent },
      409,
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const failed = await retryCodingWorkbenchRuntime("previous-run", {
      requestId: "retry-asked",
      taskIntent: "retry the task",
      requestedMode: "supervised-coding",
      expectedWorkspace: { root: EXPECTED_ROOT },
    }).catch(codingWorkbenchRuntimeApiError);
    expect(failed).toMatchObject({ code });
    if (kept === undefined) expect(failed).not.toHaveProperty("unprotectedReason");
    else expect(failed).toMatchObject({ unprotectedReason: kept });
  });

  it.each([
    ["requestedMode", "requestedMode"],
    ["mcpServers", undefined],
    [42, undefined],
  ] as const)("keeps only a known widened field %s from a refused Retry", async (sent, kept) => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: "CODING_RUNTIME_RETRY_SELECTION_WIDENED",
            message: "Runtime request was rejected.",
          },
          widenedSelectionField: sent,
        },
        409,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    let failure: unknown;
    try {
      await retryCodingWorkbenchRuntime("previous-run", {
        requestId: "retry-needs-narrower-mode",
        taskIntent: "retry the task",
        requestedMode: "autonomous-delivery",
        expectedWorkspace: { root: EXPECTED_ROOT },
      });
    } catch (error) {
      failure = error;
    }
    const projected = codingWorkbenchRuntimeApiError(failure);
    expect(projected.code).toBe("CODING_RUNTIME_RETRY_SELECTION_WIDENED");
    if (kept === undefined) {
      expect(projected).not.toHaveProperty("widenedSelectionField");
    } else {
      expect(projected.widenedSelectionField).toBe(kept);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads only the server-owned readiness projection and rejects a forged effective mode", async () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "supervised-coding",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified",
      selectableAgents: ["build", "plan"],
    };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(readiness));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getCodingWorkbenchRuntimeReadiness("supervised-coding")).resolves.toEqual(
      readiness,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding",
      expect.objectContaining({
        cache: "no-store",
        headers: expect.objectContaining({ Accept: "application/json" }),
      }),
    );

    fetchMock.mockResolvedValueOnce(jsonResponse(readiness));
    await getCodingWorkbenchRuntimeReadiness("supervised-coding", undefined, true);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/readiness?requestedMode=supervised-coding&opened=1",
      expect.anything(),
    );

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ...readiness, effectiveMode: "supervised-coding" }),
    );
    await expect(getCodingWorkbenchRuntimeReadiness("supervised-coding")).rejects.toMatchObject({
      code: "CONTRACT_VALIDATION_FAILED",
      status: 502,
    });
  });

  it("refuses a readiness projection that advertises an unknown, duplicated or missing agent list", async () => {
    const readiness = {
      schemaVersion: "1",
      requestedMode: "supervised-coding",
      deploymentCeiling: "governed-assist",
      effectiveMode: "governed-assist",
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified",
    };
    for (const selectableAgents of [
      undefined,
      [],
      ["plan"],
      ["build", "general"],
      ["build", "build"],
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(jsonResponse({ ...readiness, selectableAgents })),
      );
      await expect(
        getCodingWorkbenchRuntimeReadiness("supervised-coding"),
        `list ${JSON.stringify(selectableAgents)}`,
      ).rejects.toMatchObject({ code: "CONTRACT_VALIDATION_FAILED", status: 502 });
    }
  });

  it("posts the selected primary agent with a follow-up and with a start", async () => {
    // A fresh Response per call: the body of a Response is single-use.
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(snapshot())));
    vi.stubGlobal("fetch", fetchMock);

    await submitCodingWorkbenchRuntimeFollowUp("run-1", {
      requestId: "request-3",
      expectedRevision: 4,
      taskIntent: "outline the change",
      agent: "plan",
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/runs/run-1/follow-up",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          requestId: "request-3",
          expectedRevision: 4,
          taskIntent: "outline the change",
          agent: "plan",
        }),
      }),
    );

    await startCodingWorkbenchRuntime({
      requestId: "request-4",
      taskIntent: "outline the change",
      requestedMode: "governed-assist",
      expectedWorkspace: { root: EXPECTED_ROOT },
      runtimePreference: "managed-gateway",
      projectMemory: { enabled: true },
      agent: "plan",
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/runs",
      expect.objectContaining({
        body: expect.stringContaining('"agent":"plan"'),
      }),
    );
  });

  it("posts a revision-bound approval to an encoded run route with CSRF protection", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(snapshot()));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      decideCodingWorkbenchRuntimeApproval("run 1/alpha", {
        requestId: "permission-1",
        expectedRevision: 3,
        decision: "approved",
      }),
    ).resolves.toMatchObject({ state: "awaiting-approval", revision: 3 });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/coding-workbench/runtime/runs/run%201%2Falpha/approvals",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          requestId: "permission-1",
          expectedRevision: 3,
          decision: "approved",
        }),
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-Keiko-CSRF": "1",
        }),
      }),
    );
  });

  it("rejects malformed stream payloads without including stream content in the client error", () => {
    const hostileEvent = '{"prompt":"customer task private content"}';

    expect(() => parseCodingWorkbenchRuntimeEvent(hostileEvent)).toThrow(ApiError);
    try {
      parseCodingWorkbenchRuntimeEvent(hostileEvent);
    } catch (error) {
      expect(error).toMatchObject({ code: "CONTRACT_VALIDATION_FAILED", status: 502 });
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain("customer task private content");
    }
  });
});

describe("Coding Workbench runtime API error mapping", () => {
  it("maps transport-level ApiErrors with a retryability verdict", () => {
    expect(
      codingWorkbenchRuntimeApiError(new ApiError("RUNTIME_TIMEOUT", "timed out", 408)),
    ).toEqual({ code: "RUNTIME_TIMEOUT", message: "timed out", retryable: true });
    expect(codingWorkbenchRuntimeApiError(new ApiError("RUN_NOT_FOUND", "missing", 404))).toEqual({
      code: "RUN_NOT_FOUND",
      message: "missing",
      retryable: false,
    });
  });

  it("maps unknown failures to a retryable client error without leaking values", () => {
    expect(codingWorkbenchRuntimeApiError("hostile string")).toEqual({
      code: "CODING_RUNTIME_CLIENT_ERROR",
      message: "The runtime request failed.",
      retryable: true,
    });
    expect(codingWorkbenchRuntimeApiError(new Error("socket closed")).message).toBe(
      "socket closed",
    );
  });

  it("derives the resource failure status from the error code", () => {
    expect(
      codingWorkbenchFailureStatus({ code: "RUNTIME_UNAVAILABLE", message: "", retryable: false }),
    ).toBe("unavailable");
    expect(
      codingWorkbenchFailureStatus({ code: "BAD_REQUEST", message: "", retryable: false }),
    ).toBe("error");
  });

  it("issues unique request ids and a conflict-coded action error", () => {
    const first = newCodingWorkbenchRuntimeRequestId();
    const second = newCodingWorkbenchRuntimeRequestId();
    expect(first).not.toBe(second);
    expect(first.length).toBeGreaterThan(0);

    const error = codingWorkbenchRuntimeActionError("not ready");
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE", status: 409 });
  });
});

describe("Coding Workbench runtime API endpoints", () => {
  function stubFetch(body: unknown): ReturnType<typeof vi.fn> {
    // A fresh Response per call: the body of a Response is single-use.
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(body)));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  // #2478: the question list rides the authenticated channel payload; the client validator
  // accepts both session facets and rejects anything that is not the channel shape.
  it("lists questions as the channel payload and contract-validates it", async () => {
    const fetchMock = stubFetch({ session: "unpaired", questions: [] });
    await expect(
      listCodingWorkbenchRuntimeQuestions("run-1", { requestId: "req-1", expectedRevision: 3 }),
    ).resolves.toEqual({ session: "unpaired", questions: [] });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/runs/run-1/questions",
      expect.objectContaining({ method: "POST" }),
    );

    stubFetch({ questions: [] });
    await expect(
      listCodingWorkbenchRuntimeQuestions("run-1", { requestId: "req-2", expectedRevision: 3 }),
    ).rejects.toMatchObject({ code: "CONTRACT_VALIDATION_FAILED" });
  });

  it("reads the global status and a run-scoped snapshot from their routes", async () => {
    const fetchMock = stubFetch(snapshot());
    await expect(getCodingWorkbenchRuntimeStatus()).resolves.toMatchObject({ runId: "run-1" });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/status",
      expect.objectContaining({ cache: "no-store" }),
    );

    await expect(getCodingWorkbenchRuntimeSnapshot("run-1")).resolves.toMatchObject({
      revision: 3,
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/runs/run-1",
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("posts lifecycle mutations to their run-scoped routes", async () => {
    const fetchMock = stubFetch(snapshot());

    await startCodingWorkbenchRuntime({
      requestId: "request-1",
      taskIntent: "add a test",
      requestedMode: "governed-assist",
      expectedWorkspace: { root: EXPECTED_ROOT },
      runtimePreference: "managed-gateway",
      projectMemory: { enabled: true },
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/runs",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          requestId: "request-1",
          taskIntent: "add a test",
          requestedMode: "governed-assist",
          expectedWorkspace: { root: EXPECTED_ROOT },
          runtimePreference: "managed-gateway",
          projectMemory: { enabled: true },
        }),
      }),
    );

    await stopCodingWorkbenchRuntime("run-1", { requestId: "run-1" });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/runs/run-1/stop",
      expect.objectContaining({ method: "POST" }),
    );

    await resumeCodingWorkbenchRuntime("run-1", {
      requestId: "run-1",
      requestedMode: "supervised-coding",
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/runs/run-1/resume",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          requestId: "run-1",
          requestedMode: "supervised-coding",
        }),
      }),
    );

    await takeOverCodingWorkbenchRuntime("run-1", { requestId: "run-1" });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/runs/run-1/takeover",
      expect.objectContaining({ method: "POST" }),
    );

    await retryCodingWorkbenchRuntime("run-1", {
      requestId: "request-2",
      taskIntent: "retry the task",
      requestedMode: "governed-assist",
      expectedWorkspace: { root: EXPECTED_ROOT },
      runtimePreference: "managed-gateway",
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/runs/run-1/retry",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("reads the exact generic description proposal from the run-scoped review route", async () => {
    const response = {
      outcome: "draft",
      draft: {
        schemaVersion: "1",
        proposalId: "proposal-1",
        expiresAt: "2026-09-05T18:00:00.000Z",
        artifact: genericDescriptionArtifact(),
      },
    };
    const fetchMock = stubFetch(response);
    await expect(
      getCodingWorkbenchRuntimeDescriptionDraft(
        "run/1",
        "proposal-1",
        "b".repeat(64),
        "c".repeat(64),
      ),
    ).resolves.toEqual(response);
    expect(fetchMock).toHaveBeenLastCalledWith(
      `/api/coding-workbench/runtime/runs/run%2F1/description-draft?proposalId=proposal-1&snapshotDigest=${"b".repeat(64)}`,
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("rejects a truncated generic description artifact before displaying it", async () => {
    stubFetch({
      outcome: "draft",
      draft: {
        schemaVersion: "1",
        proposalId: "proposal-1",
        expiresAt: "2026-09-05T18:00:00.000Z",
        artifact: { markdown: "## Unbound draft" },
      },
    });
    await expect(
      getCodingWorkbenchRuntimeDescriptionDraft(
        "run-1",
        "proposal-1",
        "b".repeat(64),
        "c".repeat(64),
      ),
    ).rejects.toMatchObject({ code: "CONTRACT_VALIDATION_FAILED", status: 502 });
  });

  it("rejects a generic draft whose artifact digest differs from the durable status", async () => {
    stubFetch({
      outcome: "draft",
      draft: {
        schemaVersion: "1",
        proposalId: "proposal-1",
        expiresAt: "2026-09-05T18:00:00.000Z",
        artifact: genericDescriptionArtifact(),
      },
    });
    await expect(
      getCodingWorkbenchRuntimeDescriptionDraft(
        "run-1",
        "proposal-1",
        "b".repeat(64),
        "d".repeat(64),
      ),
    ).rejects.toMatchObject({ code: "CONTRACT_VALIDATION_FAILED", status: 502 });
  });

  // Epic #3384 defect A: the answer body's field is `questionId`, the single name every layer
  // (contract, server coordinator, UI) now speaks for it -- posted verbatim, not translated from
  // some other local field name, since answerCodingWorkbenchRuntimeQuestion's input type is
  // imported directly from keiko-contracts rather than a second, locally-declared shape.
  it("posts a question answer with the requestId/expectedRevision/questionId/answers contract shape", async () => {
    const fetchMock = stubFetch(snapshot());
    await answerCodingWorkbenchRuntimeQuestion("run-1", {
      requestId: "req-1",
      expectedRevision: 3,
      questionId: "que_1",
      answers: [["Continue"]],
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/runtime/runs/run-1/questions/answer",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          requestId: "req-1",
          expectedRevision: 3,
          questionId: "que_1",
          answers: [["Continue"]],
        }),
      }),
    );
  });

  it("rejects a non-JSON stream payload with a stream-invalid contract error", () => {
    expect(() => parseCodingWorkbenchRuntimeEvent("not json")).toThrowError(
      expect.objectContaining({ code: "CODING_RUNTIME_STREAM_INVALID", status: 502 }),
    );
  });
});

describe("Coding Workbench slot on the calls that name no run (2026-12-12)", () => {
  const slotOf = (init: RequestInit | undefined): string | null =>
    new Headers(init?.headers).get(WORKBENCH_SLOT_HEADER);

  it("names a further Workbench on the start and its replay, never in the path", async () => {
    const denied = jsonResponse(
      {
        error: {
          code: "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
          message: "Runtime request was rejected.",
        },
        preBodySessionDenied: true,
      },
      403,
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(denied)
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse(snapshot()));
    vi.stubGlobal("fetch", fetchMock);
    const input = {
      requestId: "start-in-slot-3",
      taskIntent: "add a bounded test",
      requestedMode: "supervised-coding",
      expectedWorkspace: { root: EXPECTED_ROOT },
    } as const;

    await startCodingWorkbenchRuntime(input, undefined, 3);

    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls.map(([path]) => path)).toEqual([
      "/api/coding-workbench/runtime/runs",
      "/api/coding-workbench/app-session/local-session",
      "/api/coding-workbench/runtime/runs",
    ]);
    expect(calls.map(([, init]) => slotOf(init))).toEqual(["3", null, "3"]);
  });

  it("names the slot on the status read and leaves the first Workbench's read unchanged", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(snapshot())));
    vi.stubGlobal("fetch", fetchMock);
    await getCodingWorkbenchRuntimeStatus(2);
    await getCodingWorkbenchRuntimeStatus();
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([path]) => path)).toEqual([
      "/api/coding-workbench/runtime/status",
      "/api/coding-workbench/runtime/status",
    ]);
    expect(calls.map(([, init]) => slotOf(init))).toEqual(["2", null]);
  });
});
