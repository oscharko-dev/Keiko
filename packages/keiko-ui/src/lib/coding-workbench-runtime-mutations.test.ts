import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import {
  createInitialCodingWorkbenchRuntimeState,
  type CodingWorkbenchRuntimeState,
} from "./coding-workbench-live-state";
import {
  createApprovalMutation,
  createFollowUpMutation,
  createLifecycleMutation,
  createRecoveryAcknowledgementMutation,
  createResearchRevokeMutation,
  createRetryMutation,
  createRunBoundMutation,
  createStartMutation,
  mutationResultMatchesCurrentTruth,
  type CodingWorkbenchMutationCommand,
} from "./coding-workbench-runtime-mutations";

const RETRY_CONTEXT = { projectMemoryEnabled: true } as const;

const EXPECTED_ROOT = "/work/displayed-repository";

const apiMocks = vi.hoisted(() => ({
  startCodingWorkbenchRuntime: vi.fn(),
  decideCodingWorkbenchRuntimeApproval: vi.fn(),
  stopCodingWorkbenchRuntime: vi.fn(),
  takeOverCodingWorkbenchRuntime: vi.fn(),
  retryCodingWorkbenchRuntime: vi.fn(),
  acknowledgeCodingWorkbenchRuntimeRecovery: vi.fn(),
  pauseCodingWorkbenchRuntime: vi.fn(),
  resumeCodingWorkbenchRuntime: vi.fn(),
  submitCodingWorkbenchRuntimeFollowUp: vi.fn(),
  revokeCodingWorkbenchRuntimeResearchGrant: vi.fn(),
}));

vi.mock("./coding-workbench-runtime-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./coding-workbench-runtime-api")>()),
  ...apiMocks,
}));

const workspaceMocks = vi.hoisted(() => ({ getActiveTaskWorkspace: vi.fn() }));

vi.mock("./task-workspace-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./task-workspace-api")>()),
  ...workspaceMocks,
}));

const UPDATED_AT = "2026-07-13T12:00:00.000Z";

// The queue's preemption signal: every command must hand it to the API call it makes (#4109).
const SIGNAL = new AbortController().signal;

function snapshot(
  overrides: Partial<CodingWorkbenchRuntimeSnapshot> = {},
): CodingWorkbenchRuntimeSnapshot {
  return {
    schemaVersion: "1",
    state: "running",
    revision: 4,
    updatedAt: UPDATED_AT,
    runId: "run-1",
    // The server states every run's allowed mode (#4698); the broadest leaves the composer's own.
    allowedMode: "autonomous-delivery",
    ...overrides,
  } as CodingWorkbenchRuntimeSnapshot;
}

function stateWithRun(
  run: CodingWorkbenchRuntimeSnapshot | null,
  overrides: Partial<CodingWorkbenchRuntimeState> = {},
): CodingWorkbenchRuntimeState {
  return {
    ...createInitialCodingWorkbenchRuntimeState(),
    run: { status: "ready", value: run, error: null },
    ...overrides,
  };
}

beforeEach(() => {
  for (const mock of Object.values(apiMocks)) mock.mockReset().mockResolvedValue(snapshot());
});

describe("mutationResultMatchesCurrentTruth", () => {
  function command(
    overrides: Partial<CodingWorkbenchMutationCommand>,
  ): CodingWorkbenchMutationCommand {
    return {
      requestId: "request-1",
      mayInstallNewRun: false,
      run: () => Promise.resolve(snapshot()),
      ...overrides,
    };
  }

  it("only installs unbound results when the command may install a new run", () => {
    expect(
      mutationResultMatchesCurrentTruth(command({ mayInstallNewRun: true }), null, snapshot()),
    ).toBe(true);
    expect(
      mutationResultMatchesCurrentTruth(command({ mayInstallNewRun: false }), null, snapshot()),
    ).toBe(false);
  });

  it("rejects results when the live truth moved away from the expected revision", () => {
    const bound = command({ expected: { runId: "run-1", revision: 4 } });
    expect(mutationResultMatchesCurrentTruth(bound, snapshot({ revision: 5 }), snapshot())).toBe(
      false,
    );
    expect(mutationResultMatchesCurrentTruth(bound, snapshot({ runId: "run-2" }), snapshot())).toBe(
      false,
    );
    expect(mutationResultMatchesCurrentTruth(bound, null, snapshot())).toBe(false);
  });

  it("binds a matching result to the expected run unless a new run may be installed", () => {
    const bound = command({ expected: { runId: "run-1", revision: 4 } });
    expect(mutationResultMatchesCurrentTruth(bound, snapshot(), snapshot())).toBe(true);
    expect(mutationResultMatchesCurrentTruth(bound, snapshot(), snapshot({ runId: "run-2" }))).toBe(
      false,
    );
    expect(
      mutationResultMatchesCurrentTruth(
        command({ expected: { runId: "run-1", revision: 4 }, mayInstallNewRun: true }),
        snapshot(),
        snapshot({ runId: "run-2" }),
      ),
    ).toBe(true);
  });
});

