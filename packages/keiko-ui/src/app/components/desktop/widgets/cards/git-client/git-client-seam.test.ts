// Unit tests for the git-client-seam (Issue #1574, Epic #1571).
// Verifies that DEFAULT_GIT_CLIENT wires each method to the correct lib/api function,
// that the label maps are complete and correct, that formatGitError handles all branches,
// and that useGitActions (seqRef stale-guard) behaves correctly under concurrent calls.
//
// These tests carry forward the assertions that were previously in GovernedGitFlowCard.test.tsx
// covering DI client wiring, hook stale-guard, and label helpers.

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  cloneRepository as fetchCloneRepository,
  createProject,
  fetchGitBranches,
  fetchGitDeliveryCommitDraft,
  fetchGitDeliverySyncPreview,
  fetchGitDeliveryCommitExecute,
  fetchGitDeliveryCommitPreview,
  fetchGitDeliveryLocalBranchCreate,
  fetchGitDeliveryLocalBranchSwitch,
  fetchGitDeliveryPrApprove,
  fetchGitDeliveryPrDescriptionApply,
  fetchGitDeliveryPrDescriptionApprove,
  fetchGitDeliveryPrDescriptionPreview,
  fetchGitDeliveryPrDescriptionStatus,
  fetchGitDeliveryPushExecute,
  fetchGitDeliveryPushPreview,
  fetchGitDeliveryStage,
  fetchGitDeliveryUnstage,
  fetchGitDiff,
  fetchGitHistory,
  fetchGitRemotes,
  fetchGitSummary,
  fetchGitStatus,
  fetchGitStructuredDiff,
  fetchProjects,
  proposeCommit,
  proposeGitDeliverySync,
  proposePush,
  reconnectProject,
} from "@/lib/api";
import type { GitDeliveryCommitPreviewResponse } from "@/lib/api";
import {
  DEFAULT_GIT_CLIENT,
  STATUS_LABEL,
  formatGitError,
  useGitActions,
  violationLabel,
  warningLabel,
} from "./git-client-seam";
import type { GitClientSeam, GitMutationOutcome } from "./git-client-seam";
import {
  GIT_REPOSITORY_STATE_INVALIDATED_EVENT,
  gitRepositoryStateInvalidationRoot,
} from "../git-repository-state-events";

// ─── DEFAULT_GIT_CLIENT wiring ────────────────────────────────────────────────

// The window's pairing attempt, held open by a case until it settles it.
const pairing = vi.hoisted(() => ({ settled: Promise.resolve(true) }));
vi.mock("@/lib/coding-app-session-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-app-session-client")>()),
  codingAppSessionPairingSettled: (): Promise<boolean> => pairing.settled,
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  const read = (): Promise<undefined> => Promise.resolve(undefined);
  return {
    ...actual,
    fetchProjects: vi.fn(read),
    fetchGitBranches: vi.fn(read),
    fetchGitStatus: vi.fn(read),
    fetchGitSummary: vi.fn(read),
    fetchGitHistory: vi.fn(read),
    fetchGitRemotes: vi.fn(read),
    fetchGitDiff: vi.fn(read),
    fetchGitStructuredDiff: vi.fn(read),
  };
});

function pendingPairing(): { readonly settle: (paired: boolean) => void } {
  let settle = (_paired: boolean): void => undefined;
  pairing.settled = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  return { settle: (paired): void => settle(paired) };
}

