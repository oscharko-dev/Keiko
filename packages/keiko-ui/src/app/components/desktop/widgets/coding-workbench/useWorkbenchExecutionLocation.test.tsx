import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import { ApiError } from "@/lib/api";
import { notifyCodingAppSessionChanged } from "@/lib/coding-app-session-client";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { WorkbenchSlotProvider } from "@/lib/workbench-slot";
import { useLayoutEffect, useState, type ReactNode } from "react";

import {
  useRecordedWorkPlace,
  useWorkbenchExecutionLocation,
  type WorkbenchExecutionLocationState,
} from "./useWorkbenchExecutionLocation";
import {
  lastWorktreeOf,
  startPlaceOf,
  workPlacesAfter,
  workPlacesRefused,
  type StartPlaceQuestion,
  type WorkPlaceRecord,
} from "./workbenchWorkPlace";

const mocks = vi.hoisted(() => ({
  fetchGitStatus: vi.fn(),
  fetchProjects: vi.fn(),
  selectLocalCheckout: vi.fn(),
  selectFolderWorkspace: vi.fn(),
  bindVerifiedTaskWorkspace: vi.fn(),
}));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  fetchGitStatus: mocks.fetchGitStatus,
  fetchProjects: mocks.fetchProjects,
}));
vi.mock("@/lib/task-workspace-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/task-workspace-api")>()),
  selectLocalCheckout: mocks.selectLocalCheckout,
}));
vi.mock("@/lib/verified-task-workspace-binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/verified-task-workspace-binding")>()),
  bindVerifiedTaskWorkspace: mocks.bindVerifiedTaskWorkspace,
  selectFolderWorkspace: mocks.selectFolderWorkspace,
}));
vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

const refresh = vi.fn(() => Promise.resolve(true));
const managed = {
  repositoryRoot: "/repo",
  baseBranch: "main",
  executionLocation: "worktree",
} as WorkspaceInstance;

