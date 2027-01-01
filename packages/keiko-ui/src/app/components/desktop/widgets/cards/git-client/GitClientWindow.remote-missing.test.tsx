// FU-1220-11.14: pull request and merge need a remote. These cases drive the whole window, because
// the rule is the window's: the composer only shows what it is told.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitBranchListResponse, GitDeliveryCommitPreviewResponse } from "@/lib/api";
import {
  I18N_STORAGE_KEY,
  I18nProvider,
  loadLocaleMessages,
  resetLoadedMessageCatalogs,
} from "@/lib/i18n";
import {
  loadOptionalWidgetMessages,
  resetLoadedOptionalWidgetMessages,
} from "@/lib/optional-widget-i18n";
import type {
  GitHistoryResponse,
  GitRepositoryStatusResponse,
  GitRepositorySummary,
  ProjectWithAvailability,
} from "@/lib/types";
import type { GitClientSeam } from "./git-client-seam";
import { GitClientWindow } from "./GitClientWindow";

// The commit composer only counts a repository as open once its draft can be kept.
vi.mock("@/lib/chat-draft-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-draft-api")>()),
  readGitCommitDraft: vi.fn(async () => ({ text: "", revision: 0 })),
  writeGitCommitDraft: vi.fn(),
}));

// ─── ResizeObserver stub (no global shim in vitest.setup.ts) ──────────────────

if (typeof window !== "undefined" && typeof window.ResizeObserver === "undefined") {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(window, "ResizeObserver", {
    configurable: true,
    value: ResizeObserverStub,
  });
}

// ─── Fixture helpers ───────────────────────────────────────────────────────────

function makeRepo(path: string, name: string): ProjectWithAvailability {
  return {
    path,
    name,
    favorite: false,
    createdAt: 0,
    lastOpenedAt: 0,
    available: true,
    workspaceAvailable: true,
  };
}

const REPO_A = makeRepo("/repos/alpha", "alpha");
const REPO_B = makeRepo("/repos/beta", "beta");

function makeBranchList(): GitBranchListResponse {
  return {
    schemaVersion: "1",
    root: "/repos/alpha",
    available: true,
    state: "available",
    branches: [
      { name: "main", headRefHash: "aaa", current: true },
      { name: "feat/a11y", headRefHash: "bbb", current: false },
    ],
    truncated: false,
  };
}

function makeStatus(
  overrides: Partial<GitRepositoryStatusResponse> = {},
): GitRepositoryStatusResponse {
  return {
    schemaVersion: "1",
    root: "/repos/alpha",
    commitDraftOwner: "a".repeat(64),
    state: "available",
    available: true,
    detached: false,
    clean: false,
    branch: "main",
    stagedCount: 1,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    changes: [
      {
        path: "src/foo.ts",
        indexStatus: "M",
        worktreeStatus: " ",
        staged: true,
        unstaged: false,
        untracked: false,
        conflicted: false,
      },
    ],
    truncated: false,
    maxChanges: 50,
    ...overrides,
  };
}

function makeCommitPreview(): GitDeliveryCommitPreviewResponse {
  return {
    schemaVersion: "1",
    summary: { stagedFileCount: 1, areaCount: 1, areas: ["src"], touchesTests: false },
    intent: { warnings: [], mixedScope: false, isWip: false },
    messageValidation: { ok: true },
    preflightFindingCodes: [],
    signatureRequirement: "not-required",
    policyOutcome: "allowed",
  };
}

function makeSummary(overrides: Partial<GitRepositorySummary> = {}): GitRepositorySummary {
  return {
    schemaVersion: "1",
    root: "/repos/alpha",
    state: "available",
    available: true,
    branch: "main",
    detached: false,
    ahead: 0,
    behind: 0,
    stagedCount: 1,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    clean: false,
    upstream: { ref: "origin/main", remote: "origin", branch: "main" },
    remotes: [{ name: "origin" }],
    truncated: false,
    ...overrides,
  };
}

function makeHistory(overrides: Partial<GitHistoryResponse> = {}): GitHistoryResponse {
  return {
    schemaVersion: "1",
    root: "/repos/alpha",
    state: "available",
    available: true,
    entries: [
      {
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        shortSha: "aaaaaaa",
        subject: "feat: history detail",
        author: "Ada",
        date: "2026-06-27T10:00:00Z",
        refs: ["HEAD -> main"],
        parentCount: 1,
        changedFileCount: 2,
      },
    ],
    limit: 50,
    skip: 0,
    truncated: false,
    ...overrides,
  };
}