describe("createStartMutation without an active server workspace", () => {
  const options = { projectMemoryEnabled: true, expectedWorkspaceRoot: EXPECTED_ROOT };

  beforeEach(() => {
    workspaceMocks.getActiveTaskWorkspace.mockReset();
  });

  it("sends no start and names the recoverable selection refusal when the server has none", async () => {
    workspaceMocks.getActiveTaskWorkspace.mockResolvedValue(null);
    const mutation = createStartMutation("task", stateWithRun(null, { canStart: true }), options);
    await expect(mutation.run(SIGNAL)).rejects.toMatchObject({
      code: "CODING_RUNTIME_WORKSPACE_SELECTION_MISMATCH",
      status: 409,
    });
    expect(apiMocks.startCodingWorkbenchRuntime).not.toHaveBeenCalled();
  });

  it("sends exactly one start once the server reports an active workspace", async () => {
    workspaceMocks.getActiveTaskWorkspace.mockResolvedValueOnce(null).mockResolvedValue({});
    const first = createStartMutation("task", stateWithRun(null, { canStart: true }), options);
    await expect(first.run(SIGNAL)).rejects.toMatchObject({ status: 409 });
    expect(apiMocks.startCodingWorkbenchRuntime).not.toHaveBeenCalled();
    const second = createStartMutation("task", stateWithRun(null, { canStart: true }), options);
    await second.run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenCalledTimes(1);
  });

  it("leaves the decision to the server when the pointer cannot be read", async () => {
    workspaceMocks.getActiveTaskWorkspace.mockRejectedValue(new Error("offline"));
    const mutation = createStartMutation("task", stateWithRun(null, { canStart: true }), options);
    await mutation.run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenCalledTimes(1);
  });
});