describe("DEFAULT_GIT_CLIENT — wires correct api functions", () => {
  // A Git read may name a managed task-workspace root, which the BFF answers only for a paired
  // browser (ADR-0141): each read waits for the window's pairing attempt to settle, then reaches its
  // BFF function with the caller's arguments (PR #3452 review).
  it.each([
    ["listRepositories", fetchProjects, []],
    ["listBranches", fetchGitBranches, ["/repo"]],
    ["getStatus", fetchGitStatus, ["/repo", { includeIgnored: true }]],
    ["getSummary", fetchGitSummary, ["/repo"]],
    ["getHistory", fetchGitHistory, [{ root: "/repo", limit: 20, skip: 0 }]],
    ["getRemotes", fetchGitRemotes, ["/repo"]],
    ["getDiff", fetchGitDiff, [{ root: "/repo", path: "src/a.ts" }]],
    [
      "getStructuredDiff",
      fetchGitStructuredDiff,
      [{ root: "/repo", path: "src/a.ts", scope: "unstaged" }],
    ],
  ] as const)(
    "%s reaches its BFF function once the pairing has settled",
    async (method, read, args) => {
      vi.mocked(read).mockClear();
      const attempt = pendingPairing();
      const call = (
        DEFAULT_GIT_CLIENT[method] as unknown as (...input: readonly unknown[]) => Promise<unknown>
      )(...args);
      await Promise.resolve();
      expect(read).not.toHaveBeenCalled();

      attempt.settle(true);
      await call;

      expect(read).toHaveBeenCalledWith(...args);
    },
  );

  it("registerRepository is createProject", () => {
    expect(DEFAULT_GIT_CLIENT.registerRepository).toBe(createProject);
  });

  it("reconnectRepository is reconnectProject", () => {
    expect(DEFAULT_GIT_CLIENT.reconnectRepository).toBe(reconnectProject);
  });

  it("cloneRepository is cloneRepository (fetchCloneRepository)", () => {
    expect(DEFAULT_GIT_CLIENT.cloneRepository).toBe(fetchCloneRepository);
  });

  it("branchCreate is fetchGitDeliveryLocalBranchCreate", () => {
    expect(DEFAULT_GIT_CLIENT.branchCreate).toBe(fetchGitDeliveryLocalBranchCreate);
  });

  it("branchSwitch is fetchGitDeliveryLocalBranchSwitch", () => {
    expect(DEFAULT_GIT_CLIENT.branchSwitch).toBe(fetchGitDeliveryLocalBranchSwitch);
  });

  it("stage is fetchGitDeliveryStage", () => {
    expect(DEFAULT_GIT_CLIENT.stage).toBe(fetchGitDeliveryStage);
  });

  it("unstage is fetchGitDeliveryUnstage", () => {
    expect(DEFAULT_GIT_CLIENT.unstage).toBe(fetchGitDeliveryUnstage);
  });

  it("commitPreview is fetchGitDeliveryCommitPreview", () => {
    expect(DEFAULT_GIT_CLIENT.commitPreview).toBe(fetchGitDeliveryCommitPreview);
  });

  it("commitDraft is fetchGitDeliveryCommitDraft", () => {
    expect(DEFAULT_GIT_CLIENT.commitDraft).toBe(fetchGitDeliveryCommitDraft);
  });

  it("commitExecute is fetchGitDeliveryCommitExecute", () => {
    expect(DEFAULT_GIT_CLIENT.commitExecute).toBe(fetchGitDeliveryCommitExecute);
  });

  // F3 (epic #3384 final audit): commitPropose is the mint-then-execute entry point
  // commitChanges (GitClientWindow.tsx) actually calls, so it must wire to the real
  // mint-then-execute wrapper, not to the bare execute call.
  it("commitPropose is proposeCommit", () => {
    expect(DEFAULT_GIT_CLIENT.commitPropose).toBe(proposeCommit);
  });

  it("syncPreview is fetchGitDeliverySyncPreview", () => {
    expect(DEFAULT_GIT_CLIENT.syncPreview).toBe(fetchGitDeliverySyncPreview);
  });

  it("syncExecute is the approval-minting sync proposal", () => {
    expect(DEFAULT_GIT_CLIENT.syncExecute).toBe(proposeGitDeliverySync);
  });

  it("pushPreview is fetchGitDeliveryPushPreview", () => {
    expect(DEFAULT_GIT_CLIENT.pushPreview).toBe(fetchGitDeliveryPushPreview);
  });

  it("pushExecute is fetchGitDeliveryPushExecute", () => {
    expect(DEFAULT_GIT_CLIENT.pushExecute).toBe(fetchGitDeliveryPushExecute);
  });

  // F3 (epic #3384 final audit): pushPropose is the mint-then-execute entry point runPushSync
  // (GitClientWindow.tsx) actually calls, so it must wire to the real mint-then-execute
  // wrapper, not to the bare execute call.
  it("pushPropose is proposePush", () => {
    expect(DEFAULT_GIT_CLIENT.pushPropose).toBe(proposePush);
  });

  // #3387/#3399 (epic #3384): before this pass, DEFAULT_GIT_CLIENT had no prApprove or
  // prDescription* fields at all, so GovernedPullRequestCard rendered through the generic Git
  // window (GitClientWindow) always degraded to the pre-#3387 unapproved pr-execute call and never
  // showed the preview -> approve -> apply Description panel. Wired exactly like mergeApprove.
  it("prApprove is fetchGitDeliveryPrApprove", () => {
    expect(DEFAULT_GIT_CLIENT.prApprove).toBe(fetchGitDeliveryPrApprove);
  });

  it("prDescriptionPreview is fetchGitDeliveryPrDescriptionPreview", () => {
    expect(DEFAULT_GIT_CLIENT.prDescriptionPreview).toBe(fetchGitDeliveryPrDescriptionPreview);
  });

  it("prDescriptionApprove is fetchGitDeliveryPrDescriptionApprove", () => {
    expect(DEFAULT_GIT_CLIENT.prDescriptionApprove).toBe(fetchGitDeliveryPrDescriptionApprove);
  });

  it("prDescriptionApply is fetchGitDeliveryPrDescriptionApply", () => {
    expect(DEFAULT_GIT_CLIENT.prDescriptionApply).toBe(fetchGitDeliveryPrDescriptionApply);
  });

  it("prDescriptionStatus is fetchGitDeliveryPrDescriptionStatus", () => {
    expect(DEFAULT_GIT_CLIENT.prDescriptionStatus).toBe(fetchGitDeliveryPrDescriptionStatus);
  });
});