beforeEach(() => {
  mocks.fetchProjects.mockResolvedValue({ projects: [] });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const heldCheckout = {
  root: "/repo",
  branch: "main",
  location: "local" as const,
  activeInstance: {
    ...managed,
    workspaceId: "workspace-1",
    executionLocation: "local",
    taskBranch: "main",
  } as WorkspaceInstance,
  workspaceLoading: false,
  workspaceError: false,
  branchLoading: false,
  branchError: false,
  branchDenied: false,
  runIsActive: false,
  folderMode: false,
  refresh,
};

const worktreeOfTheWindow = {
  ...managed,
  workspaceId: "workspace-wt",
  taskBranch: "keiko/task",
} as WorkspaceInstance;

const NEW_WINDOW: WorkPlaceRecord = {
  complete: true,
  worktreeRoots: [],
  localRoots: [],
  openRoots: [],
};

interface FollowingWindow {
  readonly instance: WorkspaceInstance | null;
  readonly selected?: "local" | "worktree";
  /** The repositories in whose worktree the window worked; the rest of its record is empty. */
  readonly saved?: readonly string[];
  /** A window from a version that kept no record. */
  readonly older?: boolean;
  readonly branchError?: boolean;
  readonly loading?: boolean;
  readonly root?: string;
  readonly branch?: string;
  /** The root is an ordinary folder. */
  readonly folder?: boolean;
  /** The person answered: the host writes their choice into the record. */
  readonly answered?: boolean;
  /** The whole record, for a window that also knows which worktree it was. */
  readonly record?: WorkPlaceRecord;
}

// The window's own composition: what it remembers, which location follows from it, what is bound.
function useFollowingWindow(window: FollowingWindow): ReturnType<
  typeof useWorkbenchExecutionLocation
> & {
  readonly location: "local" | "worktree";
  readonly record: WorkPlaceRecord;
} {
  const { instance, selected, loading = false, root = "/repo", branchError = false } = window;
  const [record, setRecord] = useState<WorkPlaceRecord>({
    ...NEW_WINDOW,
    complete: window.older !== true,
    worktreeRoots: window.saved ?? [],
    ...window.record,
  });
  const { location, question, resumes } = startPlaceOf({
    root,
    branch: window.branch,
    folder: window.folder === true,
    // As the window host does: a refusal ends the saved choice as well.
    selected:
      record.openRoots.includes(root) && selected === "local" && window.answered !== true
        ? undefined
        : selected,
    instance,
    offered: undefined,
    record,
  });
  useRecordedWorkPlace(instance, root, selected, record, setRecord);
  const state = useWorkbenchExecutionLocation({
    ...heldCheckout,
    root,
    branch: window.branch,
    location,
    folderMode: window.folder === true,
    activeInstance: instance,
    question,
    resumes,
    lastWorktree: lastWorktreeOf(record, root),
    workspaceLoading: loading,
    branchError,
    onPlaceRefused: (refused, place) => {
      setRecord((current) => workPlacesRefused(current, refused, place));
    },
  });
  return { ...state, location, record };
}

// #4931: the server drops a worktree it cannot prove any more. The window that followed it had no
// selection of its own, took Local as the default and bound the person's own checkout by itself.
describe("a window whose worktree is gone", () => {
  beforeEach(() => {
    mocks.fetchGitStatus.mockResolvedValue({ available: true, branch: "main" });
    mocks.selectLocalCheckout.mockResolvedValue({});
    mocks.bindVerifiedTaskWorkspace.mockResolvedValue({ ok: true });
  });

  async function settle(): Promise<void> {
    await act(async () => Promise.resolve());
    await act(async () => Promise.resolve());
  }

  function expectNothingBound(): void {
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTaskWorkspace).not.toHaveBeenCalled();
  }

  it("never moves to the person's own checkout by itself", async () => {
    const { result, rerender } = renderHook(useFollowingWindow, {
      initialProps: { instance: worktreeOfTheWindow } as FollowingWindow,
    });
    await settle();
    expect(result.current).toMatchObject({
      location: "worktree",
      ready: true,
      question: undefined,
    });

    rerender({ instance: null });
    await settle();
    expectNothingBound();
    expect(result.current).toMatchObject({
      location: "worktree",
      ready: false,
      pending: false,
      error: false,
      question: "lost",
    });
  });

  it("still waits for the person after a reload, also when they once chose a worktree", async () => {
    for (const selected of [undefined, "worktree"] as const) {
      const props: FollowingWindow = {
        instance: null,
        saved: ["/repo"],
        ...(selected === undefined ? {} : { selected }),
      };
      const { result, rerender, unmount } = renderHook(useFollowingWindow, {
        initialProps: { ...props, loading: true } as FollowingWindow,
      });
      await settle();
      expect(result.current.question).toBeUndefined();
      rerender(props);
      await settle();
      expectNothingBound();
      expect(result.current).toMatchObject({ ready: false, question: "lost" });
      unmount();
    }
  });

  it("binds a new worktree beside the lost one when the person asks for it", async () => {
    const props: FollowingWindow = { instance: null, saved: ["/repo"] };
    const { result, rerender } = renderHook(useFollowingWindow, { initialProps: props });
    await settle();
    act(() => result.current.requestFreshWorktree());
    await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
    expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        root: "/repo",
        baseBranch: "main",
        // Never the branch's own task id: that one names the worktree that is gone.
        taskId: expect.stringMatching(/^coding-workbench-main-./u) as string,
      }),
    );
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    rerender({ ...props, instance: worktreeOfTheWindow });
    await settle();
    expect(result.current).toMatchObject({ ready: true, question: undefined });
  });

  it("offers the choice again when the new worktree could not be made", async () => {
    mocks.bindVerifiedTaskWorkspace.mockResolvedValue({ ok: false, stage: "provision" });
    const { result } = renderHook(useFollowingWindow, {
      initialProps: { instance: null, saved: ["/repo"] } as FollowingWindow,
    });
    await settle();
    act(() => result.current.requestFreshWorktree());
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.question).toBeUndefined();
    act(() => result.current.retrySelection());
    await waitFor(() => expect(result.current.question).toBe("lost"));
    expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce();
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
  });

  it("works in the person's own checkout once they choose it", async () => {
    const props: FollowingWindow = { instance: null, saved: ["/repo"] };
    const { result, rerender } = renderHook(useFollowingWindow, { initialProps: props });
    await settle();
    act(() => {
      result.current.requestSelection({ kind: "location", root: "/repo", location: "local" });
      rerender({ ...props, selected: "local" });
    });
    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
    expect(mocks.bindVerifiedTaskWorkspace).not.toHaveBeenCalled();
    rerender({ ...props, selected: "local", instance: heldCheckout.activeInstance });
    await settle();
    expect(result.current).toMatchObject({ ready: true, question: undefined });
  });

  it("keeps the Local default for a window that never worked in a worktree", async () => {
    const { result } = renderHook(useFollowingWindow, {
      initialProps: { instance: null } as FollowingWindow,
    });
    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
    expect(result.current).toMatchObject({ location: "local", question: undefined });
  });

  // The server knows where a Workbench worked, also when its window does not. Only what the person
  // does now overrules that, never a record or a choice saved earlier (#4931).
  describe("when the server knows of a worktree the window does not", () => {
    const refusal = (): ApiError =>
      new ApiError("PLACE_CHOICE_REQUIRED", "Choose where to work.", 409);
    const chosen = expect.objectContaining({ root: "/repo", placeChosen: true });

    it.each([
      ["its record", undefined],
      ["a saved choice", "local"],
    ] as const)("asks after a start from %s was refused", async (_what, selected) => {
      mocks.selectLocalCheckout.mockRejectedValueOnce(refusal());
      const props: FollowingWindow =
        selected === undefined ? { instance: null } : { instance: null, selected };
      const { result, rerender } = renderHook(useFollowingWindow, { initialProps: props });
      await waitFor(() => expect(result.current.question).toBe("unknown"));
      expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce();
      expect(mocks.selectLocalCheckout.mock.calls[0]?.[0]).not.toHaveProperty("placeChosen");
      expect(result.current).toMatchObject({ error: false, ready: false, location: "worktree" });
      expect(vi.mocked(reportClientDiagnostic).mock.calls.join("\n")).not.toMatch(/failed/u);
      await settle();
      expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce();
      expect(mocks.bindVerifiedTaskWorkspace).not.toHaveBeenCalled();

      act(() => {
        result.current.requestSelection({ kind: "location", root: "/repo", location: "local" });
        rerender({ ...props, instance: null, selected: "local", answered: true });
      });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(2));
      expect(mocks.selectLocalCheckout).toHaveBeenLastCalledWith(chosen);
    });

    it("keeps the person's choice theirs when it is sent again after a failure", async () => {
      const props: FollowingWindow = { instance: null, saved: ["/repo"] };
      const { result, rerender } = renderHook(useFollowingWindow, { initialProps: props });
      await settle();
      mocks.selectLocalCheckout.mockRejectedValueOnce(new Error("The connection was lost."));
      act(() => {
        result.current.requestSelection({ kind: "location", root: "/repo", location: "local" });
        rerender({ ...props, selected: "local" });
      });
      await waitFor(() => expect(result.current.error).toBe(true));
      act(() => result.current.retrySelection());
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(2));
      expect(mocks.selectLocalCheckout).toHaveBeenNthCalledWith(1, chosen);
      expect(mocks.selectLocalCheckout).toHaveBeenNthCalledWith(2, chosen);
    });

    // The answer was given, no request had opened the folder yet, and the branch was the next click.
    it("keeps the person's choice when they pick a branch after a failure", async () => {
      const props: FollowingWindow = { instance: null, saved: ["/repo"] };
      const { result, rerender } = renderHook(useFollowingWindow, { initialProps: props });
      await settle();
      mocks.selectLocalCheckout.mockRejectedValueOnce(new Error("The connection was lost."));
      act(() => {
        result.current.requestSelection({ kind: "location", root: "/repo", location: "local" });
        rerender({ ...props, selected: "local" });
      });
      await waitFor(() => expect(result.current.error).toBe(true));
      const pickBranch = (branch: string, instance: FollowingWindow["instance"]): void => {
        act(() => {
          result.current.requestSelection({ kind: "branch", root: "/repo", branch });
          rerender({ ...props, selected: "local", branch, instance });
        });
      };
      pickBranch("feature", null);
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(2));
      expect(mocks.selectLocalCheckout).toHaveBeenLastCalledWith(chosen);
      // Once the folder is open the choice is used up: a later branch is only a branch.
      rerender({
        ...props,
        selected: "local",
        branch: "feature",
        instance: { ...heldCheckout.activeInstance, taskBranch: "feature" },
      });
      await settle();
      pickBranch("later", { ...heldCheckout.activeInstance, taskBranch: "feature" });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(3));
      expect(mocks.selectLocalCheckout.mock.lastCall?.[0]).not.toHaveProperty("placeChosen");
    });

    it("forgets a choice of Local once the person asks for a worktree instead", async () => {
      const props: FollowingWindow = { instance: null, saved: ["/repo"] };
      const { result, rerender } = renderHook(useFollowingWindow, { initialProps: props });
      await settle();
      const lost = new Error("The connection was lost.");
      mocks.selectLocalCheckout.mockRejectedValueOnce(lost);
      act(() => {
        result.current.requestSelection({ kind: "location", root: "/repo", location: "local" });
        rerender({ ...props, selected: "local" });
      });
      await waitFor(() => expect(result.current.error).toBe(true));
      mocks.bindVerifiedTaskWorkspace.mockRejectedValueOnce(lost);
      rerender({ ...props, selected: "worktree" });
      act(() => result.current.requestFreshWorktree());
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
      await waitFor(() => expect(result.current.error).toBe(true));
      act(() => {
        result.current.requestSelection({ kind: "branch", root: "/repo", branch: "feature" });
        rerender({ ...props, selected: "local", branch: "feature" });
      });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(2));
      expect(mocks.selectLocalCheckout.mock.lastCall?.[0]).not.toHaveProperty("placeChosen");
    });

    // The lists take a choice at any time, also while the read after a bind still runs. What that
    // read brings is the answer to the older request, never the person's newer choice.
    it.each([
      ["a branch", "feature"],
      ["Local", undefined],
    ] as const)("keeps %s chosen while another workspace was being read", async (_what, branch) => {
      const props: FollowingWindow = { instance: worktreeOfTheWindow, selected: "worktree" };
      const { result, rerender } = renderHook(useFollowingWindow, {
        initialProps: { ...props, loading: true } as FollowingWindow,
      });
      await settle();
      const picked: FollowingWindow = {
        ...props,
        selected: "local",
        ...(branch === undefined ? {} : { branch }),
      };
      act(() => {
        result.current.requestSelection(
          branch === undefined
            ? { kind: "location", root: "/repo", location: "local" }
            : { kind: "branch", root: "/repo", branch },
        );
        rerender({ ...picked, loading: true });
      });
      const other = { ...worktreeOfTheWindow, workspaceId: "workspace-read" };
      rerender({ ...picked, instance: other });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
      const sent: unknown = mocks.selectLocalCheckout.mock.calls[0]?.[0];
      expect(sent).not.toHaveProperty("preserveCheckout");
      if (branch === undefined) expect(sent).toMatchObject({ placeChosen: true });
      else expect(sent).toMatchObject({ branch });
      // Its own workspace opened: the choice is used up and moves on no further.
      const own = { ...heldCheckout.activeInstance, taskBranch: branch ?? "main" };
      rerender({ ...picked, instance: own });
      await settle();
      act(() => {
        result.current.requestSelection({ kind: "branch", root: "/repo", branch: "later" });
        rerender({ ...picked, branch: "later", instance: own });
      });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(2));
      expect(mocks.selectLocalCheckout.mock.lastCall?.[0]).not.toHaveProperty("placeChosen");
    });

    // The read ended and brought nothing, and the choice still waits. A workspace opened after that
    // is a newer act, so the waiting branch is sent as the window's own and never switches a folder.
    it.each([
      ["the branch read failed", { branchError: true }],
      ["a run was active", { runIsActive: true }],
      ["the place question was open", { question: "lost" as const }],
    ])("ends a choice that could not be sent because %s", async (_why, blocked) => {
      const initial = { ...heldCheckout, workspaceLoading: true, ...blocked };
      const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
        initialProps: initial as Parameters<typeof useWorkbenchExecutionLocation>[0],
      });
      act(() => {
        result.current.requestSelection({ kind: "branch", root: "/repo", branch: "feature" });
        rerender({ ...initial, branch: "feature" });
      });
      rerender({ ...initial, branch: "feature", workspaceLoading: false });
      await settle();
      rerender({ ...heldCheckout, branch: "feature", activeInstance: worktreeOfTheWindow });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
      expect(mocks.selectLocalCheckout.mock.calls[0]?.[0]).toMatchObject({
        branch: "feature",
        preserveCheckout: true,
      });
    });

    it("uses a choice of Local up once its folder opened, also with a branch picked since", async () => {
      let endRead: (read: boolean) => void = () => undefined;
      refresh.mockImplementationOnce(() => new Promise((resolve) => (endRead = resolve)));
      const initial = {
        ...heldCheckout,
        location: "worktree" as "local" | "worktree",
        activeInstance: worktreeOfTheWindow,
      };
      const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
        initialProps: initial,
      });
      await settle();
      const local = { ...initial, location: "local" as const };
      act(() => {
        result.current.requestSelection({ kind: "location", root: "/repo", location: "local" });
        rerender(local);
      });
      await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      expect(mocks.selectLocalCheckout.mock.lastCall?.[0]).toMatchObject({ placeChosen: true });
      const opened = { ...local, branch: "feature", activeInstance: heldCheckout.activeInstance };
      act(() => {
        result.current.requestSelection({ kind: "branch", root: "/repo", branch: "feature" });
        rerender({ ...local, branch: "feature" });
      });
      await act(async () => {
        rerender(opened);
        endRead(true);
        await Promise.resolve();
      });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(2));
      expect(mocks.selectLocalCheckout.mock.lastCall?.[0]).toMatchObject({ branch: "feature" });
      expect(mocks.selectLocalCheckout.mock.lastCall?.[0]).not.toHaveProperty("placeChosen");
    });

    // The reported order: the move to Local is bound, its read still runs, the person picks a branch.
    it("sends a branch picked during the read after a bind as the person's choice", async () => {
      let endRead: (read: boolean) => void = () => undefined;
      refresh.mockImplementationOnce(() => new Promise((resolve) => (endRead = resolve)));
      const initial = { ...heldCheckout, activeInstance: worktreeOfTheWindow, branch: "main" };
      const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
        initialProps: initial,
      });
      await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      act(() => {
        result.current.requestSelection({ kind: "branch", root: "/repo", branch: "feature" });
        rerender({ ...initial, branch: "feature" });
      });
      await act(async () => {
        rerender({
          ...initial,
          branch: "feature",
          activeInstance: heldCheckout.activeInstance,
        });
        endRead(true);
        await Promise.resolve();
      });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(2));
      expect(mocks.selectLocalCheckout.mock.lastCall?.[0]).toMatchObject({ branch: "feature" });
      expect(mocks.selectLocalCheckout.mock.lastCall?.[0]).not.toHaveProperty("preserveCheckout");
    });

    it("does not call a repository or a branch the person picked a choice of Local", async () => {
      const props: FollowingWindow = { instance: heldCheckout.activeInstance };
      const { result, rerender } = renderHook(useFollowingWindow, { initialProps: props });
      act(() => {
        result.current.requestSelection({ kind: "repository", root: "/other" });
        rerender({ ...props, root: "/other" });
      });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
      expect(mocks.selectLocalCheckout.mock.calls[0]?.[0]).not.toHaveProperty("placeChosen");
    });
  });

  // An ordinary folder is the person's own. A control that still offered a worktree there opened the
  // folder itself, in place of the worktree that was asked for (#4931).
  it("never opens an ordinary folder for a request that asked for a worktree", async () => {
    mocks.selectFolderWorkspace.mockResolvedValue({});
    const props: FollowingWindow = { instance: null, older: true, folder: true };
    const { result, rerender } = renderHook(useFollowingWindow, { initialProps: props });
    await settle();
    expect(result.current).toMatchObject({ location: "worktree", question: "folder" });
    act(() => result.current.requestFreshWorktree());
    await settle();
    act(() => {
      result.current.requestSelection({ kind: "location", root: "/repo", location: "worktree" });
      rerender({ ...props, selected: "worktree" });
    });
    await settle();
    expectNothingBound();
    expect(mocks.selectFolderWorkspace).not.toHaveBeenCalled();

    act(() => {
      result.current.requestSelection({ kind: "location", root: "/repo", location: "local" });
      rerender({ ...props, selected: "local" });
    });
    await waitFor(() => expect(mocks.selectFolderWorkspace).toHaveBeenCalledOnce());
    expect(mocks.selectFolderWorkspace.mock.calls[0]?.[0]).toMatchObject({ placeChosen: true });
  });

  it("records no question where the person has nothing to answer", async () => {
    const input = { ...heldCheckout, activeInstance: null, location: "worktree" as const };
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: { ...input, folderMode: true, question: "unsupported" as StartPlaceQuestion },
    });
    await settle();
    expect(result.current.question).toBe("unsupported");
    expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).not.toContain(
      "worktree-choice-asked",
    );
    rerender({ ...input, folderMode: true, question: "folder" });
    await settle();
    expect(JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls)).toContain(
      "worktree-choice-asked",
    );
  });

  it("names no place while the question cannot be shown, until a worktree is asked for", async () => {
    const props: FollowingWindow = { instance: null, saved: ["/repo"], branchError: true };
    const { result, rerender } = renderHook(useFollowingWindow, { initialProps: props });
    await settle();
    expect(result.current).toMatchObject({ question: undefined, placeOpen: true });
    rerender({ ...props, branchError: false });
    await settle();
    mocks.bindVerifiedTaskWorkspace.mockReturnValue(new Promise(() => undefined));
    act(() => result.current.requestFreshWorktree());
    await settle();
    expect(result.current).toMatchObject({ pending: true, placeOpen: false });
  });

  // 1.7.2 wrote nothing about where the window worked. Its default then opened the person's own folder.
  it("asks in a window from an older version, and picking a repository is no answer", async () => {
    const older: FollowingWindow = { instance: null, older: true };
    const { result, rerender } = renderHook(useFollowingWindow, { initialProps: older });
    await settle();
    expectNothingBound();
    expect(result.current).toMatchObject({ location: "worktree", question: "unknown" });
    act(() => {
      result.current.requestSelection({ kind: "repository", root: "/other" });
      rerender({ ...older, root: "/other" });
    });
    await settle();
    expectNothingBound();
    expect(result.current).toMatchObject({ location: "worktree", question: "unknown" });
    act(() => {
      result.current.requestSelection({ kind: "location", root: "/other", location: "local" });
      rerender({ ...older, root: "/other", selected: "local" });
    });
    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
    expect(mocks.bindVerifiedTaskWorkspace).not.toHaveBeenCalled();
  });

  const many = Array.from({ length: 16 }, (_, index) => `/r${String(index)}`);
  const LOCAL = heldCheckout.activeInstance;
  it.each([
    ["a worktree", {}, worktreeOfTheWindow, { worktreeRoots: ["/repo"] }],
    [
      "a worktree used again",
      { worktreeRoots: ["/other", "/repo"] },
      worktreeOfTheWindow,
      { worktreeRoots: ["/repo", "/other"] },
    ],
    [
      "a worktree after the checkout in place",
      { localRoots: ["/repo", "/other"] },
      worktreeOfTheWindow,
      { worktreeRoots: ["/repo"], localRoots: ["/other"] },
    ],
    // A forgotten worktree must not read as one that never was.
    [
      "no more than sixteen worktrees, and then nothing for certain",
      { worktreeRoots: many },
      worktreeOfTheWindow,
      { worktreeRoots: ["/repo", ...many.slice(0, 15)], complete: false },
    ],
    [
      "a checkout in place after a worktree",
      { worktreeRoots: ["/other", "/repo"] },
      LOCAL,
      { worktreeRoots: ["/other"], localRoots: ["/repo"] },
    ],
    ["a checkout in place", {}, LOCAL, { localRoots: ["/repo"] }],
  ] as const)("writes down where it works: %s", (_what, saved, instance, next) => {
    const onRecord = vi.fn();
    renderHook(() => {
      useRecordedWorkPlace(instance, "/repo", undefined, { ...NEW_WINDOW, ...saved }, onRecord);
    });
    expect(onRecord).toHaveBeenCalledExactlyOnceWith({ ...NEW_WINDOW, ...next });
  });

  // The choice is stored before the workspace follows it. Seen again in between, the old worktree
  // replaced the chosen Local, and the way back to the repository opened a worktree unasked.
  it.each([true, false])(
    "keeps a chosen Local while the worktree is still active: %s",
    (complete) => {
      const onRecord = vi.fn();
      const chosen = { complete, worktreeRoots: [], localRoots: ["/repo"], openRoots: [] };
      renderHook(() => {
        useRecordedWorkPlace(worktreeOfTheWindow, "/repo", "local", chosen, onRecord);
      });
      expect(onRecord).not.toHaveBeenCalled();
    },
  );

  // An older Keiko could move a window to Local unasked, so seeing it there is no choice.
  it.each([[{}], [{ worktreeRoots: ["/other", "/repo"] }]] as const)(
    "writes nothing down when it only sees an older window in Local: %j",
    (saved) => {
      const onRecord = vi.fn();
      renderHook(() => {
        const older = { ...NEW_WINDOW, complete: false, ...saved };
        useRecordedWorkPlace(LOCAL, "/repo", undefined, older, onRecord);
      });
      expect(onRecord).not.toHaveBeenCalled();
    },
  );

  // The answer about one repository says nothing about another: coming back opened the person's own
  // folder without a question.
  it("still asks after a visit to another repository", async () => {
    const lost: FollowingWindow = { instance: null, saved: ["/repo"] };
    const { result, rerender } = renderHook(useFollowingWindow, { initialProps: lost });
    await settle();
    expect(result.current.question).toBe("lost");
    const other = { ...heldCheckout.activeInstance, repositoryRoot: "/other" };
    rerender({ ...lost, root: "/other", instance: other });
    await settle();
    expect(result.current).toMatchObject({ location: "local", ready: true });
    rerender(lost);
    await settle();
    expectNothingBound();
    expect(result.current).toMatchObject({ location: "worktree", question: "lost" });
  });

  // The way back to the repository goes on in the worktree of before. The window cannot see whether
  // it is still there while another repository's workspace is active, so the server answers.
  describe("on the way back from another repository", () => {
    const elsewhere = { ...worktreeOfTheWindow, repositoryRoot: "/other" } as WorkspaceInstance;
    const back: FollowingWindow = { instance: elsewhere, saved: ["/repo"], branch: "main" };
    const gone = { ok: false, stage: "provision", code: "PLACE_CHOICE_REQUIRED" } as const;

    it.each([undefined, "worktree"] as const)(
      "asks instead of making the gone worktree again, chosen before: %s",
      async (selected) => {
        mocks.bindVerifiedTaskWorkspace.mockResolvedValueOnce(gone);
        const props = selected === undefined ? back : { ...back, selected };
        const { result, rerender } = renderHook(useFollowingWindow, { initialProps: props });
        await waitFor(() => expect(result.current.question).toBe("lost"));
        await settle();
        expect(result.current).toMatchObject({ error: false, ready: false, pending: false });
        expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ taskId: "coding-workbench-main", resumeOnly: true }),
        );
        expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();

        act(() => result.current.requestFreshWorktree());
        await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledTimes(2));
        const answer = mocks.bindVerifiedTaskWorkspace.mock.lastCall?.[0] as object;
        expect(answer).toMatchObject({
          taskId: expect.stringMatching(/^coding-workbench-main-./u) as string,
        });
        expect(answer).not.toHaveProperty("resumeOnly");
        rerender({ ...props, instance: worktreeOfTheWindow });
        await settle();
        expect(result.current).toMatchObject({ ready: true, question: undefined });
        expect(result.current.record).toMatchObject({ worktreeRoots: ["/repo"], openRoots: [] });
      },
    );

    // The branch of a cleaned-up worktree stays. A further worktree beside it is one nobody asked for.
    it("asks instead of making a further worktree when the task branch is taken", async () => {
      mocks.bindVerifiedTaskWorkspace.mockResolvedValue({ ...gone, code: "BRANCH_CONFLICT" });
      const { result } = renderHook(useFollowingWindow, { initialProps: back });
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalled());
      await settle();
      expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ taskId: "coding-workbench-main", resumeOnly: true }),
      );
      expect(result.current).toMatchObject({ question: "lost", error: false, ready: false });
      expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    });

    it("goes on without a question in a worktree that is still there", async () => {
      const { result, rerender } = renderHook(useFollowingWindow, { initialProps: back });
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
      rerender({ ...back, instance: worktreeOfTheWindow });
      await settle();
      expect(result.current).toMatchObject({ ready: true, question: undefined });
      expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce();
    });

    it("lets a worktree the person just chose be made", async () => {
      const first: FollowingWindow = { instance: elsewhere, saved: ["/repo"], selected: "local" };
      mocks.selectLocalCheckout.mockReturnValue(new Promise(() => undefined));
      const { result, rerender } = renderHook(useFollowingWindow, {
        initialProps: { ...first, loading: true } as FollowingWindow,
      });
      await settle();
      act(() => {
        result.current.requestSelection({ kind: "location", root: "/repo", location: "worktree" });
        rerender({ ...first, selected: "worktree" });
      });
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
      expect(mocks.bindVerifiedTaskWorkspace.mock.calls[0]?.[0]).not.toHaveProperty("resumeOnly");
    });
  });

  // The record named the repository only, so every way back asked for the branch's own task. After "New
  // worktree", a taken task branch or a task from Coding History that task is not the window's: the
  // window said that its worktree was gone and offered to make one more on every return.
  describe("on the way back to a worktree that is not the branch's own", () => {
    const elsewhere = { ...worktreeOfTheWindow, repositoryRoot: "/other" } as WorkspaceInstance;
    const gone = { ok: false, stage: "provision", code: "PLACE_CHOICE_REQUIRED" } as const;
    const worktree = (taskId: string, baseBranch = "main"): WorkspaceInstance =>
      ({ ...worktreeOfTheWindow, taskId, baseBranch }) as WorkspaceInstance;
    /** The person shows another repository's worktree, then picks this repository again. */
    async function comeBack(rerender: (props: FollowingWindow) => void): Promise<void> {
      rerender({ instance: elsewhere, root: "/other" });
      await settle();
      rerender({ instance: elsewhere });
    }
    const requested = (): object => mocks.bindVerifiedTaskWorkspace.mock.lastCall?.[0] as object;

    // As the server answers: it goes on in the tasks it has, and makes none for `resumeOnly`.
    function serverWith(...tasks: readonly string[]): void {
      mocks.bindVerifiedTaskWorkspace.mockImplementation(
        ({ taskId, resumeOnly }: { readonly taskId: string; readonly resumeOnly?: true }) =>
          Promise.resolve(resumeOnly !== true || tasks.includes(taskId) ? { ok: true } : gone),
      );
    }

    it.each([
      ["made beside a gone one", "coding-workbench-main-1a2b3c4d"],
      ["opened from Coding History", "PROJ-7 fix the login"],
    ])("goes on in the worktree it worked in: %s", async (_what, taskId) => {
      serverWith(taskId);
      const here: FollowingWindow = { instance: worktree(taskId) };
      const { result, rerender } = renderHook(useFollowingWindow, { initialProps: here });
      await settle();
      for (let visit = 1; visit <= 2; visit += 1) {
        await comeBack(rerender);
        await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledTimes(visit));
        await settle();
        expect(requested()).toMatchObject({ taskId, baseBranch: "main", resumeOnly: true });
        expect(result.current.question).toBeUndefined();
        rerender(here);
        await settle();
        expect(result.current).toMatchObject({ ready: true, question: undefined });
      }
    });

    it("follows the window to a new worktree of the same repository", async () => {
      serverWith("coding-workbench-main-new");
      const { rerender } = renderHook(useFollowingWindow, {
        initialProps: { instance: worktree("coding-workbench-main") } as FollowingWindow,
      });
      await settle();
      rerender({ instance: worktree("coding-workbench-main-new") });
      await settle();
      await comeBack(rerender);
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
      expect(requested()).toMatchObject({ taskId: "coding-workbench-main-new" });
    });

    // The repository moved on to another branch, or to none. The worktree keeps its own.
    it.each([
      { available: true, branch: "release" },
      { available: true, detached: true },
    ])("needs no branch of the repository to go on: %j", async (status) => {
      mocks.fetchGitStatus.mockResolvedValue(status);
      serverWith("coding-workbench-main-new");
      const { result, rerender } = renderHook(useFollowingWindow, {
        initialProps: { instance: worktree("coding-workbench-main-new") } as FollowingWindow,
      });
      await settle();
      await comeBack(rerender);
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
      await settle();
      expect(requested()).toMatchObject({
        taskId: "coding-workbench-main-new",
        baseBranch: "main",
      });
      expect(result.current).toMatchObject({ question: undefined });
      expect(mocks.fetchGitStatus).not.toHaveBeenCalled();
    });

    it("says that it is gone once the server does, and forgets it", async () => {
      serverWith("coding-workbench-main");
      const { result, rerender } = renderHook(useFollowingWindow, {
        initialProps: { instance: worktree("coding-workbench-main-new") } as FollowingWindow,
      });
      await settle();
      await comeBack(rerender);
      await waitFor(() => expect(result.current.question).toBe("lost"));
      await settle();
      expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce();
      expect(result.current.record).toMatchObject({ openRoots: ["/repo"], worktreeTasks: [] });
      act(() => result.current.requestFreshWorktree());
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledTimes(2));
      expect(requested()).toMatchObject({
        taskId: expect.stringMatching(/^coding-workbench-main-.{8}$/u) as string,
      });
      expect(requested()).not.toHaveProperty("resumeOnly");
    });

    it.each(["main", "release"])("returns to the %s worktree after Local", async (baseBranch) => {
      serverWith();
      const taskId = `coding-workbench-${baseBranch}-new`;
      const worked = workPlacesAfter(NEW_WINDOW, "/repo", "worktree", {
        root: "/repo",
        taskId,
        baseBranch,
      });
      const local: FollowingWindow = {
        instance: heldCheckout.activeInstance,
        selected: "local",
        record: workPlacesAfter(worked, "/repo", "local"),
      };
      const { result, rerender } = renderHook(useFollowingWindow, { initialProps: local });
      await settle();
      act(() => {
        result.current.requestSelection({ kind: "location", root: "/repo", location: "worktree" });
        rerender({ ...local, selected: "worktree" });
      });
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
      expect(requested()).toMatchObject({ taskId, baseBranch });
      expect(requested()).not.toHaveProperty("resumeOnly");
    });

    it("takes the branch's own worktree when the person chooses one of another branch", async () => {
      serverWith();
      const { result, rerender } = renderHook(useFollowingWindow, {
        initialProps: { instance: worktree("coding-workbench-main-new") } as FollowingWindow,
      });
      await settle();
      act(() => {
        result.current.requestSelection({ kind: "branch", root: "/repo", branch: "release" });
        rerender({ instance: worktree("coding-workbench-main-new"), branch: "release" });
      });
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
      expect(requested()).toMatchObject({
        taskId: "coding-workbench-release",
        baseBranch: "release",
      });
    });

    it("asks where to work on another branch, and binds nothing for it", async () => {
      serverWith("coding-workbench-main-new");
      const record = workPlacesAfter(NEW_WINDOW, "/repo", "worktree", {
        root: "/repo",
        taskId: "coding-workbench-main-new",
        baseBranch: "main",
      });
      const { result, rerender } = renderHook(useFollowingWindow, {
        initialProps: { instance: elsewhere, branch: "release", record } as FollowingWindow,
      });
      await settle();
      expect(result.current.question).toBe("unknown");
      expectNothingBound();
      // Nothing was said about the window's own worktree: its branch leads back to it.
      rerender({ instance: elsewhere, branch: "main", record });
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
      expect(requested()).toMatchObject({
        taskId: "coding-workbench-main-new",
        resumeOnly: true,
      });
    });
  });

  // Without the branch no worktree can be made, so the choice would do nothing. The read is named
  // first, with its Retry.
  it("names a failed branch read before it asks, and binds nothing by itself", async () => {
    const lost: FollowingWindow = { instance: null, saved: ["/repo"] };
    const { result, rerender } = renderHook(useFollowingWindow, {
      initialProps: { ...lost, branchError: true } as FollowingWindow,
    });
    await settle();
    expect(result.current).toMatchObject({ question: undefined, error: true });
    rerender(lost);
    await settle();
    expectNothingBound();
    expect(result.current).toMatchObject({ question: "lost", error: false });
  });

  it.each([
    ["no workspace is active", null],
    ["another repository's checkout is open", heldCheckout.activeInstance],
  ])("keeps what it remembers while %s", (_what, instance) => {
    const onRecord = vi.fn();
    renderHook(() => {
      const record = { ...NEW_WINDOW, worktreeRoots: ["/other"] };
      useRecordedWorkPlace(instance, "/other", undefined, record, onRecord);
    });
    expect(onRecord).not.toHaveBeenCalled();
  });

  // Another window moved the slot's workspace: this window shows its own repository all the time.
  it.each([
    ["worktree", worktreeOfTheWindow],
    ["checkout in place", heldCheckout.activeInstance],
  ])("takes nothing from a %s of a repository it does not show", (_what, instance) => {
    const onRecord = vi.fn();
    renderHook(() => {
      const record = { ...NEW_WINDOW, worktreeRoots: ["/repo", "/shown"] };
      useRecordedWorkPlace(instance, "/shown", undefined, record, onRecord);
    });
    expect(onRecord).not.toHaveBeenCalled();
  });

  describe("in the Activity Log", () => {
    // Which question or answer, and the id it was reported under.
    const choices = (): readonly (readonly [string, string | undefined])[] =>
      vi.mocked(reportClientDiagnostic).mock.calls.flatMap(([message, meta]) => {
        const choice = /worktree-choice-[a-z]+/u.exec(message)?.[0];
        return choice === undefined ? [] : [[choice, meta?.correlationId] as const];
      });
    beforeEach(() => {
      vi.mocked(reportClientDiagnostic).mockClear();
    });

    it.each([
      [
        "worktree-choice-new",
        (s: WorkbenchExecutionLocationState): void => s.requestFreshWorktree(),
      ],
      [
        "worktree-choice-local",
        (s: WorkbenchExecutionLocationState): void =>
          s.requestSelection({ kind: "location", root: "/repo", location: "local" }),
      ],
    ] as const)(
      "is asked once, also while the branch is read again: %s",
      async (answer, choose) => {
        const lost: FollowingWindow = { instance: null, saved: ["/repo"] };
        const { result, rerender } = renderHook(useFollowingWindow, { initialProps: lost });
        await settle();
        for (const branchError of [true, false, true, false]) {
          rerender({ ...lost, branchError });
          await settle();
        }
        const asked = ["worktree-choice-asked", expect.stringMatching(/^.{8,}$/u)];
        expect(choices()).toEqual([asked]);
        act(() => choose(result.current));
        await settle();
        expect(choices()).toEqual([asked, [answer, choices()[0]?.[1]]]);
      },
    );

    it("counts a place chosen without the question as no answer", async () => {
      const { result } = renderHook(useFollowingWindow, {
        initialProps: { instance: worktreeOfTheWindow } as FollowingWindow,
      });
      await settle();
      act(() =>
        result.current.requestSelection({ kind: "location", root: "/repo", location: "local" }),
      );
      await settle();
      expect(choices()).toEqual([]);
    });
  });

  it("does not carry one repository's worktree over to another repository", async () => {
    const { result } = renderHook(useFollowingWindow, {
      initialProps: { instance: null, saved: ["/repo"], root: "/other" } as FollowingWindow,
    });
    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
    expect(result.current.location).toBe("local");
  });
});