describe("createStartMutation", () => {
  beforeEach(() => {
    workspaceMocks.getActiveTaskWorkspace.mockReset();
    workspaceMocks.getActiveTaskWorkspace.mockResolvedValue({});
  });

  // The run starts in the repository the person sees or not at all: the body states the displayed
  // root, which the server compares with its active workspace and refuses on a difference.
  it("states the displayed repository on the start and on the retry request", async () => {
    const start = createStartMutation("task", stateWithRun(null, { canStart: true }), {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: "C:\\work\\repository-b",
    });
    await start.run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ expectedWorkspace: { root: "C:\\work\\repository-b" } }),
      SIGNAL,
    );
    const retry = createRetryMutation(
      "task",
      stateWithRun(snapshot(), { canRetry: true }),
      "C:\\work\\repository-b",
      RETRY_CONTEXT,
    );
    await retry.run(SIGNAL);
    expect(apiMocks.retryCodingWorkbenchRuntime).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ expectedWorkspace: { root: "C:\\work\\repository-b" } }),
      SIGNAL,
    );
  });

  // #4698 review: a broader mode chosen for another task never widens an old run's Retry.
  it("never sends a Retry broader than the mode its run was started with", async () => {
    const retryWith = async (
      shown: CodingWorkbenchRuntimeState["requestedMode"],
      started: CodingWorkbenchRuntimeState["requestedMode"],
    ): Promise<unknown> => {
      apiMocks.retryCodingWorkbenchRuntime.mockClear();
      await createRetryMutation(
        "task",
        stateWithRun(snapshot({ requestedMode: started, allowedMode: started }), {
          canRetry: true,
          requestedMode: shown,
        }),
        "/repo",
        RETRY_CONTEXT,
      ).run(SIGNAL);
      return apiMocks.retryCodingWorkbenchRuntime.mock.calls[0]?.[1];
    };
    expect(await retryWith("autonomous-delivery", "supervised-coding")).toMatchObject({
      requestedMode: "supervised-coding",
    });
    expect(await retryWith("governed-assist", "supervised-coding")).toMatchObject({
      requestedMode: "governed-assist",
    });
    // A Resume narrowed the run (#4698 lab audit): the server's allowedMode is the bound.
    apiMocks.retryCodingWorkbenchRuntime.mockClear();
    await createRetryMutation(
      "task",
      stateWithRun(
        snapshot({ requestedMode: "autonomous-delivery", allowedMode: "governed-assist" }),
        {
          canRetry: true,
          requestedMode: "autonomous-delivery",
        },
      ),
      "/repo",
      RETRY_CONTEXT,
    ).run(SIGNAL);
    expect(apiMocks.retryCodingWorkbenchRuntime.mock.calls[0]?.[1]).toMatchObject({
      requestedMode: "governed-assist",
    });
  });

  // #4681: two Workbenches share one Local checkout. The submission states the branch this window
  // shows, so the server refuses it once the other window switched the checkout; a window that knows
  // no branch (a folder, an unbound root) states the root alone.
  it("states the displayed branch on the start and on the retry request", async () => {
    const start = createStartMutation("task", stateWithRun(null, { canStart: true }), {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: "/work/shared",
      expectedWorkspaceBranch: "main",
    });
    await start.run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedWorkspace: { root: "/work/shared", branch: "main" } }),
      SIGNAL,
    );
    const retry = createRetryMutation(
      "task",
      stateWithRun(snapshot(), { canRetry: true }),
      "/work/shared",
      RETRY_CONTEXT,
      [],
      "main",
    );
    await retry.run(SIGNAL);
    expect(apiMocks.retryCodingWorkbenchRuntime).toHaveBeenLastCalledWith(
      "run-1",
      expect.objectContaining({ expectedWorkspace: { root: "/work/shared", branch: "main" } }),
      SIGNAL,
    );
    for (const branch of [null, undefined, "", "  "]) {
      await createStartMutation("task", stateWithRun(null, { canStart: true }), {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: "/work/folder",
        expectedWorkspaceBranch: branch,
      }).run(SIGNAL);
      expect(apiMocks.startCodingWorkbenchRuntime.mock.lastCall?.[0]).toMatchObject({
        expectedWorkspace: { root: "/work/folder" },
      });
      expect(
        apiMocks.startCodingWorkbenchRuntime.mock.lastCall?.[0].expectedWorkspace,
      ).not.toHaveProperty("branch");
    }
  });

  // Review 2026-11-29: the Recovery Retry carries the draft's files like a start, and an empty list
  // keeps the historical body.
  it("sends a retry's references, and none when it carries no file", async () => {
    const attached = { attached: { name: "shot.png", data: "iVBORw0K" } };
    await createRetryMutation(
      "task",
      stateWithRun(snapshot(), { canRetry: true }),
      "/repo",
      RETRY_CONTEXT,
      [attached],
    ).run(SIGNAL);
    expect(apiMocks.retryCodingWorkbenchRuntime).toHaveBeenLastCalledWith(
      "run-1",
      expect.objectContaining({ references: [attached] }),
      SIGNAL,
    );
    await createRetryMutation(
      "task",
      stateWithRun(snapshot(), { canRetry: true }),
      "/repo",
      RETRY_CONTEXT,
      [],
    ).run(SIGNAL);
    expect(apiMocks.retryCodingWorkbenchRuntime.mock.lastCall?.[1]).not.toHaveProperty(
      "references",
    );
  });

  it("preserves the accepted issue intent and digest through the production start client", async () => {
    const issue = {
      issueRef: "https://github.com/owner/repo/issues/42",
      expectedIssueBindingDigest: "a".repeat(64),
    };
    const mutation = createStartMutation(
      "implement the issue",
      stateWithRun(null, { canStart: true }),
      { issue, projectMemoryEnabled: true, expectedWorkspaceRoot: EXPECTED_ROOT },
    );
    await mutation.run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ ...issue, issuePurpose: "context" }),
      SIGNAL,
    );
  });

  it("refuses to start while the runtime readiness gate is closed", () => {
    expect(() =>
      createStartMutation("task", stateWithRun(null), {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: EXPECTED_ROOT,
      }),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
  });

  it("starts a new run with the requested mode and preference", async () => {
    const state = stateWithRun(null, { canStart: true });
    const mutation = createStartMutation("add a regression test", state, {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    });
    expect(mutation.mayInstallNewRun).toBe(true);
    expect(mutation.expected).toBeUndefined();
    await mutation.run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenCalledWith(
      {
        requestId: mutation.requestId,
        taskIntent: "add a regression test",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
        runtimePreference: "managed-gateway",
        projectMemory: { enabled: true },
      },
      SIGNAL,
    );
  });

  it("can disable project memory for the next run without sending browser-authored scopes", async () => {
    const state = stateWithRun(null, { canStart: true });
    const mutation = createStartMutation("inspect the repository", state, {
      projectMemoryEnabled: false,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    });

    await mutation.run(SIGNAL);

    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenCalledWith(
      {
        requestId: mutation.requestId,
        taskIntent: "inspect the repository",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
        runtimePreference: "managed-gateway",
        projectMemory: { enabled: false },
      },
      SIGNAL,
    );
  });

  // S03 (#3904): a fork starts a NEW task from another task, optionally just before one of its
  // user messages; the request names the task and the message and nothing about the saved session.
  it("sends the task to fork and the message to fork before, without a conversation id", async () => {
    const mutation = createStartMutation(
      "try another approach",
      stateWithRun(null, { canStart: true }),
      {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: EXPECTED_ROOT,
        fork: { taskId: "task-source", beforeMessageId: "message-3" },
      },
    );

    await mutation.run(SIGNAL);

    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenCalledWith(
      {
        requestId: mutation.requestId,
        taskIntent: "try another approach",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
        runtimePreference: "managed-gateway",
        projectMemory: { enabled: true },
        fork: { taskId: "task-source", beforeMessageId: "message-3" },
      },
      SIGNAL,
    );
  });

  it("refuses to send a fork that also continues a task", () => {
    expect(() =>
      createStartMutation("task", stateWithRun(null, { canStart: true }), {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: EXPECTED_ROOT,
        conversationId: "task-source",
        fork: { taskId: "task-source" },
      }),
    ).toThrowError("A fork cannot continue a task.");
  });

  it("does not leak stale gateway model settings into a Codex subscription start", async () => {
    const state = stateWithRun(null, {
      canStart: true,
      runtimePreference: "codex-subscription",
      selectedModelId: "stale-model",
      reasoningEffort: "high",
    });
    const mutation = createStartMutation("inspect the repository", state, {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    });

    await mutation.run(SIGNAL);

    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenCalledWith(
      {
        requestId: mutation.requestId,
        taskIntent: "inspect the repository",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
        runtimePreference: "codex-subscription",
        projectMemory: { enabled: true },
      },
      SIGNAL,
    );
  });

  it("sends the Jira Pod the person picked, and no key when none was", async () => {
    const jiraPodId = "d5f5681e-ce98-4c3c-b27e-51d707c9d018";
    const state = stateWithRun(null, { canStart: true });

    await createStartMutation("implement the ticket", state, {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
      jiraPodId,
    }).run(SIGNAL);
    await createStartMutation("implement the ticket", state, {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    }).run(SIGNAL);

    const [picked, bare] = apiMocks.startCodingWorkbenchRuntime.mock.calls.slice(-2);
    expect(picked?.[0]).toMatchObject({ jiraPodId });
    expect(bare?.[0]).not.toHaveProperty("jiraPodId");
  });

  it("sends the Knowledge Pods the person switched on, and no key when none was", async () => {
    const knowledgeScopes = [
      { kind: "capsule" as const, capsuleId: "specs" },
      { kind: "capsule-set" as const, capsuleSetId: "all" },
    ];
    const state = stateWithRun(null, { canStart: true });
    await createStartMutation("implement the requirement", state, {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
      knowledgeScopes,
    }).run(SIGNAL);
    await createStartMutation("implement the requirement", state, {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    }).run(SIGNAL);
    const [picked, bare] = apiMocks.startCodingWorkbenchRuntime.mock.calls.slice(-2);
    expect(picked?.[0]).toMatchObject({ knowledgeScopes });
    expect(bare?.[0]).not.toHaveProperty("knowledgeScopes");
  });

  it("sends the MCP servers the person selected, keeps an empty selection, and no key when none was", async () => {
    const state = stateWithRun(null, { canStart: true });

    await createStartMutation("implement the ticket", state, {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
      mcpServers: ["alpha", "wiki"],
    }).run(SIGNAL);
    await createStartMutation("implement the ticket", state, {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
      mcpServers: [],
    }).run(SIGNAL);
    await createStartMutation("implement the ticket", state, {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    }).run(SIGNAL);

    const [narrowed, none, all] = apiMocks.startCodingWorkbenchRuntime.mock.calls.slice(-3);
    expect(narrowed?.[0]).toMatchObject({ mcpServers: ["alpha", "wiki"] });
    expect(none?.[0]).toMatchObject({ mcpServers: [] });
    expect(all?.[0]).not.toHaveProperty("mcpServers");
  });

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "does not infer instance administration from the %s mode",
    async (requestedMode) => {
      const jiraPodId = "d5f5681e-ce98-4c3c-b27e-51d707c9d018";
      const state = stateWithRun(null, { canStart: true, requestedMode });
      await createStartMutation("inspect Jira", state, {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: EXPECTED_ROOT,
        jiraPodId,
      }).run(SIGNAL);
      await createStartMutation("inspect Jira", state, {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: EXPECTED_ROOT,
        jiraPodId,
        connectorScopes: ["issue-tracker.admin"],
      }).run(SIGNAL);
      const [ordinary, explicit] = apiMocks.startCodingWorkbenchRuntime.mock.calls.slice(-2);
      expect(ordinary?.[0]).not.toHaveProperty("connectorScopes");
      expect(explicit?.[0]).toMatchObject({
        jiraPodId,
        requestedMode,
        connectorScopes: ["issue-tracker.admin"],
      });
      expect(explicit?.[0]).not.toHaveProperty("jiraAdministrationEnabled");
    },
  );

  it("sends the selected model settings for the managed gateway", async () => {
    const state = stateWithRun(null, {
      canStart: true,
      selectedModelId: "coding-model",
      reasoningEffort: "high",
    });
    const mutation = createStartMutation("inspect the repository", state, {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    });

    await mutation.run(SIGNAL);

    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: "coding-model", reasoningEffort: "high" }),
      SIGNAL,
    );
  });
});