// ─── Label maps ───────────────────────────────────────────────────────────────

describe("warningLabel", () => {
  it("maps mixed-scope", () => {
    expect(warningLabel("mixed-scope")).toContain("Mixed scope");
  });

  it("maps wip-marker", () => {
    expect(warningLabel("wip-marker")).toContain("Work-in-progress");
  });

  it("maps large-change", () => {
    expect(warningLabel("large-change")).toContain("Large change");
  });

  it("maps empty-body", () => {
    expect(warningLabel("empty-body")).toBeTruthy();
  });

  it("maps non-conventional-subject", () => {
    expect(warningLabel("non-conventional-subject")).toBeTruthy();
  });
});

describe("violationLabel", () => {
  it("maps empty-subject", () => {
    expect(violationLabel("empty-subject")).toContain("empty");
  });

  it("maps missing-conventional-prefix", () => {
    expect(violationLabel("missing-conventional-prefix")).toContain("conventional");
  });

  it("maps disallowed-type", () => {
    expect(violationLabel("disallowed-type")).toBeTruthy();
  });

  it("maps message-too-large", () => {
    expect(violationLabel("message-too-large")).toContain("too large");
  });

  it("maps subject-too-long", () => {
    expect(violationLabel("subject-too-long")).toContain("too long");
  });

  it("maps missing-issue-key", () => {
    expect(violationLabel("missing-issue-key")).toBeTruthy();
  });

  it("maps missing-signoff", () => {
    expect(violationLabel("missing-signoff")).toContain("Signed-off-by");
  });
});