function delayedRefusal(): {
  readonly promise: Promise<never>;
  readonly reject: (error: Error) => void;
} {
  let reject!: (error: Error) => void;
  const promise = new Promise<never>((_resolve, onReject) => {
    reject = onReject;
  });
  return { promise, reject };
}

it("binds the first local checkout after a branch read interrupts its lookup", async () => {
  const gitStatus = { available: true, branch: "main" };
  let settle!: (status: typeof gitStatus) => void;
  mocks.fetchGitStatus.mockReturnValueOnce(
    new Promise((resolve) => {
      settle = resolve;
    }),
  );
  mocks.fetchGitStatus.mockResolvedValue(gitStatus);
  mocks.selectLocalCheckout.mockResolvedValue({});
  const input: Parameters<typeof useWorkbenchExecutionLocation>[0] = {
    ...heldCheckout,
    branch: undefined,
    activeInstance: null,
  };
  const { result, rerender } = renderHook(useWorkbenchExecutionLocation, { initialProps: input });
  await waitFor(() => expect(mocks.fetchGitStatus).toHaveBeenCalledOnce());
  rerender({ ...input, branchLoading: true });

  await act(async () => settle(gitStatus));
  expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
  rerender(input);
  await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
  rerender({ ...input, activeInstance: heldCheckout.activeInstance });
  expect(result.current).toMatchObject({ ready: true, error: false });
});