describe("createApprovalMutation", () => {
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
  } as const;

  it("requires a live awaiting-approval snapshot with a pending permission", () => {
    expect(() => createApprovalMutation("approved", stateWithRun(snapshot()))).toThrowError(
      expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }),
    );
  });

  it("binds the decision to the permission request and the current revision", async () => {
    const run = snapshot({ state: "awaiting-approval", pendingPermission });
    const mutation = createApprovalMutation("denied", stateWithRun(run));
    expect(mutation.expected).toEqual({ runId: "run-1", revision: 4 });
    await mutation.run(SIGNAL);
    expect(apiMocks.decideCodingWorkbenchRuntimeApproval).toHaveBeenCalledWith(
      "run-1",
      {
        requestId: "permission-1",
        expectedRevision: 4,
        decision: "denied",
      },
      SIGNAL,
    );
  });
});

describe("createRunBoundMutation", () => {
  it("requires a current run", () => {
    expect(() => createRunBoundMutation("stop", stateWithRun(null))).toThrowError(
      expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }),
    );
  });

  it("routes stop and takeover to their run-bound endpoints", async () => {
    await createRunBoundMutation("stop", stateWithRun(snapshot())).run(SIGNAL);
    expect(apiMocks.stopCodingWorkbenchRuntime).toHaveBeenCalledWith(
      "run-1",
      {
        requestId: "run-1",
      },
      SIGNAL,
    );

    await createRunBoundMutation("takeover", stateWithRun(snapshot())).run(SIGNAL);
    expect(apiMocks.takeOverCodingWorkbenchRuntime).toHaveBeenCalledWith(
      "run-1",
      {
        requestId: "run-1",
      },
      SIGNAL,
    );
  });
});