// ─── makeClient factory ────────────────────────────────────────────────────────

function makeClient(overrides: Partial<GitClientSeam> = {}): GitClientSeam {
  return {
    listRepositories: vi.fn(async () => ({ projects: [REPO_A, REPO_B] })),
    registerRepository: vi.fn(async ({ path }) => ({
      project: path === REPO_B.path ? REPO_B : REPO_A,
    })),
    reconnectRepository: vi.fn(async (path) => ({
      project: path === REPO_B.path ? REPO_B : REPO_A,
    })),
    cloneRepository: vi.fn(async () => ({ project: REPO_A })),
    initializeRepository: vi.fn(async () => ({
      schemaVersion: "1" as const,
      status: "succeeded" as const,
      initialized: true as const,
    })),
    listBranches: vi.fn(async () => makeBranchList()),
    getSummary: vi.fn(async () => makeSummary()),
    getHistory: vi.fn(async () => makeHistory({ entries: [] })),
    getRemotes: vi.fn(async () => ({
      schemaVersion: "1" as const,
      root: "/repos/alpha",
      state: "available" as const,
      available: true,
      remotes: [{ name: "origin" }],
      truncated: false,
    })),
    getStatus: vi.fn(async () => makeStatus()),
    getDiff: vi.fn(async () => ({
      schemaVersion: "1" as const,
      root: "/repos/alpha",
      state: "available" as const,
      available: true,
      scope: "all" as const,
      diff: "",
      truncated: false,
      maxBytes: 131072,
    })),
    getStructuredDiff: vi.fn(async () => ({
      schemaVersion: "1" as const,
      scope: "unstaged" as const,
      files: [],
      truncated: false,
      totalFiles: 0,
      totalBytes: 0,
      maxBytes: 524288 as const,
      maxFiles: 400 as const,
    })),
    // Carry-forward mutation stubs — not exercised by the shell; typed against the real seam
    // method signatures so the stubs satisfy TS without `any`.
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
    commitPreview: vi.fn<GitClientSeam["commitPreview"]>(async () => makeCommitPreview()),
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

const NO_REMOTES: Awaited<ReturnType<GitClientSeam["getRemotes"]>> = {
  schemaVersion: "1" as const,
  root: "/repos/alpha",
  state: "available" as const,
  available: true,
  remotes: [],
  truncated: false,
};

const delivery = (name: RegExp): HTMLElement => screen.getByRole("button", { name });

async function open(client: GitClientSeam): Promise<void> {
  render(<GitClientWindow projectId={REPO_A.path} client={client} />);
  await waitFor(() => expect(client.getSummary).toHaveBeenCalled());
  await screen.findByRole("button", { name: /create pull request/i });
}

describe("Git window without a remote", () => {
  it("holds pull request and merge back and offers them once a remote was added", async () => {
    const getSummary = vi.fn(async () => makeSummary({ remotes: [] }));
    const getRemotes = vi.fn(async () => NO_REMOTES);
    const client = makeClient({ getSummary, getRemotes });
    await open(client);
    await waitFor(() => expect(delivery(/create pull request/i)).toBeDisabled());
    expect(delivery(/^merge/i)).toBeDisabled();

    // The person adds the remote in a terminal and comes back; the status does not change.
    getSummary.mockImplementation(async () => makeSummary());
    getRemotes.mockImplementation(async () => ({ ...NO_REMOTES, remotes: [{ name: "origin" }] }));
    fireEvent.blur(window);
    fireEvent.focus(window);
    await waitFor(() => expect(delivery(/create pull request/i)).toBeEnabled(), {
      timeout: 4_000,
    });
    // The list the pull request form takes its repository from is read again too.
    await waitFor(() => expect(getRemotes.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it.each([
    ["one remote", { getSummary: vi.fn(async () => makeSummary()) }],
    [
      "a summary that could not be read",
      {
        getSummary: vi.fn(async () => Promise.reject(new Error("unreachable"))),
        getRemotes: vi.fn(async () => NO_REMOTES),
      },
    ],
    [
      "a summary still being read",
      {
        getSummary: vi.fn(() => new Promise<never>(() => undefined)),
        getRemotes: vi.fn(async () => NO_REMOTES),
      },
    ],
  ])("leaves them available with %s", async (_case, overrides) => {
    await open(makeClient(overrides));
    await waitFor(() => expect(delivery(/create pull request/i)).toBeEnabled());
    expect(delivery(/^merge/i)).toBeEnabled();
  });
});