describe("workspace selection during a Coding hold", () => {
  it.each(["retained-undo", "runtime-slot-held"] as const)(
    "holds Start and automatic binding while a deliberate target goes through the guard after %s",
    async (workspaceHold) => {
      mocks.selectLocalCheckout.mockResolvedValue({});
      const initial = { ...heldCheckout, workspaceHold };
      const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
        initialProps: initial,
      });

      expect(result.current.ready).toBe(false);
      expect(result.current.pending).toBe(false);
      await act(async () => rerender({ ...initial, root: "/automatic" }));
      expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();

      act(() => {
        result.current.requestSelection({ kind: "repository", root: "/free" });
        rerender({ ...initial, root: "/free" });
      });
      await waitFor(() =>
        expect(mocks.selectLocalCheckout).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ root: "/free", branch: "main" }),
        ),
      );
      expect(result.current.ready).toBe(false);
    },
  );

  // The held workspace has its own notice and way out; a second question would compete with it.
  it("asks where to work only once a held workspace is free", () => {
    const initial = {
      ...heldCheckout,
      activeInstance: null,
      location: "worktree" as const,
      question: "lost" as const,
    };
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: { ...initial, workspaceHold: "retained-undo" as "retained-undo" | undefined },
    });
    expect(result.current.question).toBeUndefined();
    rerender({ ...initial, workspaceHold: undefined });
    expect(result.current.question).toBe("lost");
  });

  it.each(["re-pair", "retarget", "workspace change", "slot change"] as const)(
    "does not reuse a pending deliberate choice after %s",
    async (change) => {
      mocks.selectLocalCheckout.mockResolvedValue({});
      const initial = { ...heldCheckout, workspaceHold: "retained-undo" as const };
      const target = { ...initial, root: "/chosen", branchLoading: true };
      let slot = 1;
      const wrapper = ({ children }: { readonly children: ReactNode }): ReactNode => (
        <WorkbenchSlotProvider slot={slot}>{children}</WorkbenchSlotProvider>
      );
      const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
        initialProps: initial,
        wrapper,
      });
      act(() => {
        result.current.requestSelection({ kind: "repository", root: "/chosen" });
        rerender(target);
      });
      expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();

      if (change === "re-pair") act(() => notifyCodingAppSessionChanged());
      if (change === "retarget") act(() => rerender({ ...target, root: "/other" }));
      if (change === "workspace change") {
        act(() =>
          rerender({
            ...target,
            activeInstance: { ...target.activeInstance, workspaceId: "workspace-2" },
          }),
        );
      }
      if (change === "slot change") {
        slot = 2;
        act(() => rerender(target));
        slot = 1;
      }
      await act(async () => rerender({ ...target, branchLoading: false }));
      expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
      expect(result.current.ready).toBe(false);
    },
  );

  it("lets a deliberate branch choice use its existing checkout guard", async () => {
    mocks.selectLocalCheckout.mockResolvedValue({});
    const initial = { ...heldCheckout, workspaceHold: "retained-undo" as const };
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    act(() => {
      result.current.requestSelection({ kind: "branch", root: "/repo", branch: "topic" });
      rerender({ ...initial, branch: "topic" });
    });
    await waitFor(() =>
      expect(mocks.selectLocalCheckout).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ root: "/repo", branch: "topic" }),
      ),
    );
    expect(result.current.ready).toBe(false);
  });

  it("lets a deliberate worktree choice use the guarded binding sequence for its slot", async () => {
    mocks.bindVerifiedTaskWorkspace.mockResolvedValue({ ok: true });
    const initial = {
      ...heldCheckout,
      location: "local" as "local" | "worktree",
      workspaceHold: "retained-undo" as const,
    };
    const wrapper = ({ children }: { readonly children: ReactNode }): ReactNode => (
      <WorkbenchSlotProvider slot={1}>{children}</WorkbenchSlotProvider>
    );
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
      wrapper,
    });
    act(() => {
      result.current.requestSelection({ kind: "location", root: "/repo", location: "worktree" });
      rerender({ ...initial, location: "worktree" });
    });
    await waitFor(() =>
      expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ root: "/repo", baseBranch: "main", workbenchSlot: 1 }),
      ),
    );
    expect(result.current.ready).toBe(false);
  });

  // Two windows on one branch must never work in one worktree: the last request of one listed, and
  // could undo, what the other had changed. The first window keeps the id it always had.
  it("gives every Workbench window its own worktree of a branch, stable for that window", async () => {
    mocks.bindVerifiedTaskWorkspace.mockResolvedValue({ ok: true });
    const taskIdFor = async (slot: number): Promise<unknown> => {
      mocks.bindVerifiedTaskWorkspace.mockClear();
      const initial = { ...heldCheckout, location: "local" as "local" | "worktree" };
      const { result, rerender, unmount } = renderHook(useWorkbenchExecutionLocation, {
        initialProps: initial,
        wrapper: ({ children }: { readonly children: ReactNode }): ReactNode => (
          <WorkbenchSlotProvider slot={slot}>{children}</WorkbenchSlotProvider>
        ),
      });
      act(() => {
        result.current.requestSelection({ kind: "location", root: "/repo", location: "worktree" });
        rerender({ ...initial, location: "worktree" });
      });
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
      const [bound] = mocks.bindVerifiedTaskWorkspace.mock.calls[0] as [{ taskId: unknown }];
      unmount();
      return bound.taskId;
    };
    expect(await taskIdFor(0)).toBe("coding-workbench-main");
    expect(await taskIdFor(1)).toBe("coding-workbench-main_w2");
    expect(await taskIdFor(1)).toBe("coding-workbench-main_w2");
    expect(await taskIdFor(4)).toBe("coding-workbench-main_w5");
  });

  it("surfaces the BFF refusal for an explicit target held by another run", async () => {
    mocks.selectLocalCheckout.mockRejectedValue(
      new ApiError("RUN_ACTIVE", "Run holds the target.", 409),
    );
    const initial = { ...heldCheckout, workspaceHold: "retained-undo" as const };
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    act(() => {
      result.current.requestSelection({ kind: "repository", root: "/busy" });
      rerender({ ...initial, root: "/busy" });
    });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.reason).toBe("run-active");
    expect(result.current.ready).toBe(false);
    expect(refresh).not.toHaveBeenCalled();

    await act(async () => result.current.retry());
    expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce();
    expect(result.current.reason).toBe("run-active");
    mocks.selectLocalCheckout.mockResolvedValue({});
    await act(async () => result.current.retrySelection());
    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(2));
  });

  it("retries the same deliberate choice after its branch lookup fails before writing", async () => {
    mocks.selectLocalCheckout.mockResolvedValue({});
    mocks.fetchGitStatus
      .mockRejectedValueOnce(new Error("Git is unavailable."))
      .mockResolvedValueOnce({ available: true, branch: "main" });
    const initial = {
      ...heldCheckout,
      branch: undefined,
      workspaceHold: "retained-undo" as const,
    };
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    act(() => {
      result.current.requestSelection({ kind: "repository", root: "/chosen" });
      rerender({ ...initial, root: "/chosen" });
    });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    await act(async () => result.current.retrySelection());
    await waitFor(() =>
      expect(mocks.selectLocalCheckout).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ root: "/chosen", branch: "main" }),
      ),
    );
    expect(mocks.fetchGitStatus).toHaveBeenCalledTimes(2);
  });

  it.each(["re-pair", "workspace change", "slot change"] as const)(
    "discards a late refusal for the same selected key after %s",
    async (change) => {
      const firstWrite = delayedRefusal();
      mocks.selectLocalCheckout
        .mockImplementationOnce(() => firstWrite.promise)
        .mockResolvedValue({});
      const initial = {
        ...heldCheckout,
        workspaceHold: "retained-undo" as "retained-undo" | undefined,
      };
      let slot = 1;
      const wrapper = ({ children }: { readonly children: ReactNode }): ReactNode => (
        <WorkbenchSlotProvider slot={slot}>{children}</WorkbenchSlotProvider>
      );
      const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
        initialProps: initial,
        wrapper,
      });
      const target = { ...initial, root: "/chosen" };
      act(() => {
        result.current.requestSelection({ kind: "repository", root: target.root });
        rerender(target);
      });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());

      if (change === "re-pair") act(() => notifyCodingAppSessionChanged());
      if (change === "slot change") slot = 2;
      if (change === "workspace change")
        target.activeInstance = { ...target.activeInstance, workspaceId: "workspace-2" };
      act(() => rerender(target));
      await act(async () => firstWrite.reject(new ApiError("RUN_ACTIVE", "Old refusal.", 409)));

      expect(result.current.reason).toBeUndefined();
      expect(result.current.error).toBe(false);
      expect(refresh).not.toHaveBeenCalled();
      await act(async () => rerender({ ...target, workspaceHold: undefined }));
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(2));
    },
  );

  it("starts a current bind once a retired attempt settles even when its selection has not changed", async () => {
    const firstWrite = delayedRefusal();
    mocks.selectLocalCheckout
      .mockImplementationOnce(() => firstWrite.promise)
      .mockResolvedValue({});
    const initial = { ...heldCheckout, root: "/automatic" };
    const { result } = renderHook(useWorkbenchExecutionLocation, { initialProps: initial });
    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
    act(() => notifyCodingAppSessionChanged());

    await act(async () => firstWrite.reject(new ApiError("RUN_ACTIVE", "Old refusal.", 409)));
    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(2));
    expect(result.current.reason).toBeUndefined();
  });

  it("does not grant a retry from an earlier visit to the same selection", async () => {
    mocks.selectLocalCheckout.mockRejectedValueOnce(
      new ApiError("RUN_ACTIVE", "Old refusal.", 409),
    );
    const initial = { ...heldCheckout, workspaceHold: "retained-undo" as const };
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    const target = { ...initial, root: "/chosen" };
    act(() => {
      result.current.requestSelection({ kind: "repository", root: target.root });
      rerender(target);
    });
    await waitFor(() => expect(result.current.error).toBe(true));
    const retry = result.current.retrySelection;
    act(() => rerender({ ...target, root: "/another" }));
    act(() => rerender(target));

    await act(async () => retry());
    expect(result.current.error).toBe(false);
    expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("rechecks a stale held workspace read without binding the automatic target", async () => {
    mocks.selectLocalCheckout.mockResolvedValue({});
    const initial = {
      ...heldCheckout,
      root: "/automatic",
      workspaceError: true,
      workspaceHold: "retained-undo" as const,
    };
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    expect(result.current.error).toBe(true);
    await act(async () => result.current.retrySelection());
    await act(async () => rerender({ ...initial, workspaceError: false }));

    expect(refresh).toHaveBeenCalledOnce();
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    expect(result.current.ready).toBe(false);
  });

  it.each(["retained-undo", undefined] as const)(
    "rechecks after a successful selection until its new binding is observed (%s)",
    async (workspaceHold) => {
      mocks.selectLocalCheckout.mockResolvedValue({});
      refresh.mockResolvedValueOnce(false);
      const initial = { ...heldCheckout, workspaceHold };
      const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
        initialProps: initial,
      });
      act(() => {
        result.current.requestSelection({ kind: "repository", root: "/chosen" });
        rerender({ ...initial, root: "/chosen" });
      });
      await waitFor(() => expect(result.current.error).toBe(true));
      await act(async () => result.current.retrySelection());
      await act(async () => result.current.retrySelection());

      expect(refresh).toHaveBeenCalledTimes(3);
      expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce();
      expect(result.current.ready).toBe(false);
    },
  );

  it("clears the post-write retry error when an authoritative read verifies the same checkout", async () => {
    mocks.selectLocalCheckout.mockResolvedValue({});
    refresh.mockResolvedValueOnce(false);
    const initial = {
      ...heldCheckout,
      workspaceHold: "retained-undo" as "retained-undo" | undefined,
    };
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    const target = { ...initial, branch: "topic" };
    act(() => {
      result.current.requestSelection({ kind: "branch", root: target.root, branch: target.branch });
      rerender(target);
    });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.ready).toBe(false);

    refresh.mockImplementationOnce(async () => {
      rerender({
        ...target,
        workspaceHold: undefined,
        activeInstance: { ...target.activeInstance, taskBranch: target.branch },
      });
      return true;
    });
    await act(async () => result.current.retrySelection());

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce();
    expect(result.current.ready).toBe(true);
    expect(result.current.error).toBe(false);

    act(() => rerender({ ...target, workspaceHold: "retained-undo" }));
    expect(result.current.ready).toBe(false);
    expect(result.current.error).toBe(false);
    expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce();
  });
});