describe("createRetryMutation", () => {
  // R6 (#4698): a Retry states every selection field; nothing means something by being absent.
  it("states the composer's whole selection, every field explicit", async () => {
    const knowledgeScopes = [{ kind: "capsule", capsuleId: "cap-1" }] as const;
    await createRetryMutation(
      "retry it",
      stateWithRun(snapshot(), { canRetry: true }),
      EXPECTED_ROOT,
      { projectMemoryEnabled: false, jiraPodId: "jira-1", knowledgeScopes, mcpServers: ["docs"] },
    ).run(SIGNAL);
    const body = apiMocks.retryCodingWorkbenchRuntime.mock.lastCall?.[1];
    expect(body).toMatchObject({
      selection: {
        projectMemory: { enabled: false },
        jiraPodId: "jira-1",
        githubPodId: null,
        knowledgeScopes,
        connectorScopes: [],
        mcpServers: ["docs"],
      },
    });
    for (const field of ["projectMemory", "jiraPodId", "knowledgeScopes", "mcpServers"]) {
      expect(body).not.toHaveProperty(field);
    }
  });

  // #4698 audit: the composer has no Memory control, so a Retry takes Project Memory from the run it
  // retries, never from the window: a memory-off run retries memory off, a memory-on run on.
  it.each([false, true])(
    "retries with the predecessor's own Project Memory choice (%s)",
    async (enabled) => {
      await createRetryMutation(
        "retry it",
        stateWithRun(
          snapshot({
            startSelection: {
              projectMemory: { enabled },
              jiraPodId: null,
              githubPodId: null,
              knowledgeScopes: [],
              connectorScopes: [],
              mcpServers: "all-enabled",
            },
          }),
          { canRetry: true },
        ),
        EXPECTED_ROOT,
        { projectMemoryEnabled: !enabled },
      ).run(SIGNAL);
      expect(apiMocks.retryCodingWorkbenchRuntime.mock.lastCall?.[1]).toMatchObject({
        selection: { projectMemory: { enabled } },
      });
    },
  );

  it("states a removed Pod as none and every enabled MCP server as all-enabled", async () => {
    await createRetryMutation(
      "retry it",
      stateWithRun(snapshot(), { canRetry: true }),
      EXPECTED_ROOT,
      RETRY_CONTEXT,
    ).run(SIGNAL);
    expect(apiMocks.retryCodingWorkbenchRuntime.mock.lastCall?.[1]).toMatchObject({
      selection: { jiraPodId: null, githubPodId: null, mcpServers: "all-enabled" },
    });
  });

  it("requires acknowledged recovery before retrying", () => {
    expect(() =>
      createRetryMutation(
        "retry it",
        stateWithRun(snapshot(), { canRetry: false }),
        EXPECTED_ROOT,
        RETRY_CONTEXT,
      ),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
  });

  it("retries against the failed run with a fresh request id", async () => {
    const mutation = createRetryMutation(
      "retry it",
      stateWithRun(snapshot(), { canRetry: true }),
      EXPECTED_ROOT,
      RETRY_CONTEXT,
    );
    expect(mutation.mayInstallNewRun).toBe(true);
    expect(mutation.expected).toEqual({ runId: "run-1", revision: 4 });
    await mutation.run(SIGNAL);
    expect(apiMocks.retryCodingWorkbenchRuntime).toHaveBeenCalledWith(
      "run-1",
      {
        selection: {
          projectMemory: { enabled: true },
          jiraPodId: null,
          githubPodId: null,
          knowledgeScopes: [],
          connectorScopes: [],
          mcpServers: "all-enabled",
        },
        requestId: mutation.requestId,
        taskIntent: "retry it",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
        runtimePreference: "managed-gateway",
      },
      SIGNAL,
    );
  });

  it("drops stale gateway model settings when retrying through a Codex subscription", async () => {
    const state = stateWithRun(snapshot(), {
      canRetry: true,
      runtimePreference: "codex-subscription",
      selectedModelId: "stale-model",
      reasoningEffort: "high",
    });
    const mutation = createRetryMutation("retry it", state, EXPECTED_ROOT, RETRY_CONTEXT);

    await mutation.run(SIGNAL);

    expect(apiMocks.retryCodingWorkbenchRuntime).toHaveBeenCalledWith(
      "run-1",
      {
        selection: {
          projectMemory: { enabled: true },
          jiraPodId: null,
          githubPodId: null,
          knowledgeScopes: [],
          connectorScopes: [],
          mcpServers: "all-enabled",
        },
        requestId: mutation.requestId,
        taskIntent: "retry it",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
        runtimePreference: "codex-subscription",
      },
      SIGNAL,
    );
  });
});

describe("createLifecycleMutation", () => {
  it("pauses only a running run and resumes only a paused run", () => {
    expect(() =>
      createLifecycleMutation("pause", stateWithRun(snapshot({ state: "paused" }))),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
    expect(() =>
      createLifecycleMutation(
        "resume",
        stateWithRun(snapshot({ state: "running" })),
        "governed-assist",
      ),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
  });

  it("routes pause and resume to their run-bound endpoints", async () => {
    await createLifecycleMutation("pause", stateWithRun(snapshot({ state: "running" }))).run(
      SIGNAL,
    );
    expect(apiMocks.pauseCodingWorkbenchRuntime).toHaveBeenCalledWith(
      "run-1",
      {
        requestId: "run-1",
      },
      SIGNAL,
    );

    await createLifecycleMutation(
      "resume",
      stateWithRun(
        snapshot({
          state: "paused",
          requestedMode: "autonomous-delivery",
          effectiveMode: "autonomous-delivery",
        }),
      ),
      "supervised-coding",
    ).run(SIGNAL);
    expect(apiMocks.resumeCodingWorkbenchRuntime).toHaveBeenCalledWith(
      "run-1",
      {
        requestId: "run-1",
        requestedMode: "supervised-coding",
      },
      SIGNAL,
    );
  });

  it("fails closed when resume would widen the server-confirmed effective mode", () => {
    const paused = stateWithRun(
      snapshot({
        state: "paused",
        requestedMode: "autonomous-delivery",
        effectiveMode: "supervised-coding",
      }),
    );
    expect(() => createLifecycleMutation("resume", paused, "autonomous-delivery")).toThrowError(
      expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }),
    );
  });
});

describe("createFollowUpMutation", () => {
  it("admits a follow-up only while the run is paused with a non-empty draft", () => {
    expect(() =>
      createFollowUpMutation("ping", stateWithRun(snapshot({ state: "running" }))),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
    expect(() =>
      createFollowUpMutation("", stateWithRun(snapshot({ state: "paused" }))),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
  });

  it("submits a paused follow-up bound to the current revision", async () => {
    const mutation = createFollowUpMutation(
      "add a test",
      stateWithRun(snapshot({ state: "paused" })),
    );
    expect(mutation.expected).toEqual({ runId: "run-1", revision: 4 });
    expect(mutation.mayInstallNewRun).toBe(false);
    await mutation.run(SIGNAL);
    expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp).toHaveBeenCalledWith(
      "run-1",
      {
        requestId: mutation.requestId,
        expectedRevision: 4,
        taskIntent: "add a test",
      },
      SIGNAL,
    );
  });
});

describe("primary agent on the mutations (#3897)", () => {
  const offered = { selectableAgents: ["build", "plan"] } as const;

  it("sends the selected agent on start and retry only where the server offers a choice", async () => {
    for (const agent of ["plan", "build"] as const) {
      const started = createStartMutation(
        "outline the change",
        stateWithRun(null, { canStart: true, ...offered, agent }),
        { projectMemoryEnabled: true, expectedWorkspaceRoot: EXPECTED_ROOT },
      );
      await started.run(SIGNAL);
      expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenLastCalledWith(
        expect.objectContaining({ agent }),
        SIGNAL,
      );
      const retried = createRetryMutation(
        "outline the change",
        stateWithRun(snapshot(), { canRetry: true, ...offered, agent }),
        EXPECTED_ROOT,
        RETRY_CONTEXT,
      );
      await retried.run(SIGNAL);
      expect(apiMocks.retryCodingWorkbenchRuntime).toHaveBeenLastCalledWith(
        "run-1",
        expect.objectContaining({ agent }),
        SIGNAL,
      );
    }
  });

  it("omits the agent when only the default is offered, even if the selection says plan", async () => {
    const stale = { selectableAgents: ["build"], agent: "plan" } as const;
    await createStartMutation("task", stateWithRun(null, { canStart: true, ...stale }), {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    }).run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime.mock.lastCall?.[0]).not.toHaveProperty("agent");
    await createRetryMutation(
      "task",
      stateWithRun(snapshot(), { canRetry: true, ...stale }),
      EXPECTED_ROOT,
      RETRY_CONTEXT,
    ).run(SIGNAL);
    expect(apiMocks.retryCodingWorkbenchRuntime.mock.lastCall?.[1]).not.toHaveProperty("agent");
    await createFollowUpMutation("task", stateWithRun(snapshot({ state: "paused" }), stale)).run(
      SIGNAL,
    );
    expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp.mock.lastCall?.[1]).not.toHaveProperty(
      "agent",
    );
  });

  it("starts and retries a run under build when the selection is a custom primary agent (#3903 AC1)", async () => {
    // A custom agent lives in a running run's own listing; a new run always begins under a built-in.
    const custom = { ...offered, agent: "reviewer" } as const;
    await createStartMutation("task", stateWithRun(null, { canStart: true, ...custom }), {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    }).run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime.mock.lastCall?.[0]).toHaveProperty(
      "agent",
      "build",
    );
    await createRetryMutation(
      "task",
      stateWithRun(snapshot(), { canRetry: true, ...custom }),
      EXPECTED_ROOT,
      RETRY_CONTEXT,
    ).run(SIGNAL);
    expect(apiMocks.retryCodingWorkbenchRuntime.mock.lastCall?.[1]).toHaveProperty(
      "agent",
      "build",
    );
    await createFollowUpMutation("task", stateWithRun(snapshot({ state: "paused" }), custom)).run(
      SIGNAL,
    );
    expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp.mock.lastCall?.[1]).toHaveProperty(
      "agent",
      "reviewer",
    );
  });

  it("never sends the selected agent for a source without an agent concept", async () => {
    const codex = { ...offered, agent: "plan", runtimePreference: "codex-subscription" } as const;
    await createStartMutation("task", stateWithRun(null, { canStart: true, ...codex }), {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    }).run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime.mock.lastCall?.[0]).not.toHaveProperty("agent");
  });

  it("sends the agent with a follow-up, including a switch back to build", async () => {
    for (const agent of ["plan", "build"] as const) {
      const mutation = createFollowUpMutation(
        "now implement it",
        stateWithRun(snapshot({ state: "paused" }), { ...offered, agent }),
      );
      await mutation.run(SIGNAL);
      expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp).toHaveBeenLastCalledWith(
        "run-1",
        {
          requestId: mutation.requestId,
          expectedRevision: 4,
          taskIntent: "now implement it",
          agent,
        },
        SIGNAL,
      );
    }
  });
});

