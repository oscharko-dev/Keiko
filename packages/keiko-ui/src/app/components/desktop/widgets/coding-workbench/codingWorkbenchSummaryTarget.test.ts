import { codingWorkbenchRequestDraftTask } from "@oscharko-dev/keiko-contracts/bff-wire";
import { describe, expect, it } from "vitest";

import { summaryWorkspaceKey } from "./CodingWorkbenchWindow";

type Input = Parameters<typeof summaryWorkspaceKey>[0];

interface Facts {
  readonly instance: Readonly<Record<string, unknown>> | null;
  readonly liveRoot: string | null;
  readonly readFailed: boolean;
  readonly bound: Readonly<Record<string, unknown>> | null;
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly task: Readonly<Record<string, unknown>> | undefined;
  readonly location: string;
  readonly selectedBranch: string | undefined;
  readonly draftHeld?: boolean;
}

const MATCHING: Facts = {
  instance: {
    workspaceKind: "managed",
    workspaceId: "ws-1",
    repositoryRoot: "/repo",
    taskBranch: "keiko/task/1",
    baseBranch: "main",
    executionLocation: "worktree",
  },
  liveRoot: "/worktrees/1",
  readFailed: false,
  bound: { workspaceId: "ws-1", root: "/worktrees/1" },
  snapshot: { workspaceId: "ws-1", conversationId: "task-1", runId: "run-1" },
  task: {
    id: "task-1",
    workspaceId: "ws-1",
    projectPath: "/repo",
    branch: "keiko/task/1",
    latestRunId: "run-1",
  },
  location: "worktree",
  selectedBranch: "main",
};

function key(facts: Facts): string | undefined {
  return summaryWorkspaceKey({
    state: { run: { value: facts.snapshot } },
    activeWorkspace: {
      activeInstance: facts.instance,
      activeBinding: { activeRoot: facts.liveRoot },
      readFailed: facts.readFailed,
    },
    runWorkspace: { bound: facts.bound },
    history: {
      detail: facts.task === undefined ? null : { task: facts.task },
      draftHeld: facts.draftHeld,
    },
    location: facts.location,
    selectedBranch: facts.selectedBranch,
  } as unknown as Input);
}

const instance = (change: Readonly<Record<string, unknown>>): Partial<Facts> => ({
  instance: { ...MATCHING.instance, ...change },
});
const task = (change: Readonly<Record<string, unknown>>): Partial<Facts> => ({
  task: { ...MATCHING.task, ...change },
});

// A turn summary offers requests ("Prepare commit", "Check again") that act on a checkout. They are
// offered only while run, saved task, live checkout and the selection name the same one.
describe("the checkout a turn summary's requests belong to", () => {
  it("is named by task, workspace and branch when everything matches", () => {
    const named = key(MATCHING) ?? "";
    // The key is also the request's private draft on the server, which finds the owning task in it.
    expect(codingWorkbenchRequestDraftTask(named)).toBe("task-1");
    const moved = (change: Partial<Facts>): string | undefined => key({ ...MATCHING, ...change });
    expect(
      new Set([
        named,
        moved({
          ...instance({ workspaceId: "ws-2" }),
          ...task({ workspaceId: "ws-2" }),
          bound: { workspaceId: "ws-2", root: "/worktrees/1" },
          snapshot: { ...MATCHING.snapshot, workspaceId: "ws-2" },
        }),
        moved({ ...instance({ taskBranch: "keiko/task/2" }), ...task({ branch: "keiko/task/2" }) }),
        moved({
          ...task({ id: "task-2" }),
          snapshot: { ...MATCHING.snapshot, conversationId: "task-2" },
        }),
        undefined,
      ]).size,
    ).toBe(5);
    expect(key({ ...MATCHING, selectedBranch: undefined })).toBe(key(MATCHING));
  });

  it("is a local checkout's own branch", () => {
    const local = { ...MATCHING, ...instance({ executionLocation: "local" }), location: "local" };
    expect(key({ ...local, selectedBranch: "keiko/task/1" })).toBe(key(MATCHING));
    expect(key({ ...local, selectedBranch: "main" })).toBeUndefined();
  });

  it.each<readonly [string, Partial<Facts>]>([
    ["no workspace is active", { instance: null }],
    ["the run has no checkout", { bound: null }],
    ["no task is shown", { task: undefined }],
    ["no run is shown", { snapshot: { ...MATCHING.snapshot, runId: undefined } }],
    ["the workspace is a plain folder", instance({ workspaceKind: "folder" })],
    ["another workspace is active", instance({ workspaceId: "ws-2" })],
    ["the run used another workspace", { snapshot: { ...MATCHING.snapshot, workspaceId: "ws-2" } }],
    ["the checkout read names another", { bound: { workspaceId: "ws-2", root: "/worktrees/1" } }],
    ["the task belongs to another workspace", task({ workspaceId: "ws-2" })],
    ["the task belongs to another repository", task({ projectPath: "/other" })],
    ["the task is on another branch", task({ branch: "keiko/task/2" })],
    ["another task is shown", task({ id: "task-2" })],
    ["the task ran again since", task({ latestRunId: "run-2" })],
    ["another location is selected", { location: "local" }],
    ["another branch is selected", { selectedBranch: "release" }],
    ["the live checkout is elsewhere", { liveRoot: "/worktrees/2" }],
    ["the live checkout could not be read", { readFailed: true }],
    ["the composer holds another task's draft", { draftHeld: true }],
  ])("is none when %s", (_name, change) => {
    expect(key({ ...MATCHING, ...change })).toBeUndefined();
  });
});