describe("workbench execution location restoration", () => {
  it("remembers a matching held checkout before an external branch move without verifying it", async () => {
    mocks.selectLocalCheckout.mockResolvedValue({});
    const initial = {
      ...heldCheckout,
      workspaceHold: "retained-undo" as "retained-undo" | undefined,
    };
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    expect(result.current.ready).toBe(false);
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();

    const external = {
      ...initial,
      workspaceHold: undefined,
      activeInstance: { ...initial.activeInstance, taskBranch: "external" },
    };
    await act(async () => rerender(external));

    expect(result.current.ready).toBe(false);
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    act(() => {
      result.current.requestSelection({ kind: "branch", root: external.root, branch: "chosen" });
      rerender({ ...external, branch: "chosen" });
    });
    await waitFor(() =>
      expect(mocks.selectLocalCheckout).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ branch: "chosen" }),
      ),
    );
  });

  it("does not revert an external branch change on active-workspace refresh", async () => {
    const initial = {
      root: "/repo",
      branch: "main",
      location: "local" as const,
      activeInstance: heldCheckout.activeInstance as WorkspaceInstance | null,
      workspaceLoading: false,
      workspaceError: false,
      branchLoading: false,
      branchError: false,
      branchDenied: false,
      runIsActive: false,
      folderMode: false,
      refresh,
    };
    const { rerender, result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    expect(result.current.ready).toBe(true);
    await act(async () => {
      rerender({ ...initial, activeInstance: null });
    });
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    expect(result.current.ready).toBe(false);
    expect(result.current.error).toBe(true);
    mocks.selectLocalCheckout.mockResolvedValue({});
    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
  });

  it.each(["loading", "failed"])("waits when the branch inventory is %s", async (status) => {
    const initial = {
      root: "/repo",
      branch: "main",
      location: "local" as const,
      activeInstance: null,
      workspaceLoading: false,
      workspaceError: false,
      branchLoading: status === "loading",
      branchError: status === "failed",
      branchDenied: false,
      runIsActive: false,
      folderMode: false,
      refresh,
    };
    const observed = vi.fn<(pending: boolean) => void>();
    const { rerender } = renderHook(
      (input) => {
        const { pending } = useWorkbenchExecutionLocation(input);
        useLayoutEffect(() => {
          if (!input.branchLoading && !input.branchError) observed(pending);
        }, [input.branchLoading, input.branchError, pending]);
      },
      { initialProps: initial },
    );
    await act(async () => {});
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    mocks.selectLocalCheckout.mockResolvedValue({});
    rerender({ ...initial, branchLoading: false, branchError: false });
    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
    expect(observed).toHaveBeenNthCalledWith(1, true);
  });

  // #4404: a Windows checkout failed with "choose a branch in Git" while Git itself could not run.
  // A closed server code with one plain cause reaches the notice; any other failure does not.
  it.each([
    [new ApiError("REPOSITORY_UNREACHABLE", "unreachable", 503), "git-unreadable"],
    [new ApiError("MISSING_REPOSITORY", "missing", 404), "unregistered"],
    [new ApiError("RUN_ACTIVE", "A coding run is still active.", 409), "run-active"],
    [new ApiError("UNSAFE_PATH", "unsafe", 400), undefined],
    [new Error("WORKSPACE_REFRESH_UNAVAILABLE"), undefined],
  ])("names the server's cause of a failed checkout (%s)", async (failure, reason) => {
    mocks.selectLocalCheckout.mockRejectedValue(failure);
    const { result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: {
        root: "/repo",
        branch: "main",
        location: "local" as const,
        activeInstance: null,
        workspaceLoading: false,
        workspaceError: false,
        branchLoading: false,
        branchError: false,
        branchDenied: false,
        runIsActive: false,
        folderMode: false,
        refresh,
      },
    });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.reason).toBe(reason);
  });

  it("keeps the run-active refusal of a new worktree as its own cause", async () => {
    mocks.bindVerifiedTaskWorkspace.mockResolvedValue({
      ok: false,
      stage: "activate",
      code: "RUN_ACTIVE",
    });
    const { result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: {
        root: "/repo",
        branch: "main",
        location: "worktree" as const,
        activeInstance: null,
        workspaceLoading: false,
        workspaceError: false,
        branchLoading: false,
        branchError: false,
        branchDenied: false,
        runIsActive: false,
        folderMode: false,
        refresh,
      },
    });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.reason).toBe("run-active");
  });

  // #4068: before readiness answers, the runtime's confinable locations are unknown, so the default
  // Local must not be bound against the operator's own checkout.
  describe("while the runtime has not named its locations", () => {
    const settled = {
      root: "/repo",
      branch: "main",
      activeInstance: null,
      workspaceLoading: false,
      workspaceError: false,
      branchLoading: false,
      branchError: false,
      branchDenied: false,
      runIsActive: false,
      folderMode: false,
      refresh,
    };

    it("binds only the worktree once readiness offers nothing else", async () => {
      mocks.bindVerifiedTaskWorkspace.mockResolvedValue({ ok: true });
      const { rerender, result } = renderHook(useWorkbenchExecutionLocation, {
        initialProps: {
          ...settled,
          location: "local" as "local" | "worktree",
          locationsPending: true,
        },
      });
      await act(async () => {});
      expect(result.current.pending).toBe(true);
      expect(result.current.ready).toBe(false);
      expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
      expect(mocks.bindVerifiedTaskWorkspace).not.toHaveBeenCalled();
      rerender({ ...settled, location: "worktree", locationsPending: false });
      await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
      expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    });

    it("binds the local checkout as before once readiness offers both locations", async () => {
      mocks.selectLocalCheckout.mockResolvedValue({});
      const { rerender } = renderHook(useWorkbenchExecutionLocation, {
        initialProps: { ...settled, location: "local" as const, locationsPending: true },
      });
      await act(async () => {});
      expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
      rerender({ ...settled, location: "local", locationsPending: false });
      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
    });
  });

  it("refreshes a failed branch inventory when the user retries", async () => {
    const { result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: {
        root: "/repo",
        branch: "main",
        location: "local",
        activeInstance: null,
        branchLoading: false,
        branchError: true,
        branchDenied: false,
        workspaceLoading: false,
        workspaceError: false,
        runIsActive: false,
        folderMode: false,
        refresh,
      },
    });
    expect(result.current.error).toBe(true);
    await act(async () => result.current.retry());
    expect(refresh).toHaveBeenCalledOnce();
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
  });

  it("does not repeat a completed activation when refresh cannot restore its binding", async () => {
    mocks.selectLocalCheckout.mockResolvedValue({});
    const initial = {
      root: "/repo",
      branch: "main",
      location: "local" as const,
      activeInstance: null,
      workspaceLoading: false,
      workspaceError: false,
      branchLoading: false,
      branchError: false,
      branchDenied: false,
      runIsActive: false,
      folderMode: false,
      refresh,
    };
    const { rerender, result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    await waitFor(() => expect(result.current.pending).toBe(false));
    rerender({ ...initial });
    expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce();
    expect(result.current.error).toBe(true);
  });

  it("joins branch discovery and local activation under one correlation ID", async () => {
    mocks.fetchGitStatus.mockResolvedValue({ available: true, branch: "main", detached: false });
    mocks.selectLocalCheckout.mockResolvedValue({});
    renderHook(useWorkbenchExecutionLocation, {
      initialProps: {
        root: "/repo",
        branch: undefined,
        location: "local" as const,
        activeInstance: null,
        branchLoading: false,
        branchError: false,
        branchDenied: false,
        workspaceLoading: false,
        workspaceError: false,
        runIsActive: false,
        folderMode: false,
        refresh,
      },
    });

    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
    const correlationId = mocks.fetchGitStatus.mock.calls[0]?.[1]?.correlationId as string;
    expect(mocks.selectLocalCheckout).toHaveBeenCalledWith({
      root: "/repo",
      branch: "main",
      preserveCheckout: true,
      requestedBy: "studio-operator",
      correlationId,
    });
  });

  // U-3: an activation the Workbench requests on its own names, in the Activity Log, where the
  // repository it binds came from, under the correlation of the request itself.
  it.each([
    ["window-selection", "window-selection"],
    ["window-pinned", "window-pinned"],
    ["shell-seed", "shell-seed"],
    [undefined, "active-follow"],
  ] as const)(
    "reports the trigger of an automatic activation (%s)",
    async (trigger, activationTrigger) => {
      mocks.fetchGitStatus.mockResolvedValue({ available: true, branch: "main", detached: false });
      mocks.selectLocalCheckout.mockResolvedValue({});
      renderHook(useWorkbenchExecutionLocation, {
        initialProps: {
          root: "/repo",
          branch: undefined,
          location: "local" as const,
          activeInstance: null,
          branchLoading: false,
          branchError: false,
          branchDenied: false,
          workspaceLoading: false,
          workspaceError: false,
          runIsActive: false,
          folderMode: false,
          activationTrigger: trigger,
          refresh,
        },
      });

      await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
      const correlationId = mocks.selectLocalCheckout.mock.calls[0]?.[0]?.correlationId as string;
      expect(vi.mocked(reportClientDiagnostic)).toHaveBeenCalledWith(
        "[keiko] coding workbench interaction: workspace-activation-requested",
        {
          codingWorkbenchInteraction: {
            interaction: "workspace-activation-requested",
            activationTrigger,
          },
          correlationId,
        },
      );
    },
  );

  it("reports a failed branch discovery under its original attempt correlation", async () => {
    mocks.fetchGitStatus.mockResolvedValue({ available: false });
    renderHook(useWorkbenchExecutionLocation, {
      initialProps: {
        root: "/repo",
        branch: undefined,
        location: "local" as const,
        activeInstance: null,
        branchLoading: false,
        branchError: false,
        branchDenied: false,
        workspaceLoading: false,
        workspaceError: false,
        runIsActive: false,
        folderMode: false,
        refresh,
      },
    });

    await waitFor(() => expect(reportClientDiagnostic).toHaveBeenCalled());
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench checkout selection failed",
      expect.objectContaining({
        correlationId: mocks.fetchGitStatus.mock.calls[0]?.[1]?.correlationId,
      }),
    );
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
  });

  it("waits for the authoritative workspace before selecting a checkout", () => {
    const initial = {
      root: "/repo",
      branch: undefined,
      location: "worktree" as const,
      activeInstance: null as WorkspaceInstance | null,
      branchLoading: false,
      branchError: false,
      branchDenied: false,
      workspaceLoading: true,
      workspaceError: false,
      runIsActive: false,
      folderMode: false,
      refresh,
    };
    const { rerender, result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    expect(result.current.pending).toBe(true);
    expect(mocks.fetchGitStatus).not.toHaveBeenCalled();
    rerender({
      ...initial,
      activeInstance: managed,
      branchLoading: false,
      branchError: false,
      branchDenied: false,
      workspaceLoading: false,
    });
    expect(result.current.ready).toBe(true);
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTaskWorkspace).not.toHaveBeenCalled();
  });

  // The run starts in the repository on screen: a binding of another repository, or one that is
  // being read again after a new session, never lets Start through.
  it("is not ready while the held binding names another repository, or is being read again", () => {
    const shown = {
      root: "/repo-b",
      branch: undefined,
      location: "worktree" as const,
      activeInstance: managed as WorkspaceInstance | null,
      branchLoading: false,
      branchError: false,
      branchDenied: false,
      workspaceLoading: false,
      workspaceError: false,
      runIsActive: false,
      folderMode: false,
      refresh,
    };
    const { rerender, result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: shown,
    });
    expect(result.current.ready).toBe(false);

    const held = { ...managed, repositoryRoot: "/repo-b" } as WorkspaceInstance;
    rerender({ ...shown, activeInstance: held });
    expect(result.current.ready).toBe(true);

    rerender({ ...shown, activeInstance: held, workspaceLoading: true });
    expect(result.current.ready).toBe(false);
  });

  // `beginStart` returns silently while the window shows no repository. That is only honest because
  // Start is never enabled then: no root is never "ready", whatever binding the server still holds.
  it("is never ready while the window shows no repository, so Start cannot be pressed", () => {
    const { result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: {
        root: null,
        branch: undefined,
        location: "worktree" as const,
        activeInstance: managed as WorkspaceInstance | null,
        branchLoading: false,
        branchError: false,
        branchDenied: false,
        workspaceLoading: false,
        workspaceError: false,
        runIsActive: false,
        folderMode: false,
        refresh,
      },
    });
    expect(result.current.ready).toBe(false);
  });

  it("discards a stale branch read when the selected workspace changes", async () => {
    let finishRead: ((value: unknown) => void) | undefined;
    mocks.fetchGitStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    const initial = {
      root: "/old",
      branch: undefined,
      location: "local" as "local" | "worktree",
      activeInstance: null as WorkspaceInstance | null,
      branchLoading: false,
      branchError: false,
      branchDenied: false,
      workspaceLoading: false,
      workspaceError: false,
      runIsActive: false,
      folderMode: false,
      refresh,
    };
    const { rerender } = renderHook(useWorkbenchExecutionLocation, { initialProps: initial });
    await waitFor(() =>
      expect(mocks.fetchGitStatus).toHaveBeenCalledWith(
        "/old",
        expect.objectContaining({ correlationId: expect.any(String) }),
      ),
    );
    rerender({ ...initial, root: "/repo", location: "worktree", activeInstance: managed });
    await act(async () => {
      finishRead?.({ available: true, branch: "main", detached: false });
    });
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTaskWorkspace).not.toHaveBeenCalled();
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench checkout selection superseded",
      expect.objectContaining({
        correlationId: mocks.fetchGitStatus.mock.calls[0]?.[1]?.correlationId,
        gitClientOperation: { operation: "checkout-selection", outcome: "discarded-succeeded" },
      }),
    );
  });
});