describe("createResearchRevokeMutation", () => {
  const grant = { grantId: "grant-1", domains: ["nodejs.org"], expiresAt: UPDATED_AT } as const;

  it("requires a current run for the authenticated-channel grant", () => {
    expect(() => createResearchRevokeMutation(stateWithRun(null), grant)).toThrowError(
      expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }),
    );
  });

  it("posts a revision-bound revoke carrying the grant id", async () => {
    const mutation = createResearchRevokeMutation(stateWithRun(snapshot()), grant);
    expect(mutation.expected).toEqual({ runId: "run-1", revision: 4 });
    expect(mutation.mayInstallNewRun).toBe(false);
    await mutation.run(SIGNAL);
    expect(apiMocks.revokeCodingWorkbenchRuntimeResearchGrant).toHaveBeenCalledWith(
      "run-1",
      {
        requestId: mutation.requestId,
        expectedRevision: 4,
        grantId: "grant-1",
      },
      SIGNAL,
    );
  });
});

describe("createRecoveryAcknowledgementMutation", () => {
  it("requires a recovery-required run", () => {
    expect(() => createRecoveryAcknowledgementMutation(stateWithRun(snapshot()))).toThrowError(
      expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }),
    );
  });

  it("acknowledges recovery bound to the current run and revision", async () => {
    const run = snapshot({ state: "recovery-required" });
    const mutation = createRecoveryAcknowledgementMutation(stateWithRun(run));
    expect(mutation.expected).toEqual({ runId: "run-1", revision: 4 });
    await mutation.run(SIGNAL);
    expect(apiMocks.acknowledgeCodingWorkbenchRuntimeRecovery).toHaveBeenCalledWith(
      "run-1",
      {
        requestId: "run-1",
        acknowledged: true,
      },
      SIGNAL,
    );
  });
});