describe("STATUS_LABEL", () => {
  it("covers all five mutation statuses", () => {
    expect(STATUS_LABEL["succeeded"]).toBeTruthy();
    expect(STATUS_LABEL["blocked"]).toBeTruthy();
    expect(STATUS_LABEL["approval-required"]).toBeTruthy();
    expect(STATUS_LABEL["failed"]).toBeTruthy();
    expect(STATUS_LABEL["recovery-required"]).toBeTruthy();
  });

  it("succeeded maps to a readable word", () => {
    expect(STATUS_LABEL["succeeded"]).toBe("Succeeded");
  });

  it("blocked maps to a readable word", () => {
    expect(STATUS_LABEL["blocked"]).toBe("Blocked");
  });
});

// ─── formatGitError ───────────────────────────────────────────────────────────

describe("formatGitError", () => {
  it("extracts message and code from ApiError", () => {
    const err = new ApiError("UNAUTHORIZED", "Not authorised", 401);
    expect(formatGitError(err)).toBe("Not authorised (UNAUTHORIZED)");
  });

  it("extracts message from a plain Error", () => {
    expect(formatGitError(new Error("timeout"))).toBe("timeout");
  });

  it("falls back for unknown thrown value (string)", () => {
    expect(formatGitError("something strange")).toBe("An unexpected error occurred.");
  });

  it("falls back for null", () => {
    expect(formatGitError(null)).toBe("An unexpected error occurred.");
  });

  it("falls back for undefined", () => {
    expect(formatGitError(undefined)).toBe("An unexpected error occurred.");
  });

  it("falls back for a plain object (not an Error)", () => {
    expect(formatGitError({ code: 500 })).toBe("An unexpected error occurred.");
  });
});

// ─── useGitActions — seqRef stale-guard ───────────────────────────────────────