// Owner decision 2026-10-30: an ordinary folder is bound in place as a folder workspace, with no
// branch to resolve and no worktree.
describe("workbench execution location in an ordinary folder", () => {
  const folderInstance = {
    repositoryRoot: "/folder",
    executionLocation: "local",
    workspaceKind: "folder",
  } as WorkspaceInstance;
  const initial = {
    root: "/folder",
    branch: undefined,
    location: "local" as const,
    folderMode: true,
    activeInstance: null as WorkspaceInstance | null,
    workspaceLoading: false,
    workspaceError: false,
    branchLoading: false,
    branchError: false,
    branchDenied: false,
    runIsActive: false,
    refresh,
  };

  it("binds the folder in place without reading a branch, then is ready", async () => {
    mocks.selectFolderWorkspace.mockResolvedValue({});
    const { rerender, result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: initial,
    });
    await waitFor(() => expect(mocks.selectFolderWorkspace).toHaveBeenCalledOnce());
    expect(mocks.selectFolderWorkspace).toHaveBeenCalledWith(
      {
        root: "/folder",
        requestedBy: "studio-operator",
        correlationId: expect.any(String),
      },
      { isCurrent: expect.any(Function), onUnsettled: expect.any(Function) },
    );
    expect(mocks.fetchGitStatus).not.toHaveBeenCalled();
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
    expect(mocks.bindVerifiedTaskWorkspace).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
    rerender({ ...initial, activeInstance: folderInstance });
    expect(result.current.ready).toBe(true);
  });

  it("does not use a folder attempt issued to a location owner that was re-paired", async () => {
    const binding = await vi.importActual<typeof import("@/lib/verified-task-workspace-binding")>(
      "@/lib/verified-task-workspace-binding",
    );
    mocks.selectFolderWorkspace.mockImplementationOnce(binding.selectFolderWorkspace);
    let issue!: (response: Response) => void;
    const issuance = new Promise<Response>((resolve) => {
      issue = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>(() => issuance);
    vi.stubGlobal("fetch", fetchImpl);
    const automaticBinding: NonNullable<
      Parameters<typeof useWorkbenchExecutionLocation>[0]["automaticBinding"]
    > = {
      current: undefined,
    };
    const props = { ...initial, automaticBinding };
    const { rerender } = renderHook(useWorkbenchExecutionLocation, { initialProps: props });

    await waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledWith(
        "/api/task-workspaces/folder/attempt",
        expect.objectContaining({ method: "POST" }),
      );
    });
    rerender({ ...props, workspaceLoading: true });
    act(() => notifyCodingAppSessionChanged());
    await act(async () => {
      issue(Response.json({ attemptToken: "test-folder-attempt" }));
    });

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
    expect(automaticBinding.current).toBeUndefined();
  });

  it("is not ready through a repository binding of the same root, and binds the folder", async () => {
    mocks.selectFolderWorkspace.mockResolvedValue({});
    const repository = {
      repositoryRoot: "/folder",
      executionLocation: "local",
      taskBranch: "main",
    } as WorkspaceInstance;
    const { result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: { ...initial, activeInstance: repository },
    });
    expect(result.current.ready).toBe(false);
    await waitFor(() => expect(mocks.selectFolderWorkspace).toHaveBeenCalledOnce());
  });

  it("never treats a folder binding as the checkout of a repository root", async () => {
    mocks.selectLocalCheckout.mockResolvedValue({});
    const { result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: { ...initial, folderMode: false, activeInstance: folderInstance },
    });
    expect(result.current.ready).toBe(false);
    await waitFor(() => expect(mocks.fetchGitStatus).toHaveBeenCalled());
  });

  it("reports a refused folder binding as an error with a retry, never as ready", async () => {
    mocks.selectFolderWorkspace.mockRejectedValue(new Error("refused"));
    const { result } = renderHook(useWorkbenchExecutionLocation, { initialProps: initial });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.ready).toBe(false);
    mocks.selectFolderWorkspace.mockResolvedValue({});
    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(mocks.selectFolderWorkspace).toHaveBeenCalledTimes(2));
  });
});