// ADR-0137 D10: a message sent while a turn runs and the workspace files a prompt references ride on
// the follow-up request; the browser authors the intent and the server decides.
describe("prompt inputs on the follow-up mutation", () => {
  const offered = { selectableAgents: ["build", "plan"], agent: "plan" } as const;

  it.each(["steer", "queue"] as const)(
    "sends a %s message to a running turn bound to the current revision, without an agent",
    async (delivery) => {
      const mutation = createFollowUpMutation(
        "also cover the empty case",
        stateWithRun(snapshot({ state: "running" }), offered),
        { delivery },
      );
      expect(mutation.expected).toEqual({ runId: "run-1", revision: 4 });
      expect(mutation.mayInstallNewRun).toBe(false);
      await mutation.run(SIGNAL);
      // The turn in flight keeps its agent: a delivery never names one, even where a choice exists.
      expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp).toHaveBeenLastCalledWith(
        "run-1",
        {
          requestId: mutation.requestId,
          expectedRevision: 4,
          taskIntent: "also cover the empty case",
          delivery,
        },
        SIGNAL,
      );
    },
  );

  it("admits a delivery only against a running run with a non-empty message", () => {
    for (const state of ["paused", "idle", "awaiting-approval", "succeeded", "stopping"] as const) {
      expect(() =>
        createFollowUpMutation("ping", stateWithRun(snapshot({ state })), { delivery: "steer" }),
      ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
    }
    expect(() =>
      createFollowUpMutation("", stateWithRun(snapshot({ state: "running" })), {
        delivery: "queue",
      }),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
    expect(() =>
      createFollowUpMutation("ping", stateWithRun(null), { delivery: "steer" }),
    ).toThrow();
  });

  it("keeps an ordinary follow-up to a paused run, whatever references it carries", async () => {
    expect(() =>
      createFollowUpMutation("ping", stateWithRun(snapshot({ state: "running" })), {
        references: [{ path: "src/app.ts" }],
      }),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
    const mutation = createFollowUpMutation(
      "look at the file",
      stateWithRun(snapshot({ state: "paused" }), offered),
      { references: [{ path: "src/app.ts" }, { path: "docs/My Notes.md" }] },
    );
    await mutation.run(SIGNAL);
    expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp).toHaveBeenLastCalledWith(
      "run-1",
      {
        requestId: mutation.requestId,
        expectedRevision: 4,
        taskIntent: "look at the file",
        agent: "plan",
        references: [{ path: "src/app.ts" }, { path: "docs/My Notes.md" }],
      },
      SIGNAL,
    );
  });

  it("sends the references of a delivery beside it, and omits an empty list", async () => {
    const running = stateWithRun(snapshot({ state: "running" }));
    await createFollowUpMutation("see @a.ts", running, {
      delivery: "steer",
      references: [{ path: "a.ts" }],
    }).run(SIGNAL);
    expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp.mock.lastCall?.[1]).toMatchObject({
      delivery: "steer",
      references: [{ path: "a.ts" }],
    });
    await createFollowUpMutation("plain", running, { delivery: "queue", references: [] }).run(
      SIGNAL,
    );
    expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp.mock.lastCall?.[1]).not.toHaveProperty(
      "references",
    );
  });
});