describe("useGitActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeSeamClient(overrides: Partial<GitClientSeam> = {}): GitClientSeam {
    return {
      listRepositories: vi.fn(async () => ({ projects: [] })),
      registerRepository: vi.fn(async () => ({
        project: {
          path: "/r",
          name: "r",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      })),
      reconnectRepository: vi.fn(async (path) => ({
        project: {
          path,
          name: "r",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
          workspaceAvailable: true,
        },
      })),
      initializeRepository: vi.fn<GitClientSeam["initializeRepository"]>(),
      cloneRepository: vi.fn(async () => ({
        project: {
          path: "/r",
          name: "r",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      })),
      listBranches: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: "/r",
        available: true,
        state: "available" as const,
        branches: [],
        truncated: false,
      })),
      getStatus: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: "/r",
        state: "available" as const,
        available: true,
        detached: false,
        clean: true,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictedCount: 0,
        changes: [],
        truncated: false,
        maxChanges: 50,
      })),
      getSummary: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: "/r",
        state: "available" as const,
        available: true,
        branch: "main",
        detached: false,
        ahead: 0,
        behind: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictedCount: 0,
        clean: true,
        remotes: [],
        truncated: false,
      })),
      getHistory: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: "/r",
        state: "available" as const,
        available: true,
        entries: [],
        limit: 50,
        skip: 0,
        truncated: false,
      })),
      getRemotes: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: "/r",
        state: "available" as const,
        available: true,
        remotes: [],
        truncated: false,
      })),
      getDiff: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: "/r",
        state: "available" as const,
        available: true,
        scope: "all" as const,
        diff: "",
        truncated: false,
        maxBytes: 131072,
      })),
      getStructuredDiff: vi.fn<GitClientSeam["getStructuredDiff"]>(),
      // Carry-forward mutation stubs — not exercised here; typed against the real seam
      // method signatures so the fixtures stay sound without `any`.
      branchCreate: vi.fn<GitClientSeam["branchCreate"]>(async () => ({
        schemaVersion: "1",
        status: "succeeded",
        actionKind: "branch-create",
      })),
      branchSwitch: vi.fn<GitClientSeam["branchSwitch"]>(async () => ({
        schemaVersion: "1",
        status: "succeeded",
        actionKind: "branch-switch",
      })),
      stage: vi.fn<GitClientSeam["stage"]>(async () => ({
        schemaVersion: "1",
        status: "succeeded",
        actionKind: "stage",
      })),
      unstage: vi.fn<GitClientSeam["unstage"]>(async () => ({
        schemaVersion: "1",
        status: "succeeded",
        actionKind: "unstage",
      })),
      // commitPreview/pushPreview are not driven by these tests (runPreview is never called);
      // a bare typed mock satisfies the seam type without fabricating a full preview envelope.
      commitPreview: vi.fn<GitClientSeam["commitPreview"]>(),
      commitDraft: vi.fn<GitClientSeam["commitDraft"]>(async () => ({
        schemaVersion: "1",
        status: "succeeded",
        source: "model",
        suggestedMessage: "chore: update staged changes\n\nBody.",
        summary: { stagedFileCount: 1, areaCount: 1, areas: ["src"], touchesTests: false },
      })),
      commitExecute: vi.fn<GitClientSeam["commitExecute"]>(async () => ({
        schemaVersion: "1",
        status: "succeeded",
        actionKind: "commit",
      })),
      commitPropose: vi.fn<GitClientSeam["commitPropose"]>(async () => ({
        schemaVersion: "1",
        status: "succeeded",
        actionKind: "commit",
      })),
      syncPreview: vi.fn<GitClientSeam["syncPreview"]>(),
      syncExecute: vi.fn<GitClientSeam["syncExecute"]>(),
      pushPreview: vi.fn<GitClientSeam["pushPreview"]>(),
      pushExecute: vi.fn<GitClientSeam["pushExecute"]>(async () => ({
        schemaVersion: "1",
        status: "succeeded",
        actionKind: "push",
      })),
      pushPropose: vi.fn<GitClientSeam["pushPropose"]>(async () => ({
        schemaVersion: "1",
        status: "succeeded",
        actionKind: "push",
      })),
      prPreview: vi.fn<GitClientSeam["prPreview"]>(),
      prApprove: vi.fn<GitClientSeam["prApprove"]>(),
      prExecute: vi.fn<GitClientSeam["prExecute"]>(),
      prDescriptionPreview: vi.fn<GitClientSeam["prDescriptionPreview"]>(),
      prDescriptionApprove: vi.fn<GitClientSeam["prDescriptionApprove"]>(),
      prDescriptionApply: vi.fn<GitClientSeam["prDescriptionApply"]>(),
      prDescriptionStatus: vi.fn<GitClientSeam["prDescriptionStatus"]>(),
      mergePreview: vi.fn<GitClientSeam["mergePreview"]>(),
      mergeApprove: vi.fn<GitClientSeam["mergeApprove"]>(),
      mergeExecute: vi.fn<GitClientSeam["mergeExecute"]>(),
      ...overrides,
    };
  }

  function makePreview(
    stagedFileCount: number,
    overrides: Partial<GitDeliveryCommitPreviewResponse> = {},
  ): GitDeliveryCommitPreviewResponse {
    return {
      schemaVersion: "1",
      summary: { stagedFileCount, areaCount: 1, areas: ["src"], touchesTests: false },
      intent: { warnings: [], mixedScope: false, isWip: false },
      messageValidation: { ok: true },
      preflightFindingCodes: [],
      signatureRequirement: "not-required",
      policyOutcome: "allowed",
      ...overrides,
    };
  }

  it("initial flow state is not busy, no outcome, no error", () => {
    const client = makeSeamClient();
    const { result } = renderHook(() => useGitActions(client, "/repo"));
    expect(result.current.flow.busy).toBe(false);
    expect(result.current.flow.outcome).toBeNull();
    expect(result.current.flow.error).toBeNull();
  });

  it("runMutation sets busy=true then resolves outcome on success", async () => {
    const client = makeSeamClient();
    const { result } = renderHook(() => useGitActions(client, "/repo"));

    const successOutcome = {
      schemaVersion: "1" as const,
      status: "succeeded" as const,
      actionKind: "commit",
    };

    act(() => {
      result.current.runMutation(async () => successOutcome);
    });

    expect(result.current.flow.busy).toBe(true);

    await waitFor(() => expect(result.current.flow.busy).toBe(false));
    expect(result.current.flow.outcome).toStrictEqual(successOutcome);
    expect(result.current.flow.error).toBeNull();
  });

  it("invalidates the mutation's repository after every outcome that may have executed", async (): Promise<void> => {
    const client = makeSeamClient();
    const listener = vi.fn<(event: Event) => void>();
    window.addEventListener(GIT_REPOSITORY_STATE_INVALIDATED_EVENT, listener);
    const { result } = renderHook(() => useGitActions(client, "/repo"));
    const outcomes: readonly GitMutationOutcome[] = [
      { schemaVersion: "1", status: "succeeded", actionKind: "stage" },
      { schemaVersion: "1", status: "failed", actionKind: "commit" },
      { schemaVersion: "1", status: "recovery-required", actionKind: "push" },
    ];

    try {
      for (const outcome of outcomes) {
        act((): void => {
          result.current.runMutation(async (): Promise<GitMutationOutcome> => outcome);
        });
        await waitFor((): void => expect(result.current.flow.busy).toBe(false));
      }
      act((): void => {
        result.current.runMutation(async (): Promise<GitMutationOutcome> => ({
          schemaVersion: "1",
          status: "blocked",
          actionKind: "stage",
        }));
      });
      await waitFor((): void => expect(result.current.flow.busy).toBe(false));
      expect(listener).toHaveBeenCalledTimes(3);
      expect(
        listener.mock.calls.map(([event]): string | null =>
          gitRepositoryStateInvalidationRoot(event),
        ),
      ).toEqual(["/repo", "/repo", "/repo"]);
    } finally {
      window.removeEventListener(GIT_REPOSITORY_STATE_INVALIDATED_EVENT, listener);
    }
  });

  it("invalidates the original repository when a mutation settles after a repository switch", async (): Promise<void> => {
    let resolveMutation!: (outcome: GitMutationOutcome) => void;
    const pendingMutation = new Promise<GitMutationOutcome>((resolve): void => {
      resolveMutation = resolve;
    });
    const listener = vi.fn<(event: Event) => void>();
    window.addEventListener(GIT_REPOSITORY_STATE_INVALIDATED_EVENT, listener);
    const client = makeSeamClient();
    const { result, rerender } = renderHook(
      ({ projectId }: { readonly projectId: string }): ReturnType<typeof useGitActions> =>
        useGitActions(client, projectId),
      { initialProps: { projectId: "/repo-a" } },
    );

    try {
      act((): void =>
        result.current.runMutation((): Promise<GitMutationOutcome> => pendingMutation),
      );
      rerender({ projectId: "/repo-b" });
      await act(async (): Promise<void> => {
        resolveMutation({ schemaVersion: "1", status: "succeeded", actionKind: "commit" });
        await pendingMutation;
      });

      expect(listener).toHaveBeenCalledOnce();
      expect(
        gitRepositoryStateInvalidationRoot(listener.mock.calls[0]?.[0] ?? new Event("missing")),
      ).toBe("/repo-a");
    } finally {
      window.removeEventListener(GIT_REPOSITORY_STATE_INVALIDATED_EVENT, listener);
    }
  });

  it("runMutation sets busy=false and populates error when the op rejects", async () => {
    const client = makeSeamClient();
    const { result } = renderHook(() => useGitActions(client, "/repo"));

    act(() => {
      result.current.runMutation(async () => {
        throw new Error("commit failed");
      });
    });

    await waitFor(() => expect(result.current.flow.busy).toBe(false));
    expect(result.current.flow.error).toBe("commit failed");
    expect(result.current.flow.outcome).toBeNull();
  });

  it("stale-guard: superseded mutation result is discarded (only latest wins)", async () => {
    const client = makeSeamClient();
    const { result } = renderHook(() => useGitActions(client, "/repo"));

    let resolveFirst!: () => void;
    const firstDone = new Promise<void>((res) => {
      resolveFirst = res;
    });

    const firstOutcome = {
      schemaVersion: "1" as const,
      status: "succeeded" as const,
      actionKind: "first",
    };
    const secondOutcome = {
      schemaVersion: "1" as const,
      status: "succeeded" as const,
      actionKind: "second",
    };

    // Start first mutation — it waits
    act(() => {
      result.current.runMutation(async () => {
        await firstDone;
        return firstOutcome;
      });
    });

    // Immediately start second mutation (increments seqRef; first is now stale)
    act(() => {
      result.current.runMutation(async () => secondOutcome);
    });

    await waitFor(() => expect(result.current.flow.busy).toBe(false));

    // Resolve the first (stale) mutation — its outcome must be ignored
    act(() => resolveFirst());

    // Allow microtasks to drain
    await act(async () => {
      await new Promise((res) => setTimeout(res, 20));
    });

    // The second outcome must win; the first stale outcome must NOT replace it
    expect(result.current.flow.outcome?.actionKind).toBe("second");
  });

  it("stale-guard: superseded preview result is discarded (only latest draft wins)", async () => {
    let resolveFirst!: (value: GitDeliveryCommitPreviewResponse) => void;
    const firstPreview = new Promise<GitDeliveryCommitPreviewResponse>((res) => {
      resolveFirst = res;
    });
    const client = makeSeamClient({
      commitPreview: vi
        .fn<GitClientSeam["commitPreview"]>()
        .mockImplementationOnce(() => firstPreview)
        .mockResolvedValueOnce(makePreview(2)),
    });
    const { result } = renderHook(() => useGitActions(client, "/repo"));

    act(() => result.current.runPreview("feat: old"));
    act(() => result.current.runPreview("feat: new"));

    await waitFor(() => expect(result.current.previewDraft).toBe("feat: new"));
    expect(result.current.preview?.summary.stagedFileCount).toBe(2);

    await act(async () => {
      resolveFirst(makePreview(1));
      await new Promise((res) => setTimeout(res, 20));
    });

    expect(result.current.previewDraft).toBe("feat: new");
    expect(result.current.preview?.summary.stagedFileCount).toBe(2);
  });

  it("reset invalidates an in-flight preview", async () => {
    let resolvePreview!: (value: GitDeliveryCommitPreviewResponse) => void;
    const pendingPreview = new Promise<GitDeliveryCommitPreviewResponse>((res) => {
      resolvePreview = res;
    });
    const client = makeSeamClient({
      commitPreview: vi.fn<GitClientSeam["commitPreview"]>(() => pendingPreview),
    });
    const { result } = renderHook(() => useGitActions(client, "/repo"));

    act(() => result.current.runPreview("feat: old"));
    act(() => result.current.reset());

    await act(async () => {
      resolvePreview(makePreview(1));
      await new Promise((res) => setTimeout(res, 20));
    });

    expect(result.current.preview).toBeNull();
    expect(result.current.previewDraft).toBeNull();
  });

  it("formatGitError is used when the op rejects with an ApiError", async () => {
    const client = makeSeamClient();
    const { result } = renderHook(() => useGitActions(client, "/repo"));

    act(() => {
      result.current.runMutation(async () => {
        throw new ApiError("FORBIDDEN", "Access denied", 403);
      });
    });

    await waitFor(() => expect(result.current.flow.error).toBe("Access denied (FORBIDDEN)"));
  });
});