// #4371: when the server refused the folder (the closed DENIED reason) the checkout says so once.
describe("a checkout failure the server named as a refusal", () => {
  const input = {
    root: "/repo",
    branch: "main",
    location: "worktree" as const,
    folderMode: false,
    activeInstance: null,
    branchLoading: false,
    branchError: true,
    workspaceLoading: false,
    workspaceError: false,
    runIsActive: false,
    refresh,
  };

  it("is denied when the branch read was refused", () => {
    const { result } = renderHook(() =>
      useWorkbenchExecutionLocation({ ...input, branchDenied: true }),
    );
    expect(result.current.error).toBe(true);
    expect(result.current.denied).toBe(true);
  });

  it("names what Git refused as the cause, and asks nothing the folder cannot answer", () => {
    const branchRefusal = "unsafe-repository";
    const { result } = renderHook(() =>
      useWorkbenchExecutionLocation({
        ...input,
        branchDenied: false,
        branchRefusal,
        question: "unknown",
      }),
    );
    expect(result.current).toMatchObject({ error: true, reason: branchRefusal });
    expect(result.current.question).toBeUndefined();
  });

  it("asks once the branch read has answered, and keeps asking while it is read again", () => {
    const unanswered = {
      ...input,
      branchError: false,
      branchDenied: false,
      branchLoading: true,
      question: "folder" as const,
    };
    const { result, rerender } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: { ...unanswered, branchUnread: true },
    });
    expect(result.current.question).toBeUndefined();
    rerender({ ...unanswered, branchUnread: false });
    expect(result.current.question).toBe("folder");
  });

  // Without Git a repository reads like an ordinary folder, and the server does not select it as one.
  it.each([
    ["FOLDER_IS_REPOSITORY", "git-unreadable"],
    // The server refuses a request for other reasons as well; none of them says that Git is missing.
    ["INVALID_REQUEST", undefined],
    ["UNSAFE_PATH", undefined],
  ])("names the cause of a folder refused with %s", async (code, reason) => {
    mocks.selectFolderWorkspace.mockRejectedValue(new ApiError(code, "refused", 400));
    const { result } = renderHook(useWorkbenchExecutionLocation, {
      initialProps: {
        ...input,
        branch: undefined,
        location: "local" as const,
        folderMode: true,
        branchError: false,
        branchDenied: false,
      },
    });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.reason).toBe(reason);
  });

  it("is not denied for an ordinary failure", () => {
    const { result } = renderHook(() =>
      useWorkbenchExecutionLocation({ ...input, branchDenied: false }),
    );
    expect(result.current.error).toBe(true);
    expect(result.current.denied).toBe(false);
  });
});