// ADR-0137 D10: the first prompt carries the files it references with `@` exactly as a follow-up
// does, and a start or a follow-up may run as one of the runtime's slash commands, its text then
// being the command's arguments (and empty for a bare command).
describe("references and a slash command on the start mutation", () => {
  const ready = { canStart: true } as const;

  it("sends the first prompt's references and the command beside its text", async () => {
    const mutation = createStartMutation("the last commit", stateWithRun(null, ready), {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
      references: [{ path: "src/app.ts" }, { path: "docs/My Notes.md" }],
      command: { name: "review" },
    });
    expect(mutation.mayInstallNewRun).toBe(true);
    expect(mutation.expected).toBeUndefined();
    await mutation.run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenLastCalledWith(
      {
        requestId: mutation.requestId,
        taskIntent: "the last commit",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: EXPECTED_ROOT },
        runtimePreference: "managed-gateway",
        projectMemory: { enabled: true },
        references: [{ path: "src/app.ts" }, { path: "docs/My Notes.md" }],
        command: { name: "review" },
      },
      SIGNAL,
    );
  });

  it("starts a bare command with an empty text", async () => {
    const mutation = createStartMutation("", stateWithRun(null, ready), {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
      command: { name: "init" },
    });
    await mutation.run(SIGNAL);
    const body = apiMocks.startCodingWorkbenchRuntime.mock.lastCall?.[0] as Record<string, unknown>;
    expect(body).toMatchObject({ taskIntent: "", command: { name: "init" } });
    expect(body).not.toHaveProperty("references");
  });

  it("keeps the ordinary start body exactly as it was, whatever empty inputs ride along", async () => {
    const plain = createStartMutation("fix it", stateWithRun(null, ready), {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
    });
    await plain.run(SIGNAL);
    const empty = createStartMutation("fix it", stateWithRun(null, ready), {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
      references: [],
      command: undefined,
    });
    await empty.run(SIGNAL);
    const [first, second] = apiMocks.startCodingWorkbenchRuntime.mock.calls.map(
      (call) => call[0] as Record<string, unknown>,
    );
    expect(second).toEqual({ ...first, requestId: empty.requestId });
    expect(second).not.toHaveProperty("references");
    expect(second).not.toHaveProperty("command");
  });

  it("sends references beside an accepted issue, but never a command beside one", async () => {
    const issue = {
      issueRef: "https://github.com/owner/repo/issues/42",
      expectedIssueBindingDigest: "a".repeat(64),
    };
    const withFiles = createStartMutation("implement it", stateWithRun(null, ready), {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
      issue,
      references: [{ path: "src/app.ts" }],
    });
    await withFiles.run(SIGNAL);
    expect(apiMocks.startCodingWorkbenchRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...issue, references: [{ path: "src/app.ts" }] }),
      SIGNAL,
    );
    apiMocks.startCodingWorkbenchRuntime.mockClear();
    expect(() =>
      createStartMutation("implement it", stateWithRun(null, ready), {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: EXPECTED_ROOT,
        issue,
        command: { name: "review" },
      }),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
    expect(apiMocks.startCodingWorkbenchRuntime).not.toHaveBeenCalled();
  });

  it("still refuses to start while the readiness gate is closed, command or not", () => {
    expect(() =>
      createStartMutation("", stateWithRun(null), {
        projectMemoryEnabled: true,
        expectedWorkspaceRoot: EXPECTED_ROOT,
        command: { name: "init" },
      }),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
  });

  it("gives each mutation its own request id and keeps it when the same mutation runs again", async () => {
    const options = {
      projectMemoryEnabled: true,
      expectedWorkspaceRoot: EXPECTED_ROOT,
      references: [{ path: "a.ts" }],
      command: { name: "review" },
    };
    const first = createStartMutation("x", stateWithRun(null, ready), options);
    const second = createStartMutation("x", stateWithRun(null, ready), options);
    expect(first.requestId).not.toBe(second.requestId);
    await first.run(SIGNAL);
    await first.run(SIGNAL);
    const calls = apiMocks.startCodingWorkbenchRuntime.mock.calls.map(
      (call) => (call[0] as { requestId: string }).requestId,
    );
    expect(calls).toEqual([first.requestId, first.requestId]);
  });
});

describe("a slash command on the follow-up mutation", () => {
  const paused = stateWithRun(snapshot({ state: "paused" }));

  it("sends the command with an empty text, bound to the current revision", async () => {
    const mutation = createFollowUpMutation("", paused, { command: { name: "review" } });
    expect(mutation.expected).toEqual({ runId: "run-1", revision: 4 });
    expect(mutation.mayInstallNewRun).toBe(false);
    await mutation.run(SIGNAL);
    expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp).toHaveBeenLastCalledWith(
      "run-1",
      {
        requestId: mutation.requestId,
        expectedRevision: 4,
        taskIntent: "",
        command: { name: "review" },
      },
      SIGNAL,
    );
  });

  it("sends the command's arguments and the files they reference together with the agent", async () => {
    const offered = stateWithRun(snapshot({ state: "paused" }), {
      selectableAgents: ["build", "plan"],
      agent: "plan",
    });
    const mutation = createFollowUpMutation("branch main", offered, {
      command: { name: "review" },
      references: [{ path: "src/app.ts" }],
    });
    await mutation.run(SIGNAL);
    expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp).toHaveBeenLastCalledWith(
      "run-1",
      {
        requestId: mutation.requestId,
        expectedRevision: 4,
        taskIntent: "branch main",
        agent: "plan",
        references: [{ path: "src/app.ts" }],
        command: { name: "review" },
      },
      SIGNAL,
    );
  });

  it("keeps an empty text refused for everything that is not a command", () => {
    expect(() => createFollowUpMutation("", paused)).toThrowError(
      expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }),
    );
    expect(() =>
      createFollowUpMutation("", paused, { references: [{ path: "a.ts" }] }),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
  });

  it("is admitted only against a paused run, and is never a delivery", () => {
    for (const state of ["running", "idle", "awaiting-approval", "succeeded"] as const) {
      expect(() =>
        createFollowUpMutation("", stateWithRun(snapshot({ state })), {
          command: { name: "init" },
        }),
      ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
    }
    expect(() =>
      createFollowUpMutation("", stateWithRun(null), { command: { name: "init" } }),
    ).toThrow();
    for (const delivery of ["steer", "queue"] as const) {
      expect(() =>
        createFollowUpMutation("go", stateWithRun(snapshot({ state: "running" })), {
          delivery,
          command: { name: "init" },
        }),
      ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
    }
    expect(apiMocks.submitCodingWorkbenchRuntimeFollowUp).not.toHaveBeenCalled();
  });
});