// A folder deleted and re-created under the same path: the server dropped the binding, the held
// instance still names the folder, and the registered project reports no workspace.
describe("a selection whose folder lost its workspace behind a still-held binding", () => {
  const held = { ...managed, executionLocation: "local", taskBranch: "main" } as WorkspaceInstance;
  const input = {
    root: "/repo",
    branch: "main",
    location: "local" as const,
    activeInstance: held as WorkspaceInstance | null,
    workspaceLoading: false,
    workspaceError: false,
    branchLoading: false,
    branchError: false,
    branchDenied: false,
    runIsActive: false,
    folderMode: false,
    refresh,
  };
  const project = (workspaceAvailable: boolean): { projects: unknown[] } => ({
    projects: [{ path: "/repo", available: true, workspaceAvailable, readable: true }],
  });

  it("binds the checkout again by itself and is ready once the folder reports a workspace", async () => {
    mocks.fetchProjects.mockResolvedValueOnce(project(false)).mockResolvedValue(project(true));
    mocks.selectLocalCheckout.mockResolvedValue(undefined);
    const { result } = renderHook(() => useWorkbenchExecutionLocation(input));
    await waitFor(() => {
      expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(result.current.ready).toBe(true);
    });
    expect(result.current.error).toBe(false);
  });

  it("never carries one folder's lost workspace over to the next selected folder", async () => {
    mocks.fetchProjects.mockResolvedValueOnce(project(false));
    mocks.selectLocalCheckout.mockRejectedValue(new Error("refused"));
    const { result, rerender } = renderHook((props) => useWorkbenchExecutionLocation(props), {
      initialProps: input,
    });
    await waitFor(() => {
      expect(result.current.error).toBe(true);
    });
    // The next folder's availability read is still in flight when it is selected.
    mocks.fetchProjects.mockReturnValue(new Promise(() => undefined));
    rerender({ ...input, root: "/other", activeInstance: { ...held, repositoryRoot: "/other" } });
    expect(result.current.ready).toBe(true);
    expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(1);
  });

  it("lets only the newest availability read answer", async () => {
    let answerOlder: ((value: { projects: unknown[] }) => void) | undefined;
    mocks.fetchProjects
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerOlder = resolve;
        }),
      )
      .mockResolvedValueOnce(project(true));
    const { result } = renderHook(() => useWorkbenchExecutionLocation(input));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(mocks.fetchProjects).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      answerOlder?.(project(false));
      await Promise.resolve();
    });
    expect(result.current.ready).toBe(true);
    expect(mocks.selectLocalCheckout).not.toHaveBeenCalled();
  });

  it("names the lost workspace, not a branch, when a bind leaves the folder unbound", async () => {
    // A repository cloned again at the same path: the bind succeeds, the folder stays unconnected.
    mocks.fetchProjects.mockResolvedValue(project(false));
    mocks.selectLocalCheckout.mockResolvedValue(undefined);
    const { result } = renderHook(() => useWorkbenchExecutionLocation(input));
    await waitFor(() => {
      expect(result.current.error).toBe(true);
    });
    expect(result.current.reason).toBe("unbound");
    expect(result.current.ready).toBe(false);
  });

  it("says the folder is unbound until its workspace is back, with or without an error", async () => {
    mocks.fetchProjects.mockResolvedValueOnce(project(false)).mockResolvedValue(project(true));
    mocks.selectLocalCheckout.mockReturnValue(new Promise(() => undefined));
    const { result } = renderHook(() => useWorkbenchExecutionLocation(input));
    await waitFor(() => {
      expect(result.current.unbound).toBe(true);
    });
    expect(result.current.error).toBe(false);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(result.current.unbound).toBe(false);
    });
  });

  it("reads the folder's availability again on retry, so a reconnect makes it ready at once", async () => {
    // The person reconnected the folder: no focus event follows, only the retry the action calls.
    mocks.fetchProjects.mockResolvedValueOnce(project(false)).mockResolvedValue(project(true));
    mocks.selectLocalCheckout.mockReturnValue(new Promise(() => undefined));
    const { result } = renderHook(() => useWorkbenchExecutionLocation(input));
    await waitFor(() => {
      expect(result.current.unbound).toBe(true);
    });
    mocks.fetchProjects.mockClear();
    act(() => {
      result.current.retry();
    });
    await waitFor(() => {
      expect(mocks.fetchProjects).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(result.current.unbound).toBe(false);
      expect(result.current.ready).toBe(true);
    });
  });

  it("keeps the server's own named cause over the lost workspace", async () => {
    mocks.fetchProjects.mockResolvedValue(project(false));
    mocks.selectLocalCheckout.mockRejectedValue(
      new ApiError("MISSING_REPOSITORY", "Select a registered repository.", 404),
    );
    const { result } = renderHook(() => useWorkbenchExecutionLocation(input));
    await waitFor(() => {
      expect(result.current.error).toBe(true);
    });
    expect(result.current.reason).toBe("unregistered");
  });

  it("stays not ready with an error when the folder cannot be bound", async () => {
    mocks.fetchProjects.mockResolvedValue(project(false));
    mocks.selectLocalCheckout.mockRejectedValue(new Error("refused"));
    const { result } = renderHook(() => useWorkbenchExecutionLocation(input));
    await waitFor(() => {
      expect(result.current.error).toBe(true);
    });
    expect(result.current.ready).toBe(false);
    expect(mocks.selectLocalCheckout).toHaveBeenCalledTimes(1);
  });
});

// A further Workbench binds its repository on its own slot: a bind from Workbench 3 must never move
// the primary Workbench's active workspace.
describe("workbench execution location in a further Workbench", () => {
  const inSlotTwo = ({ children }: { readonly children: ReactNode }): ReactNode => (
    <WorkbenchSlotProvider slot={2}>{children}</WorkbenchSlotProvider>
  );
  const unbound = {
    root: "/repo",
    branch: "main",
    activeInstance: null,
    workspaceLoading: false,
    workspaceError: false,
    branchLoading: false,
    branchError: false,
    branchDenied: false,
    runIsActive: false,
    folderMode: false,
    refresh,
  };

  it("binds a local checkout on the window's own slot", async () => {
    mocks.selectLocalCheckout.mockResolvedValue({});
    renderHook(useWorkbenchExecutionLocation, {
      initialProps: { ...unbound, location: "local" as const },
      wrapper: inSlotTwo,
    });
    await waitFor(() => expect(mocks.selectLocalCheckout).toHaveBeenCalledOnce());
    expect(mocks.selectLocalCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ root: "/repo", branch: "main", workbenchSlot: 2 }),
    );
  });

  it("binds a worktree on the window's own slot", async () => {
    mocks.bindVerifiedTaskWorkspace.mockResolvedValue({ ok: true });
    renderHook(useWorkbenchExecutionLocation, {
      initialProps: { ...unbound, location: "worktree" as const },
      wrapper: inSlotTwo,
    });
    await waitFor(() => expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledOnce());
    expect(mocks.bindVerifiedTaskWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ root: "/repo", baseBranch: "main", workbenchSlot: 2 }),
    );
  });

  it("binds a folder on the window's own slot", async () => {
    mocks.selectFolderWorkspace.mockResolvedValue({});
    renderHook(useWorkbenchExecutionLocation, {
      initialProps: { ...unbound, branch: undefined, folderMode: true, location: "local" as const },
      wrapper: inSlotTwo,
    });
    await waitFor(() => expect(mocks.selectFolderWorkspace).toHaveBeenCalledOnce());
    expect(mocks.selectFolderWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ root: "/repo", workbenchSlot: 2 }),
      { isCurrent: expect.any(Function), onUnsettled: expect.any(Function) },
    );
  });
});
