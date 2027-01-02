function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

// Behavioural unit tests for the GitClientWindow shell (Issue #1574, Epic #1571).
// Uses a makeClient(overrides) factory returning a GitClientSeam with vi.fn() stubs so
// no module-level vi.mock() is needed (the client prop is the DI seam).
//
// Coverage targets (EV2/EV4):
//   - Repository selector lists multiple repos; selecting calls updateCfg/onSelect
//   - Add-repository dialog: clone → cloneRepository; open-local → registerRepository
//   - Toolbar: Open in Editor / Open Files call callbacks with current root; Sync renders
//   - Changes/History tabs: role=tab, aria-selected toggles, keyboard Left/Right/Home/End
//   - Empty state (no repo), loading state, error state all render finished states
//   - Changed-files list renders from status with glyphs; selecting a change triggers diff
//   - Visible words: Git, Repository, Changes, History, Branch, Commit, Sync, Pull Request, Merge
//   - Absent words: Governance, Governed Git, Delivery path

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { Profiler, useCallback, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type {
  GitChangedFile,
  GitHistoryEntry,
  GitHistoryResponse,
  GitRemotesResponse,
  GitRepositoryDiffResponse,
  GitRepositorySummary,
  GitSyncPreview,
  ProjectWithAvailability,
} from "@/lib/types";
import type {
  GitBranchListResponse,
  GitDeliveryCommitDraftResponse,
  GitDeliveryMergePreviewResponse,
  GitDeliveryCommitPreviewResponse,
  GitDeliveryPrPreviewResponse,
  GitDeliveryPushPreviewResponse,
} from "@/lib/api";
import { ApiError } from "@/lib/api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import type { GitRepositoryStatusResponse } from "@/lib/types";
import type { GitPersonPushReview } from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import type { GitEditorDiffResponse } from "@oscharko-dev/keiko-contracts";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import {
  redeemCodingAppSessionPairingNavigation,
  requestCodingAppSessionReinspection,
  type CodingAppSessionPairingSeams,
} from "@/lib/coding-app-session-client";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import type { GitClientSeam } from "./git-client-seam";
import { RepositoryCommitDraftNotice } from "./RepositoryCommitDraftNotice";
import { GitClientWindow } from "./GitClientWindow";
import { parseUnifiedDiff } from "../shared/diffParser";
import { notifyWorkspaceFileMutated } from "../workspace-file-events";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import { UnansweredSendError } from "@/lib/unanswered-send";
import { notifyGitRepositoryStateInvalidated } from "../git-repository-state-events";
import { notifyProjectRemoved } from "../../../hooks/useChatSession";
import type { WindowCfgValue } from "../../../windows/types";

import { readGitCommitDraft, writeGitCommitDraft } from "@/lib/chat-draft-api";

vi.mock("@/lib/chat-draft-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-draft-api")>()),
  readGitCommitDraft: vi.fn(),
  writeGitCommitDraft: vi.fn(),
}));

const checkoutDrafts = new Map<string, { text: string; revision: number }>();

// Issue #3400 — the "Connect to Chat" dialog calls fetchChats/connectGitChangeToChat directly
// (it owns no GitClientSeam methods). Only these two are replaced; every other @/lib/api export
// stays real so the rest of this file's `client` seam-only tests are unaffected.
const gitChangeChatMocks = vi.hoisted(() => ({
  fetchChats: vi.fn(),
  connectGitChangeToChat: vi.fn(),
}));
vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    fetchChats: gitChangeChatMocks.fetchChats,
    connectGitChangeToChat: gitChangeChatMocks.connectGitChangeToChat,
  };
});

const nativeFileDialogMock = vi.hoisted(() => ({
  pickWithNativeDialog: vi.fn(),
  // The folder button asks when the hook has not answered yet; a platform without a chooser says no.
  nativeFileDialogSupported: vi.fn(() => Promise.resolve(false)),
}));

vi.mock("@/lib/native-file-dialog", () => nativeFileDialogMock);
const nativeFileDialogCapability = vi.hoisted(() => ({ supported: true }));
vi.mock("../../../hooks/useNativeFileDialogCapability", () => ({
  useNativeFileDialogCapability: (): boolean => nativeFileDialogCapability.supported,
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

// A notice or outcome can survive a second request. Read the expected reply
// from the current panel on each observation, even if React replaces the node.
async function findResultText(
  id: string,
  text: string,
  root: HTMLElement = document.body,
): Promise<HTMLElement> {
  return waitFor(() => {
    const result = within(root).getByTestId(id);
    expect(result).toHaveTextContent(text);
    return result;
  });
}

function makeRepo(
  path: string,
  name: string,
  extra?: Partial<ProjectWithAvailability>,
): ProjectWithAvailability {
  return {
    path,
    name,
    favorite: false,
    createdAt: 0,
    lastOpenedAt: 0,
    available: true,
    workspaceAvailable: true,
    ...extra,
  };
}

const REPO_A = makeRepo("/repos/alpha", "alpha");
const REPO_B = makeRepo("/repos/beta", "beta");

function makeBranchList(overrides: Partial<GitBranchListResponse> = {}): GitBranchListResponse {
  return {
    schemaVersion: "1",
    root: "/repos/alpha",
    available: true,
    state: "available",
    branches: [
      { name: "main", headRefHash: "aaa", current: true },
      { name: "feat/x", headRefHash: "bbb", current: false },
    ],
    truncated: false,
    ...overrides,
  };
}

// Every status read passes its options, so a path pin names the second argument too.
const SIGNAL_OPTIONS = expect.objectContaining({ signal: expect.any(AbortSignal) });

// The repositories the window read, regardless of the options each read carried.
function statusReadPaths(client: GitClientSeam): unknown[] {
  return vi.mocked(client.getStatus).mock.calls.map((call) => call[0]);
}

// The Git-client settlements a test's diagnostic writer captured (PR #3625 review).
function captureRetrySettlements(): () => ClientDiagnosticMeta[] {
  const metas: (ClientDiagnosticMeta | undefined)[] = [];
  setClientDiagnosticWriter((_message, meta) => metas.push(meta));
  return () => metas.flatMap((meta) => (meta?.gitClientOperation === undefined ? [] : [meta]));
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
    clean: true,
    branch: "main",
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    changes: [],
    truncated: false,
    maxChanges: 50,
    ...overrides,
  };
}

function change(path: string, flags: Partial<GitChangedFile> = {}): GitChangedFile {
  return {
    path,
    indexStatus: " ",
    worktreeStatus: " ",
    staged: false,
    unstaged: false,
    untracked: false,
    conflicted: false,
    ...flags,
  };
}

// Staging/commit journeys start without conflicts; indicator/sync journeys opt into the conflict.
function makeStatusRich(includeConflict = false): GitRepositoryStatusResponse {
  return makeStatus({
    clean: false,
    stagedCount: 2,
    unstagedCount: 2,
    untrackedCount: 1,
    conflictedCount: includeConflict ? 1 : 0,
    changes: [
      change("src/index.ts", { indexStatus: "M", staged: true }),
      change("README.md", { worktreeStatus: "M", unstaged: true }),
      change("notes.txt", { indexStatus: "?", worktreeStatus: "?", untracked: true }),
      ...(includeConflict
        ? [change("merge.ts", { indexStatus: "U", worktreeStatus: "U", conflicted: true })]
        : []),
      change("partial.ts", { indexStatus: "M", worktreeStatus: "M", staged: true, unstaged: true }),
    ],
  });
}

function makeStatusWithChanges(): GitRepositoryStatusResponse {
  return makeStatus({
    clean: false,
    stagedCount: 1,
    unstagedCount: 1,
    changes: [
      {
        path: "src/index.ts",
        indexStatus: "M",
        worktreeStatus: " ",
        staged: true,
        unstaged: false,
        untracked: false,
        conflicted: false,
      },
      {
        path: "README.md",
        indexStatus: " ",
        worktreeStatus: "M",
        staged: false,
        unstaged: true,
        untracked: false,
        conflicted: false,
      },
    ],
  });
}

function makeSummary(overrides: Partial<GitRepositorySummary> = {}): GitRepositorySummary {
  return {
    schemaVersion: "1",
    root: "/repos/alpha",
    state: "available",
    available: true,
    branch: "main",
    detached: false,
    upstream: { ref: "origin/main", remote: "origin", branch: "main" },
    ahead: 0,
    behind: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    clean: true,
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
        subject: "feat: add history",
        author: "Ada",
        date: "2026-06-27T10:00:00Z",
        refs: ["HEAD -> main", "origin/main"],
        parentCount: 1,
        changedFileCount: 3,
      },
      {
        sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        shortSha: "bbbbbbb",
        subject: "fix: repair sync",
        author: "Grace",
        date: "2026-06-27T11:00:00Z",
        refs: [],
        parentCount: 2,
        changedFileCount: 1,
      },
    ],
    limit: 50,
    skip: 0,
    truncated: false,
    ...overrides,
  };
}

function makeHistoryEntry(index: number): GitHistoryEntry {
  const sha = index.toString(16).padStart(40, "0");
  return {
    sha,
    shortSha: sha.slice(0, 7),
    subject: `commit ${index.toString()}`,
    author: "Ada",
    date: "2026-06-27T10:00:00Z",
    refs: [],
    parentCount: 1,
    changedFileCount: 1,
  };
}

function makeHistoryPage(
  start: number,
  count: number,
  overrides: Partial<GitHistoryResponse> = {},
): GitHistoryResponse {
  return makeHistory({
    entries: Array.from({ length: count }, (_entry, offset) => makeHistoryEntry(start + offset)),
    skip: start,
    truncated: true,
    ...overrides,
  });
}

function makeProjectResponse(repo: ProjectWithAvailability): {
  readonly project: ProjectWithAvailability;
} {
  return { project: repo };
}

function makeDiffResponse(
  diff: string,
  overrides: { readonly truncated?: boolean } = {},
): GitRepositoryDiffResponse {
  return {
    schemaVersion: "1" as const,
    root: "/repos/alpha",
    state: "available" as const,
    available: true,
    scope: "all" as const,
    diff,
    truncated: overrides.truncated ?? false,
    maxBytes: 131072,
  };
}

function makeCommitPreview(
  overrides: Partial<GitDeliveryCommitPreviewResponse> = {},
): GitDeliveryCommitPreviewResponse {
  return {
    schemaVersion: "1",
    summary: { stagedFileCount: 1, areaCount: 1, areas: ["src"], touchesTests: false },
    intent: { warnings: [], mixedScope: false, isWip: false },
    messageValidation: { ok: true },
    preflightFindingCodes: [],
    signatureRequirement: "not-required",
    policyOutcome: "allowed",
    ...overrides,
  };
}

function makeCommitDraft(
  suggestedMessage = "chore: update staged changes\n\nBody.",
): GitDeliveryCommitDraftResponse {
  return {
    schemaVersion: "1",
    status: "succeeded",
    source: "model",
    suggestedMessage,
    summary: { stagedFileCount: 2, areaCount: 1, areas: ["src"], touchesTests: false },
  };
}

const PULL_TARGET = "a".repeat(64);

function makeSyncPreview(
  operation: "fetch" | "pull",
  overrides: Partial<GitSyncPreview> = {},
): GitSyncPreview {
  return {
    schemaVersion: "1",
    operation,
    available: true,
    state: "available",
    branch: "main",
    detached: false,
    upstream: { ref: "origin/main", remote: "origin", branch: "main" },
    remote: "origin",
    ahead: 0,
    behind: 0,
    hasRemote: true,
    hasUpstream: true,
    dirty: false,
    executable: true,
    pullTarget: operation === "pull" && overrides.executable !== false ? PULL_TARGET : undefined,
    ...overrides,
  };
}

// #3394 review: `headCommitSha` defaults to a well-formed object id so every existing test that
// mocks a successful preview keeps exercising the capture-and-resubmit path (GitClientWindow.tsx's
// `runPushSync` refuses to propose when a preview carries no `headCommitSha`, matching
// `pushExecution.ts`'s own fail-closed handling of an unborn-HEAD preview). A test proving the
// unborn-HEAD block overrides this explicitly to `undefined`.
/** Confirms the question before a push. */
async function confirmPush(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const question = await screen.findByRole("alertdialog", { name: /^Push / });
  await user.click(within(question).getByRole("button", { name: "Push" }));
}

/** Confirms the question before a new pull request. */
async function confirmPullRequest(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const question = await screen.findByRole("alertdialog", { name: "Create this pull request?" });
  await user.click(within(question).getByRole("button", { name: "Create pull request" }));
}

function makePushPreview(
  overrides: Partial<GitDeliveryPushPreviewResponse> = {},
): GitDeliveryPushPreviewResponse {
  return {
    schemaVersion: "1",
    remoteAlias: "origin",
    remoteBranchName: "main",
    sourceBranchName: "main",
    headCommitSha: "a".repeat(40),
    riskClass: "normal",
    wouldCreateRemoteBranch: false,
    wouldTriggerChecks: true,
    forceBlocked: false,
    signatureRequirement: "not-required",
    preflightBlockingCodes: [],
    preflightAdvisoryCodes: [],
    policyOutcome: "allowed",
    review: makePushReview(),
    ...overrides,
  };
}

const PUSH_DIGEST = "d".repeat(64);

function makePushReview(overrides: Partial<GitPersonPushReview> = {}): GitPersonPushReview {
  return {
    digest: PUSH_DIGEST,
    destination: "git.example.com/acme/app",
    repository: "acme/app",
    server: "git.example.com",
    sourceBranch: "main",
    targetBranch: "main",
    targetState: "known",
    commitCount: 2,
    commits: [
      { id: "1".repeat(40), subject: "Share text equality checks" },
      { id: "2".repeat(40), subject: "Keep focus on the split diff" },
    ],
    uncommittedCount: 0,
    localPushStepsSkipped: false,
    ...overrides,
  };
}

function makePrPreview(
  overrides: Partial<GitDeliveryPrPreviewResponse> = {},
): GitDeliveryPrPreviewResponse {
  return {
    schemaVersion: "1",
    actionKind: "pr-create",
    headBranchName: "main",
    baseBranchName: "main",
    headCommitSha: "a".repeat(40),
    riskClass: "protected-or-merge",
    riskSeverity: 3,
    isDraft: false,
    policyOutcome: "allowed",
    composedTitle: "feat: test pull request",
    composedBody: "Updates the Git window.",
    riskNarrative: "Repository UI integration.",
    recommendation: "create-ready",
    readiness: { objectExists: false, reviewReady: true, blockerCodes: [] },
    suggestedLabels: [],
    suggestedIssueRefs: ["#1577"],
    titleByteLength: 23,
    bodyByteLength: 23,
    review: {
      digest: PUSH_DIGEST,
      title: "feat: x",
      headBranch: "feature",
      baseBranch: "main",
    },
    ...overrides,
  };
}

function makeMergePreview(
  overrides: Partial<GitDeliveryMergePreviewResponse> = {},
): GitDeliveryMergePreviewResponse {
  return {
    schemaVersion: "1",
    actionKind: "merge",
    baseBranchName: "main",
    headBranchName: "main",
    prExternalId: "1577",
    riskClass: "protected-or-merge",
    riskSeverity: 4,
    requestedStrategy: "squash",
    requestedStrategyEligible: true,
    mergeAuthority: "available",
    eligibleStrategies: ["squash", "provider-default"],
    selectedDefaultStrategy: "squash",
    recommendation: "merge-ready",
    policyOutcome: "approval-gated",
    requiresApproval: true,
    readiness: { mergeable: true, blockers: [] },
    ...overrides,
  };
}

// ─── makeClient factory ────────────────────────────────────────────────────────

function makeClient(overrides: Partial<GitClientSeam> = {}): GitClientSeam {
  return {
    listRepositories: vi.fn(async () => ({ projects: [REPO_A, REPO_B] })),
    registerRepository: vi.fn(async ({ path }) =>
      makeProjectResponse(path === REPO_B.path ? REPO_B : REPO_A),
    ),
    reconnectRepository: vi.fn(async (path) =>
      makeProjectResponse(path === REPO_B.path ? REPO_B : REPO_A),
    ),
    cloneRepository: vi.fn(async () => makeProjectResponse(REPO_A)),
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
    getDiff: vi.fn(async () => makeDiffResponse("")),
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
    // Carry-forward mutation refs — not called by the shell; typed against the real seam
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
    commitDraft: vi.fn<GitClientSeam["commitDraft"]>(async () => makeCommitDraft()),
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
    syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
      makeSyncPreview(input.operation),
    ),
    syncExecute: vi.fn<GitClientSeam["syncExecute"]>(async (input) => ({
      schemaVersion: "1",
      operation: input.operation,
      status: "succeeded",
      available: true,
      branch: "main",
      upstream: { ref: "origin/main", remote: "origin", branch: "main" },
      remote: input.remote,
      ahead: 0,
      behind: 0,
      truncated: false,
    })),
    pushPreview: vi.fn<GitClientSeam["pushPreview"]>(async () => makePushPreview()),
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
    prPreview: vi.fn<GitClientSeam["prPreview"]>(async () => makePrPreview()),
    prApprove: vi.fn<GitClientSeam["prApprove"]>(async () => ({
      schemaVersion: "1",
      approval: { schemaVersion: "1", approvalId: "gda_gcw_pr", approvalToken: "token-gcw-pr" },
      expiresAt: "2026-01-01T00:00:00.000Z",
    })),
    prExecute: vi.fn<GitClientSeam["prExecute"]>(async () => ({
      schemaVersion: "1",
      status: "succeeded",
      actionKind: "pr-create",
      createdPrExternalId: "1577",
    })),
    prDescriptionPreview: vi.fn<GitClientSeam["prDescriptionPreview"]>(async () => ({
      outcome: "blocked",
      reason: "approval-required",
    })),
    prDescriptionApprove: vi.fn<GitClientSeam["prDescriptionApprove"]>(async () => ({
      schemaVersion: "1",
      proposalId: "prop-gcw",
      expiresAt: "2026-01-01T00:00:00.000Z",
    })),
    prDescriptionApply: vi.fn<GitClientSeam["prDescriptionApply"]>(async () => ({
      outcome: "blocked",
      reason: "approval-required",
    })),
    prDescriptionStatus: vi.fn<GitClientSeam["prDescriptionStatus"]>(async () => ({
      outcome: "blocked",
      reason: "approval-required",
    })),
    mergePreview: vi.fn<GitClientSeam["mergePreview"]>(async () => makeMergePreview()),
    mergeApprove: vi.fn<GitClientSeam["mergeApprove"]>(async () => ({
      schemaVersion: "1",
      approval: { schemaVersion: "1", approvalId: "gda_gcw", approvalToken: "token-gcw" },
      expiresAt: "2026-01-01T00:00:00.000Z",
    })),
    mergeExecute: vi.fn<GitClientSeam["mergeExecute"]>(async () => ({
      schemaVersion: "1",
      status: "succeeded",
      actionKind: "merge",
      merged: true,
    })),
    ...overrides,
  };
}

/**
 * #4103: a refused repository stays the window's configured folder. Clearing it (in any form) re-keyed
 * the desktop's window onto the globally selected repository and dropped the refusal notice.
 */
function expectConfiguredFolderKept(updateCfg: Mock): void {
  const patches = updateCfg.mock.calls.map(([patch]) => patch as Record<string, unknown>);
  expect(patches.filter((patch) => Object.hasOwn(patch, "projectPath"))).toStrictEqual([]);
}

/**
 * The desktop's Git window mount (`governedGit` in widgets/repositoryHosts.tsx): the window is keyed by its
 * resolved root, an empty `projectPath` falls back to the global selected repository, and
 * `updateCfg` is the window frame's stable merge patch (WindowFrame.tsx).
 */
function DesktopKeyedGitWindow({
  client,
  selectedRoot,
  initialCfg,
}: {
  readonly client: GitClientSeam;
  readonly selectedRoot: string;
  readonly initialCfg: Record<string, WindowCfgValue>;
}): ReactNode {
  const [cfg, setCfg] = useState(initialCfg);
  const updateCfg = useCallback((patch: Record<string, WindowCfgValue>): void => {
    setCfg((current) => ({ ...current, ...patch }));
  }, []);
  const configuredRoot = cfg["projectPath"];
  const projectId =
    typeof configuredRoot === "string" && configuredRoot !== "" ? configuredRoot : selectedRoot;
  return (
    <GitClientWindow
      key={projectId}
      projectId={projectId}
      connectHandedOffRepository={cfg["connectRepository"] === true}
      client={client}
      updateCfg={updateCfg}
    />
  );
}

function makeStructuredDiffResponse(
  diff = "",
  scope: "staged" | "unstaged" = "unstaged",
): GitEditorDiffResponse {
  const parsed = parseUnifiedDiff(diff);
  return {
    schemaVersion: "1" as const,
    scope,
    files: parsed.files.map((file) => ({
      ...file,
      layer: scope === "staged" ? ("staged" as const) : ("worktree" as const),
    })),
    truncated: parsed.truncated,
    totalFiles: parsed.files.length,
    totalBytes: parsed.totalBytes,
    maxBytes: 524288 as const,
    maxFiles: 400 as const,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

afterEach(() => {
  resetClientDiagnosticWriter();
  vi.clearAllMocks();
});

// Issue #3400 — a sane default so any toolbar action that happens to mount ConnectToChatDialog
// (even in a test that isn't exercising it) resolves instead of leaving an unhandled rejection.
beforeEach(() => {
  checkoutDrafts.clear();
  vi.mocked(readGitCommitDraft)
    .mockReset()
    .mockImplementation(async (key) => checkoutDrafts.get(key) ?? { text: "", revision: 0 });
  vi.mocked(writeGitCommitDraft)
    .mockReset()
    .mockImplementation(async (key, update) => {
      if ((checkoutDrafts.get(key)?.revision ?? 0) !== update.expectedRevision)
        throw new Error("Stale fixture write");
      const saved = { text: update.text, revision: update.expectedRevision + 1 };
      checkoutDrafts.set(key, saved);
      return saved;
    });
  gitChangeChatMocks.fetchChats.mockResolvedValue({ chats: [] });
});

// A toolbar control can mount before its repository read has made it usable.
// Wait for readiness and click once, outside the observer.
async function readyAction(name: string | RegExp): Promise<HTMLElement> {
  return waitFor(() => {
    const button = screen.getByRole("button", { name });
    expect(button).toBeEnabled();
    return button;
  });
}

describe("GitClientWindow — repository list", () => {
  it("lists multiple repos in the connect panel after load", async () => {
    render(<GitClientWindow client={makeClient()} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^beta/ })).toBeInTheDocument();
  });

  // ADR-0121 D9: a root the read surface refuses (Keiko's own program files) has no Git view, so
  // it is not offered as a repository.
  it("does not offer a root the read surface refuses", async () => {
    const program = { ...makeRepo("/Keiko/system/Keiko/app", "app"), readable: false };
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [REPO_A, program] })),
    });
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /app/ })).not.toBeInTheDocument();
  });

  // #4667 review: a person's repository whose parent became inaccessible is refused only because its
  // name cannot be resolved. It stays listed like a gone folder, so it can be removed.
  it("keeps listing a registration refused only for an unresolvable name", async () => {
    const locked = {
      ...makeRepo("/work/locked", "locked"),
      available: false,
      readable: false,
      readDenial: "unresolvable-name" as const,
    };
    const client = makeClient({
      listRepositories: vi.fn(() => Promise.resolve({ projects: [REPO_A, locked] })),
    });
    const user = userEvent.setup();
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();
    // It reads as unavailable, says where it is removed, and choosing it reconnects nothing.
    const row = screen.getByRole("button", { name: /^locked/ });
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveAccessibleDescription(/remove the repository from this list/u);
    expect(row).toHaveTextContent("Unavailable");
    await user.click(row);
    expect(client.reconnectRepository).not.toHaveBeenCalled();
  });

  // An id built from the path split at a space into two references, so the note was no longer the
  // row's description (#4667 review).
  it("keeps the note as the description of an unavailable row whose path has a space", async () => {
    const spaced = {
      ...makeRepo("/work/My Repo", "My Repo"),
      available: false,
      readable: false,
      readDenial: "unresolvable-name" as const,
    };
    const client = makeClient({
      listRepositories: vi.fn(() => Promise.resolve({ projects: [REPO_A, spaced] })),
    });
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^My Repo/ })).toHaveAccessibleDescription(
      /remove the repository from this list/u,
    );
  });

  // #3652: a transient repository-list failure left Recent repositories empty with an error and no
  // way to retry — the list was requested again only after an unrelated re-pair or a successful
  // add-repository flow, stranding the normal selection path.
  it("retries a failed repository list from the connect panel", async () => {
    const user = userEvent.setup();
    let finishRetry!: (result: { projects: readonly ProjectWithAvailability[] }) => void;
    const pending = new Promise<{ projects: readonly ProjectWithAvailability[] }>((resolve) => {
      finishRetry = resolve;
    });
    const listRepositories = vi
      .fn<GitClientSeam["listRepositories"]>()
      .mockRejectedValueOnce(new Error("repository list unavailable"))
      .mockReturnValueOnce(pending);
    const client = makeClient({ listRepositories });
    render(<GitClientWindow client={client} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("repository list unavailable");
    expect(screen.queryByRole("button", { name: /^alpha/ })).not.toBeInTheDocument();

    const retry = screen.getByRole("button", { name: /^Retry/ });
    await user.click(retry);
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(retry);
    expect(listRepositories).toHaveBeenCalledTimes(2);

    await act(async () => {
      finishRetry({ projects: [REPO_A, REPO_B] });
    });

    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^beta/ })).toBeInTheDocument();
  });

  it("keeps the repository list Retry focused across session reinspection", async () => {
    const user = userEvent.setup();
    type Projects = Awaited<ReturnType<GitClientSeam["listRepositories"]>>;
    let finishFirst!: (result: Projects) => void;
    let finishReplacement!: (result: Projects) => void;
    const first = new Promise<Projects>((resolve) => {
      finishFirst = resolve;
    });
    const replacement = new Promise<Projects>((resolve) => {
      finishReplacement = resolve;
    });
    const listRepositories = vi
      .fn<GitClientSeam["listRepositories"]>()
      .mockRejectedValueOnce(new Error("repository list unavailable"))
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(replacement);
    render(<GitClientWindow client={makeClient({ listRepositories })} />);

    const retry = await screen.findByRole("button", { name: "Retry" });
    await user.click(retry);
    act(() => {
      requestCodingAppSessionReinspection();
    });
    expect(listRepositories).toHaveBeenCalledTimes(3);
    await act(async () => {
      finishFirst({ projects: [] });
    });
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");

    await act(async () => {
      finishReplacement({ projects: [REPO_A] });
    });
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();
    expect(retry).not.toBeInTheDocument();
  });

  it.each(["fails again", "succeeds"] as const)(
    "keeps the focused Retry in place while a background read of the list %s",
    async (outcome) => {
      type Projects = Awaited<ReturnType<GitClientSeam["listRepositories"]>>;
      let settle!: (result: Projects | Error) => void;
      const background = new Promise<Projects>((resolve, reject) => {
        settle = (result): void => {
          if (result instanceof Error) reject(result);
          else resolve(result);
        };
      });
      const listRepositories = vi
        .fn<GitClientSeam["listRepositories"]>()
        .mockRejectedValueOnce(new Error("repository list unavailable"))
        .mockReturnValueOnce(background);
      render(<GitClientWindow client={makeClient({ listRepositories })} />);
      const retry = await screen.findByRole("button", { name: "Retry" });
      act(() => {
        retry.focus();
        notifyProjectRemoved("/repos/elsewhere");
      });
      expect(listRepositories).toHaveBeenCalledTimes(2);
      expect(retry).toHaveFocus();
      expect(retry).toHaveAttribute("aria-disabled", "true");

      await act(async () => {
        settle(outcome === "succeeds" ? { projects: [REPO_A] } : new Error("still unavailable"));
      });
      if (outcome === "succeeds") {
        expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();
        expect(retry).not.toBeInTheDocument();
      } else {
        await waitFor(() => expect(retry).toHaveFocus());
        expect(retry).not.toHaveAttribute("aria-disabled");
        expect(screen.getByRole("alert")).toHaveTextContent("still unavailable");
      }
    },
  );

  // The failed list commits before React runs its passive effects. A background read that starts in
  // that gap must not be ended by the decision the older render made.
  it("keeps the Retry when a background read starts right as the failure appears", async () => {
    const listRepositories = vi
      .fn<GitClientSeam["listRepositories"]>()
      .mockRejectedValueOnce(new Error("repository list unavailable"))
      .mockReturnValue(new Promise(() => undefined));
    const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previous = environment.IS_REACT_ACT_ENVIRONMENT;
    render(<GitClientWindow client={makeClient({ listRepositories })} />);
    environment.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      const retry = await new Promise<HTMLElement>((resolve) => {
        const observer = new MutationObserver(() => {
          const button = screen.queryByRole("button", { name: "Retry" });
          if (button === null) return;
          observer.disconnect();
          button.focus();
          notifyProjectRemoved("/repos/elsewhere");
          resolve(button);
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(listRepositories).toHaveBeenCalledTimes(2);
      expect(retry).toBeInTheDocument();
      expect(retry).toHaveFocus();
    } finally {
      environment.IS_REACT_ACT_ENVIRONMENT = previous === true;
    }
  });

  // #4667: a repository removed in the Coding Workbench leaves an open Git window's list at once,
  // instead of staying offered until a later reload.
  it("drops a repository another surface removed from its list", async () => {
    let projects = [REPO_A, REPO_B];
    const client = makeClient({ listRepositories: vi.fn(() => Promise.resolve({ projects })) });
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("button", { name: /^beta/ })).toBeInTheDocument();

    projects = [REPO_A];
    act(() => {
      notifyProjectRemoved(REPO_B.path);
    });

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^beta/ })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: /^alpha/ })).toBeInTheDocument();
  });

  it("revalidates a repo without registering it again before persisting the path", async () => {
    const updateCfg = vi.fn();
    const client = makeClient();
    render(<GitClientWindow client={client} updateCfg={updateCfg} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^alpha/ }));

    await waitFor(() => expect(client.reconnectRepository).toHaveBeenCalledWith(REPO_A.path));
    expect(client.registerRepository).not.toHaveBeenCalled();
    expect(updateCfg).toHaveBeenCalledWith({ projectPath: REPO_A.path });
  });

  it("keeps the latest repository when overlapping reconnects resolve out of order", async (): Promise<void> => {
    let resolveAlpha!: (value: ReturnType<typeof makeProjectResponse>) => void;
    let resolveBeta!: (value: ReturnType<typeof makeProjectResponse>) => void;
    const alpha = new Promise<ReturnType<typeof makeProjectResponse>>((resolve): void => {
      resolveAlpha = resolve;
    });
    const beta = new Promise<ReturnType<typeof makeProjectResponse>>((resolve): void => {
      resolveBeta = resolve;
    });
    const updateCfg = vi.fn();
    const client = makeClient({
      reconnectRepository: vi.fn((path): Promise<ReturnType<typeof makeProjectResponse>> =>
        path === REPO_A.path ? alpha : beta,
      ),
    });
    render(<GitClientWindow client={client} updateCfg={updateCfg} />);

    fireEvent.click(await screen.findByRole("button", { name: /^alpha/ }));
    fireEvent.click(screen.getByRole("button", { name: /^beta/ }));
    act((): void => resolveBeta(makeProjectResponse(REPO_B)));
    await waitFor((): void => {
      expect(updateCfg).toHaveBeenCalledWith({ projectPath: REPO_B.path });
    });

    act((): void => resolveAlpha(makeProjectResponse(REPO_A)));
    await waitFor((): void => {
      expect(client.reconnectRepository).toHaveBeenCalledTimes(2);
    });
    expect(updateCfg).not.toHaveBeenCalledWith({ projectPath: REPO_A.path });
    expect(screen.getByRole("combobox", { name: "Repository" })).toHaveTextContent("beta");
  });

  it("ignores a stale reconnect failure after a newer selection succeeds", async (): Promise<void> => {
    let rejectAlpha!: (reason: unknown) => void;
    let resolveBeta!: (value: ReturnType<typeof makeProjectResponse>) => void;
    const alpha = new Promise<ReturnType<typeof makeProjectResponse>>((_resolve, reject): void => {
      rejectAlpha = reject;
    });
    const beta = new Promise<ReturnType<typeof makeProjectResponse>>((resolve): void => {
      resolveBeta = resolve;
    });
    const client = makeClient({
      reconnectRepository: vi.fn((path): Promise<ReturnType<typeof makeProjectResponse>> =>
        path === REPO_A.path ? alpha : beta,
      ),
    });
    render(<GitClientWindow client={client} />);

    fireEvent.click(await screen.findByRole("button", { name: /^alpha/ }));
    fireEvent.click(screen.getByRole("button", { name: /^beta/ }));
    act((): void => resolveBeta(makeProjectResponse(REPO_B)));
    await waitFor((): void => {
      expect(screen.getByRole("combobox", { name: "Repository" })).toHaveTextContent("beta");
    });

    act((): void => rejectAlpha(new Error("stale reconnect failed")));
    await waitFor((): void => {
      expect(client.reconnectRepository).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByText("stale reconnect failed")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Repository" })).toHaveTextContent("beta");
  });

  it.each([
    ["false", { ...REPO_A, workspaceAvailable: false }],
    [
      "absent",
      {
        path: REPO_A.path,
        name: REPO_A.name,
        favorite: false,
        createdAt: 0,
        lastOpenedAt: 0,
        available: true,
      },
    ],
  ] satisfies readonly (readonly [string, ProjectWithAvailability])[])(
    "rejects a reconnect whose workspace membership is %s",
    async (_label, project) => {
      const updateCfg = vi.fn();
      const client = makeClient({
        reconnectRepository: vi.fn(async () => makeProjectResponse(project)),
      });
      render(<GitClientWindow client={client} updateCfg={updateCfg} />);
      fireEvent.click(await screen.findByRole("button", { name: /^alpha/ }));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "This repository is not currently connected to a workspace.",
      );
      expect(updateCfg).not.toHaveBeenCalledWith({ projectPath: REPO_A.path });
      expect(client.listBranches).not.toHaveBeenCalled();
      expect(client.getStatus).not.toHaveBeenCalled();
    },
  );

  it("rejects an unavailable reconnect", async () => {
    const updateCfg = vi.fn();
    const client = makeClient({
      reconnectRepository: vi.fn(async () => makeProjectResponse({ ...REPO_A, available: false })),
    });
    render(<GitClientWindow client={client} updateCfg={updateCfg} />);
    fireEvent.click(await screen.findByRole("button", { name: /^alpha/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This local repository is unavailable. Choose another repository.",
    );
    expect(updateCfg).not.toHaveBeenCalledWith({ projectPath: REPO_A.path });
    expect(client.getStatus).not.toHaveBeenCalled();
  });

  it("selecting a repo triggers a branch and status load for the chosen path", async () => {
    const client = makeClient();
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^alpha/ }));

    await waitFor(() =>
      expect(client.listBranches).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );
    expect(client.getStatus).toHaveBeenCalledWith(REPO_A.path, SIGNAL_OPTIONS);
  });

  it("announces an unverified commit draft as a native status without an extra focus stop", () => {
    render(<RepositoryCommitDraftNotice recovery={undefined} persistence={undefined} unverified />);
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("Saved draft not loaded");
    expect(notice).toBeInstanceOf(HTMLOutputElement);
    expect(notice.tabIndex).toBe(-1);
  });

  it("admits typing only after status proves the selected checkout", async () => {
    let finish!: (response: GitRepositoryStatusResponse) => void;
    const pending = new Promise<GitRepositoryStatusResponse>((resolve) => {
      finish = resolve;
    });
    const client = makeClient({ getStatus: vi.fn(() => pending) });
    vi.mocked(readGitCommitDraft).mockResolvedValue({ text: "", revision: 0 });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    expect(screen.getByLabelText("Summary")).toBeDisabled();
    expect(screen.getByLabelText("Description")).toBeDisabled();
    expect(readGitCommitDraft).not.toHaveBeenCalled();
    await act(async () => {
      finish(makeStatusRich());
      await pending;
    });
    await waitFor(() => expect(screen.getByLabelText("Summary")).toBeEnabled());
  });

  it("restores both verified Git fields after reopening and retires the committed revision", async () => {
    const saved = new Map<string, { text: string; revision: number }>();
    const owner = "a".repeat(64);
    const client = makeClient({
      getStatus: vi.fn(async () => ({ ...makeStatusRich(), commitDraftOwner: owner })),
    });
    const read = vi.fn(async (key: string) => saved.get(key) ?? { text: "", revision: 0 });
    const write = vi.fn(async (key: string, change: { text: string; expectedRevision: number }) => {
      const current = saved.get(key);
      if (change.expectedRevision !== (current?.revision ?? 0)) throw new Error("Stale save");
      const next = { text: change.text, revision: change.expectedRevision + 1 };
      saved.set(key, next);
      return next;
    });
    vi.mocked(readGitCommitDraft).mockImplementation(read);
    vi.mocked(writeGitCommitDraft).mockImplementation(write);
    const summary = "fix: keep my draft";
    const body = "  The first paragraph.\n\nThe second paragraph.  \n";
    const window = (): ReactNode => <GitClientWindow projectId={REPO_A.path} client={client} />;
    const first = render(window());
    await screen.findByText("index.ts");
    fireEvent.change(screen.getByLabelText("Summary"), { target: { value: summary } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: body } });
    first.unmount();
    await waitFor(() => expect(write).toHaveBeenCalled());

    const second = render(window());
    await screen.findByText("index.ts");
    await waitFor(() => expect(screen.getByLabelText("Summary")).toHaveValue(summary));
    expect(screen.getByLabelText("Description")).toHaveValue(body);
    const commit = screen.getByRole("button", { name: /^Commit/ });
    await waitFor(() => expect(commit).toBeEnabled());
    fireEvent.click(commit);
    await waitFor(() => expect(screen.getByLabelText("Summary")).toHaveValue(""));
    await waitFor(() => expect([...saved.values()]).toMatchObject([{ text: "" }]));
    second.unmount();

    render(window());
    await screen.findByText("index.ts");
    expect(screen.getByLabelText("Summary")).toHaveValue("");
    expect(screen.getByLabelText("Description")).toHaveValue("");
  });

  it("keeps a keyed repository host on the edited message through a delayed private read", async () => {
    let finish!: (value: { text: string; revision: number }) => void;
    const pending = new Promise<{ text: string; revision: number }>((resolve) => {
      finish = resolve;
    });
    checkoutDrafts.set("a".repeat(64) + REPO_A.path, { text: "earlier\nremote", revision: 4 });
    vi.mocked(readGitCommitDraft).mockReturnValueOnce(pending);
    const client = makeClient({
      getStatus: vi.fn(async (path: string) => ({
        ...makeStatusRich(),
        root: path,
        repositoryRoot: path,
        commitDraftOwner: (path === REPO_A.path ? "a" : "b").repeat(64),
      })),
    });
    function Host(): ReactNode {
      const [path, select] = useState(REPO_A.path);
      return (
        <GitClientWindow
          projectId={path}
          key={path}
          client={client}
          updateCfg={(change) => {
            if (typeof change.projectPath === "string") select(change.projectPath);
          }}
        />
      );
    }
    const user = userEvent.setup();
    render(<Host />);
    const summary = await screen.findByLabelText("Summary");
    await waitFor(() => expect(readGitCommitDraft).toHaveBeenCalled());
    await user.type(summary, "fix: newer work");
    expect(summary).toHaveValue("fix: newer work");
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: /beta/ }));
    await act(async () => {
      finish({ text: "earlier\nremote", revision: 4 });
      await pending;
    });
    await waitFor(() => expect(screen.getByLabelText("Summary")).toHaveValue("fix: newer work"));
    await user.click(await screen.findByRole("button", { name: "Keep this draft" }));
    await waitFor(() =>
      expect(writeGitCommitDraft).toHaveBeenCalledWith("a".repeat(64) + REPO_A.path, {
        text: "fix: newer work\n",
        expectedRevision: 4,
      }),
    );
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: /beta/ }));
    await waitFor(() => expect(screen.getByLabelText("Summary")).toHaveValue(""));
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: /alpha/ }));
    await waitFor(() => expect(screen.getByLabelText("Summary")).toHaveValue("fix: newer work"));
  });

  it("keeps a commit draft for its repository while another one is selected", async () => {
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => diagnostics.push(message));
    const client = makeClient({
      getStatus: vi.fn(async (path: string) => ({
        ...makeStatusRich(),
        root: path,
        repositoryRoot: path,
      })),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    const summary = await screen.findByLabelText("Summary");
    await waitFor(() => expect(summary).toBeEnabled());
    await user.type(summary, "fix: repository alpha only");

    expect(summary).toHaveValue("fix: repository alpha only");
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: /^beta/ }));

    await waitFor(() => expect(screen.getByLabelText("Summary")).toHaveValue(""));
    expect(diagnostics).toContain("git-client: commit draft kept (repository-selection-changed)");
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: /alpha/ }));
    await waitFor(() =>
      expect(screen.getByLabelText("Summary")).toHaveValue("fix: repository alpha only"),
    );
  });

  it("refreshes Git state after requested, canonical, and aliased editor saves", async (): Promise<void> => {
    const getStatus = vi.fn(async (): Promise<GitRepositoryStatusResponse> =>
      makeStatus({ repositoryRoot: "/repos" }),
    );
    const client = makeClient({ getStatus });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await screen.findByRole("button", { name: "Branch: main" });
    const initialReads = getStatus.mock.calls.length;

    act((): void => notifyWorkspaceFileMutated(REPO_B.path));
    expect(getStatus).toHaveBeenCalledTimes(initialReads);

    act((): void => notifyWorkspaceFileMutated(REPO_A.path));
    await waitFor((): void => expect(getStatus).toHaveBeenCalledTimes(initialReads + 1));

    act((): void => notifyWorkspaceFileMutated("/repos"));
    await waitFor((): void => expect(getStatus).toHaveBeenCalledTimes(initialReads + 2));

    act((): void => notifyWorkspaceFileMutated("/editor/alias", { repositoryRoot: "/repos" }));
    await waitFor((): void => expect(getStatus).toHaveBeenCalledTimes(initialReads + 3));
  });

  // #4103 F3: an agent's edit (announced with `agent` provenance by the Coding Workbench) and a
  // change made outside Keiko (seen when the page regains focus) both re-read the status.
  it("re-reads the status for an agent mutation and when the page regains focus", async (): Promise<void> => {
    const getStatus = vi.fn(async (): Promise<GitRepositoryStatusResponse> => makeStatus());
    const client = makeClient({ getStatus });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await screen.findByRole("button", { name: "Branch: main" });
    const initialReads = getStatus.mock.calls.length;

    act((): void => notifyWorkspaceFileMutated(REPO_A.path, { provenance: "agent" }));
    await waitFor((): void => expect(getStatus).toHaveBeenCalledTimes(initialReads + 1));

    act((): void => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor((): void => expect(getStatus).toHaveBeenCalledTimes(initialReads + 2));
  });

  // Review #4573 findings 10 and 21.
  it("ends the older status read when a newer one starts, so its Git work stops", async (): Promise<void> => {
    const signals: AbortSignal[] = [];
    const getStatus = vi.fn(
      (_path: string, options?: { readonly signal?: AbortSignal | undefined }) => {
        if (options?.signal !== undefined) signals.push(options.signal);
        return signals.length === 1
          ? new Promise<GitRepositoryStatusResponse>(() => undefined)
          : Promise.resolve(makeStatus());
      },
    );
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);
    await waitFor((): void => expect(signals).toHaveLength(1));
    expect(signals[0]?.aborted).toBe(false);
    act((): void => notifyWorkspaceFileMutated(REPO_A.path));
    await waitFor((): void => expect(signals.length).toBeGreaterThan(1));
    expect(signals[0]?.aborted).toBe(true);
    expect(signals.at(-1)?.aborted).toBe(false);
  });

  it("adopts the first successful status after a failed read when the window is focused again", async (): Promise<void> => {
    let attempt = 0;
    const getStatus = vi.fn(async (): Promise<GitRepositoryStatusResponse> => {
      attempt += 1;
      if (attempt === 1) throw new Error("transport failed");
      return makeStatusWithChanges();
    });
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);
    await waitFor((): void => expect(getStatus).toHaveBeenCalledTimes(1));
    act((): void => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(await screen.findByRole("button", { name: /^index\.ts src\/, / })).toBeInTheDocument();
  });

  // WCAG 2.5.3: a person who speaks what the row shows, name first and folder after, must reach it.
  it("names a changed file by the text its row shows, in that order", async (): Promise<void> => {
    const getStatus = vi.fn(async () => makeStatusWithChanges());
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);
    const row = await screen.findByRole("button", { name: /index\.ts.*, / });
    // axe and speech input read the button's text nodes as its label, joined as they stand: what
    // they read has to open the accessible name word for word, a screen-reader-only span included.
    expect(row.textContent).toBe("index.ts src/");
    expect(row.getAttribute("aria-label")).toMatch(/^index\.ts src\/, /u);
  });

  it("holds sync for a different commit on the same branch", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatus({ headCommit: "a".repeat(40) })),
      getSummary: vi.fn(async () => makeSummary({ headCommit: "b".repeat(40) })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByRole("button", { name: /^Retry/u })).toBeVisible();
    expect(screen.getAllByText(/The Git reads disagree/u).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Run sync: Fetch" })).toBeNull();
  });

  it("refreshes both reads when the summary is the newer checkout", async () => {
    const client = makeClient({
      getStatus: vi
        .fn(async () => makeStatus({ branch: "feat/w" }))
        .mockResolvedValueOnce(makeStatus()),
      getSummary: vi.fn(async () => makeSummary({ branch: "feat/w", upstream: undefined })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await userEvent.setup().click(await screen.findByRole("button", { name: /^Retry/u }));
    expect(await screen.findByText("Commit to feat/w")).toBeVisible();
    expect(await screen.findByRole("button", { name: "Run sync: Publish upstream" })).toBeEnabled();
  });

  it("holds sync when an outside switch leaves a summary of the previous branch", async () => {
    const next = deferred<GitRepositorySummary>();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary()).mockImplementationOnce(() => next.promise),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await screen.findByText("Commit to main");
    await act(async () => next.resolve(makeSummary({ branch: "feat/w", upstream: undefined })));
    expect(screen.queryByRole("button", { name: "Run sync: Publish upstream" })).toBeNull();
    expect(screen.queryByText(/Publish feat\/w/u)).toBeNull();
    await userEvent.setup().click(await screen.findByRole("button", { name: /^Retry/u }));
    expect(await screen.findByRole("button", { name: "Run sync: Fetch" })).toBeEnabled();
  });

  // U-35 (#4491): a change made by an IDE or a terminal converges when the document becomes
  // visible, without disturbing the selected change or the commit summary being typed.
  it("converges after an outside change on visibility and keeps the selection and typed summary", async (): Promise<void> => {
    const user = userEvent.setup();
    let current = makeStatusWithChanges();
    const getStatus = vi.fn(async (): Promise<GitRepositoryStatusResponse> => current);
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);
    await user.click(await screen.findByRole("button", { name: /^index\.ts src\/, / }));
    const summary = await screen.findByLabelText("Summary");
    fireEvent.change(summary, { target: { value: "feat: keep me" } });
    const initialReads = getStatus.mock.calls.length;

    current = makeStatus({
      clean: false,
      unstagedCount: 1,
      changes: [
        ...makeStatusWithChanges().changes,
        change("scripts/gen.js", { worktreeStatus: "M", unstaged: true }),
      ],
    });
    act((): void => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await screen.findByRole("button", { name: /^gen\.js scripts\/, / });
    expect(getStatus.mock.calls.length).toBeGreaterThan(initialReads);
    expect(screen.getByRole("button", { name: /^index\.ts src\/, / })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(screen.getByLabelText("Summary")).toHaveValue("feat: keep me");
  });

  // PERF-5 (#4491): one outside change is one read cycle. The probe's fresh status is adopted by
  // the refresh it triggers instead of being read a second time, and the summary and branch reads
  // run once.
  it("adopts the probe's status instead of reading it again when an outside change is found", async (): Promise<void> => {
    let current = makeStatusWithChanges();
    const getStatus = vi.fn(async (): Promise<GitRepositoryStatusResponse> => current);
    const getSummary = vi.fn(async () => makeSummary());
    const listBranches = vi.fn(async () => makeBranchList());
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        client={makeClient({ getStatus, getSummary, listBranches })}
      />,
    );
    await screen.findByRole("button", { name: /^index\.ts src\/, / });
    const before = {
      status: getStatus.mock.calls.length,
      summary: getSummary.mock.calls.length,
      branches: listBranches.mock.calls.length,
    };

    current = makeStatus({
      clean: false,
      unstagedCount: 1,
      changes: [
        ...makeStatusWithChanges().changes,
        change("scripts/gen.js", { worktreeStatus: "M", unstaged: true }),
      ],
    });
    act((): void => {
      window.dispatchEvent(new Event("focus"));
    });
    await screen.findByRole("button", { name: /^gen\.js scripts\/, / });
    await waitFor((): void => expect(getSummary).toHaveBeenCalledTimes(before.summary + 1));

    expect(getStatus).toHaveBeenCalledTimes(before.status + 1);
    expect(listBranches).toHaveBeenCalledTimes(before.branches + 1);
  });

  it("keeps an open branch menu open across an outside-change refresh", async (): Promise<void> => {
    const user = userEvent.setup();
    let current = makeStatus();
    const getStatus = vi.fn(async (): Promise<GitRepositoryStatusResponse> => current);
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);
    await user.click(await readyAction("Branch: main"));
    expect(screen.getByRole("menuitemradio", { name: /feat\/x/ })).toBeInTheDocument();
    const reads = getStatus.mock.calls.length;
    current = makeStatusWithChanges();
    act((): void => notifyWorkspaceFileMutated(REPO_A.path));
    await waitFor((): void => expect(getStatus.mock.calls.length).toBeGreaterThan(reads));
    await screen.findByRole("button", { name: /^index\.ts src\/, / });
    expect(screen.getByRole("menuitemradio", { name: /feat\/x/ })).toBeInTheDocument();
  });

  it("asks whether the window is rendered before it probes, so a minimized window is not polled", async (): Promise<void> => {
    const checkVisibility = vi.fn((): boolean => false);
    Object.defineProperty(HTMLElement.prototype, "checkVisibility", {
      configurable: true,
      value: checkVisibility,
    });
    try {
      const getStatus = vi.fn(async (): Promise<GitRepositoryStatusResponse> => makeStatus());
      render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);
      await screen.findByRole("button", { name: "Branch: main" });
      const reads = getStatus.mock.calls.length;
      act((): void => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      // The debounced check runs and finds the window not rendered; positive control: it asked.
      await waitFor((): void => expect(checkVisibility).toHaveBeenCalled());
      expect(getStatus.mock.calls).toHaveLength(reads);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "checkVisibility");
    }
  });

  it("does not read a status on focus while no repository is connected", (): void => {
    const client = makeClient({
      listRepositories: vi.fn(
        (): Promise<{ readonly projects: readonly ProjectWithAvailability[] }> =>
          new Promise(() => undefined),
      ),
    });
    render(<GitClientWindow client={client} />);

    act((): void => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(client.getStatus).not.toHaveBeenCalled();
  });

  it("ignores the previous canonical root while a newly selected repository is loading", async (): Promise<void> => {
    let resolveBetaStatus!: (value: GitRepositoryStatusResponse) => void;
    const betaStatus = new Promise<GitRepositoryStatusResponse>((resolve): void => {
      resolveBetaStatus = resolve;
    });
    const getStatus = vi.fn((path: string): Promise<GitRepositoryStatusResponse> =>
      path === REPO_A.path
        ? Promise.resolve(makeStatus({ repositoryRoot: "/canonical/alpha" }))
        : betaStatus,
    );
    const client = makeClient({ getStatus });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("No changes")).toBeInTheDocument();

    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: /^beta/ }));
    await waitFor((): void => expect(getStatus).toHaveBeenCalledWith(REPO_B.path, SIGNAL_OPTIONS));
    expect(await screen.findByText("Loading changes…")).toBeInTheDocument();
    const readsAfterSwitch = getStatus.mock.calls.length;

    act((): void => notifyWorkspaceFileMutated("/canonical/alpha"));
    expect(getStatus).toHaveBeenCalledTimes(readsAfterSwitch);

    await act(async (): Promise<void> => {
      resolveBetaStatus(makeStatus({ root: REPO_B.path }));
      await betaStatus;
    });
  });

  it("hides stale changed-file rows while a newly selected repository is loading", async () => {
    let resolveBetaStatus!: (value: GitRepositoryStatusResponse) => void;
    const betaStatus = new Promise<GitRepositoryStatusResponse>((res) => {
      resolveBetaStatus = res;
    });
    const client = makeClient({
      getStatus: vi.fn((path: string) =>
        path === REPO_A.path ? Promise.resolve(makeStatusRich()) : betaStatus,
      ),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    // Switch to repo B via the toolbar repository selector.
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: /^beta/ }));

    await waitFor(() => expect(client.getStatus).toHaveBeenCalledWith(REPO_B.path, SIGNAL_OPTIONS));
    expect(screen.queryByLabelText("Stage README.md")).not.toBeInTheDocument();
    expect(await screen.findByText("Loading changes…")).toBeInTheDocument();

    act(() => resolveBetaStatus(makeStatus()));
  });

  it("keeps a good remote list through a status refresh", async (): Promise<void> => {
    let current = makeStatus();
    const getStatus = vi.fn(async (): Promise<GitRepositoryStatusResponse> => current);
    const client = makeClient({ getStatus });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await screen.findByRole("button", { name: "Branch: main" });
    await waitFor(() => expect(client.getRemotes).toHaveBeenCalledTimes(1));
    const summaries = vi.mocked(client.getSummary).mock.calls.length;

    current = makeStatusWithChanges();
    act((): void => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => expect(client.getSummary).toHaveBeenCalledTimes(summaries + 1));
    expect(client.getRemotes).toHaveBeenCalledTimes(1);
  });

  it.each(["listBranches", "getSummary"] as const)(
    "drops the failed %s answer of a read that a newer one replaced",
    async (read): Promise<void> => {
      let rejectOlder!: (error: Error) => void;
      const older = new Promise<never>((_resolve, reject) => {
        rejectOlder = reject;
      });
      const answer = read === "listBranches" ? makeBranchList : makeSummary;
      let reads = 0;
      let current = makeStatus();
      const client = makeClient({
        getStatus: vi.fn(async (): Promise<GitRepositoryStatusResponse> => current),
        [read]: vi.fn(() => {
          reads += 1;
          return reads === 1 ? older : Promise.resolve(answer());
        }),
      });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);
      await waitFor(() => expect(reads).toBe(1));
      await screen.findByRole("combobox", { name: "Repository" });
      current = makeStatusWithChanges();
      act((): void => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => expect(reads).toBe(2));

      await act(async () => {
        rejectOlder(new Error("stale read failure"));
      });

      expect(screen.queryByText(/stale read failure/u)).toBeNull();
    },
  );

  it("hides stale branch names while a newly selected repository is loading", async () => {
    let resolveBetaBranches!: (value: GitBranchListResponse) => void;
    let resolveBetaStatus!: (value: GitRepositoryStatusResponse) => void;
    const betaBranches = new Promise<GitBranchListResponse>((res) => {
      resolveBetaBranches = res;
    });
    const betaStatus = new Promise<GitRepositoryStatusResponse>((res) => {
      resolveBetaStatus = res;
    });
    const client = makeClient({
      listBranches: vi.fn((path: string) =>
        path === REPO_A.path ? Promise.resolve(makeBranchList()) : betaBranches,
      ),
      getStatus: vi.fn((path: string) =>
        path === REPO_A.path ? Promise.resolve(makeStatus()) : betaStatus,
      ),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await screen.findByRole("button", { name: "Branch: main" });

    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: /^beta/ }));

    await waitFor(() =>
      expect(client.listBranches).toHaveBeenCalledWith(REPO_B.path, expect.anything()),
    );
    expect(screen.queryByRole("button", { name: "Branch: main" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Branch: Loading branches" })).toBeDisabled();

    act(() => {
      resolveBetaBranches(
        makeBranchList({
          root: REPO_B.path,
          branches: [{ name: "release", headRefHash: "ccc", current: true }],
        }),
      );
      resolveBetaStatus(makeStatus({ root: REPO_B.path, branch: "release" }));
    });
    await screen.findByRole("button", { name: "Branch: release" });
  });

  it("renders a loading state while repos are being fetched", async () => {
    let resolve!: (v: { projects: readonly ProjectWithAvailability[] }) => void;
    const pending = new Promise<{ projects: readonly ProjectWithAvailability[] }>((res) => {
      resolve = res;
    });
    const client = makeClient({ listRepositories: vi.fn(() => pending) });
    render(<GitClientWindow client={client} />);

    expect(screen.getByText("Loading repositories…")).toBeInTheDocument();

    // Resolve to avoid async leak in test runner
    act(() => resolve({ projects: [] }));
  });

  // PR #3452 review: the re-pair effect (F65) can leave two repository listings in flight. Without a
  // sequence guard the OLDER answer lands last and overwrites the newer one, so the operator ends up
  // looking at the repository list of a session that has already been replaced.
  it("ignores a repository listing that a newer request already replaced", async () => {
    let resolveOlder!: (value: { projects: readonly ProjectWithAvailability[] }) => void;
    const older = new Promise<{ projects: readonly ProjectWithAvailability[] }>((res) => {
      resolveOlder = res;
    });
    const first = makeClient({ listRepositories: vi.fn(() => older) });
    const { rerender } = render(<GitClientWindow client={first} />);

    const second = makeClient({ listRepositories: vi.fn(async () => ({ projects: [REPO_B] })) });
    rerender(<GitClientWindow client={second} />);
    await screen.findByRole("button", { name: /^beta/ });
    expect(screen.queryByRole("button", { name: /^alpha/ })).not.toBeInTheDocument();

    await act(async () => {
      resolveOlder({ projects: [REPO_A] });
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: /^beta/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^alpha/ })).not.toBeInTheDocument();
  });

  // PR #3452 review: the guard covers BOTH callbacks, so the rejection half needs its own proof — a
  // promise settles once. Without it, removing the guard from the error path would let an older
  // FAILURE clear the newer repository list and post a stale error, with every test still green.
  it("ignores a stale rejection that a newer request already replaced", async () => {
    let rejectOlder!: (reason: Error) => void;
    const older = new Promise<{ projects: readonly ProjectWithAvailability[] }>((_res, rej) => {
      rejectOlder = rej;
    });
    const first = makeClient({ listRepositories: vi.fn(() => older) });
    const { rerender } = render(<GitClientWindow client={first} />);

    const second = makeClient({ listRepositories: vi.fn(async () => ({ projects: [REPO_B] })) });
    rerender(<GitClientWindow client={second} />);
    await screen.findByRole("button", { name: /^beta/ });

    await act(async () => {
      rejectOlder(new Error("stale listing failure"));
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: /^beta/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^alpha/ })).not.toBeInTheDocument();
    expect(screen.queryByText("stale listing failure")).not.toBeInTheDocument();
  });

  it("shows the error message when listRepositories rejects", async () => {
    const client = makeClient({
      listRepositories: vi.fn(async () => {
        throw new Error("Network failure");
      }),
    });
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Network failure");
  });

  it("does not dispatch Git reads for a configured project without workspace membership", async () => {
    const project = makeRepo("/repos/legacy", "legacy", { workspaceAvailable: false });
    const updateCfg = vi.fn();
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [project] })),
    });
    render(<GitClientWindow projectId={project.path} client={client} updateCfg={updateCfg} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This repository is not currently connected to a workspace.",
    );
    expectConfiguredFolderKept(updateCfg);
    expect(client.listBranches).not.toHaveBeenCalled();
    expect(client.getSummary).not.toHaveBeenCalled();
    expect(client.getRemotes).not.toHaveBeenCalled();
    expect(client.getStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", []],
    ["unavailable", [makeRepo("/repos/legacy", "legacy", { available: false })]],
  ])("reports a configured %s repository as unavailable", async (_case, projects) => {
    const updateCfg = vi.fn();
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects })),
    });
    render(<GitClientWindow projectId="/repos/legacy" client={client} updateCfg={updateCfg} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This local repository is unavailable.",
    );
    expectConfiguredFolderKept(updateCfg);
    expect(client.getStatus).not.toHaveBeenCalled();
    // A configured path that was not handed off never registers itself (#4103 F2).
    expect(client.registerRepository).not.toHaveBeenCalled();
  });

  // #4103 F2: the Files window's Git button hands off a folder that was never connected here. It is
  // connected the way "Open local repository" connects it, instead of "No repository connected".
  it("connects a handed-off folder that is not yet a connected repository", async () => {
    const handedOff = makeRepo("/repos/handed-off", "handed-off");
    let registered = false;
    const updateCfg = vi.fn();
    const client = makeClient({
      listRepositories: vi.fn(async () => ({
        projects: registered ? [REPO_A, handedOff] : [REPO_A],
      })),
      registerRepository: vi.fn(async () => {
        registered = true;
        return makeProjectResponse(handedOff);
      }),
      reconnectRepository: vi.fn(async () => makeProjectResponse(handedOff)),
    });
    render(
      <GitClientWindow
        projectId={handedOff.path}
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
      />,
    );

    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    expect(client.registerRepository).toHaveBeenCalledExactlyOnceWith(
      { path: handedOff.path },
      expect.any(String),
    );
    expect(client.reconnectRepository).toHaveBeenCalledWith(handedOff.path);
    expect(vi.mocked(client.getStatus).mock.calls[0]?.[0]).toBe(handedOff.path);
    expect(updateCfg).toHaveBeenCalledWith({ connectRepository: undefined });
    expect(updateCfg).not.toHaveBeenCalledWith({ projectPath: "" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a failed hand-off connection and ends the hand-off", async () => {
    const updateCfg = vi.fn();
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [REPO_A] })),
      registerRepository: vi.fn(async () => {
        throw new Error("not a git repository");
      }),
    });
    render(
      <GitClientWindow
        projectId="/repos/not-git"
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Repository reconnection failed: not a git repository",
    );
    expect(client.registerRepository).toHaveBeenCalledOnce();
    expect(updateCfg).toHaveBeenCalledWith({ connectRepository: undefined });
    expect(client.getStatus).not.toHaveBeenCalled();
  });

  it("does not register a handed-off folder the repository list already reports as unavailable", async () => {
    const updateCfg = vi.fn();
    const client = makeClient({
      listRepositories: vi.fn(async () => ({
        projects: [makeRepo("/repos/legacy", "legacy", { available: false })],
      })),
    });
    render(
      <GitClientWindow
        projectId="/repos/legacy"
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This local repository is unavailable.",
    );
    expect(client.registerRepository).not.toHaveBeenCalled();
    // The refusal ends the hand-off, so a restored window never retries it on its own. Strict
    // equality: the cleared flag must be written, not merely absent. The handed-off folder stays
    // configured, since the desktop keys the window by it and clearing it would drop the refusal.
    expect(updateCfg.mock.calls.at(-1)?.[0]).toStrictEqual({ connectRepository: undefined });
    expect(updateCfg).not.toHaveBeenCalledWith(expect.objectContaining({ projectPath: "" }));
  });

  it("ends the hand-off of a folder that is already a connected repository", async () => {
    const updateCfg = vi.fn();
    const client = makeClient();
    render(
      <GitClientWindow
        projectId={REPO_B.path}
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
      />,
    );

    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_B.path);
    expect(updateCfg).toHaveBeenCalledWith({ connectRepository: undefined });
    expect(client.registerRepository).not.toHaveBeenCalled();
  });

  // The Git window is a singleton: a second Files hand-off merges into the open window. The
  // hand-off names the folder to show and wins over the current selection.
  it("switches an open window to each further handed-off folder", async () => {
    const handedOff = makeRepo("/repos/handed-off", "handed-off");
    let registered = false;
    const client = makeClient({
      listRepositories: vi.fn(async () => ({
        projects: registered ? [REPO_A, REPO_B, handedOff] : [REPO_A, REPO_B],
      })),
      registerRepository: vi.fn(async () => {
        registered = true;
        return makeProjectResponse(handedOff);
      }),
      reconnectRepository: vi.fn(async (path: string) =>
        makeProjectResponse(path === handedOff.path ? handedOff : REPO_B),
      ),
    });
    const view = render(
      <GitClientWindow projectId={REPO_A.path} connectHandedOffRepository client={client} />,
    );
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_A.path),
    );

    view.rerender(
      <GitClientWindow projectId={REPO_B.path} connectHandedOffRepository client={client} />,
    );
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_B.path),
    );
    expect(client.registerRepository).not.toHaveBeenCalled();

    view.rerender(
      <GitClientWindow projectId={handedOff.path} connectHandedOffRepository client={client} />,
    );
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(handedOff.path),
    );
    expect(client.registerRepository).toHaveBeenCalledExactlyOnceWith(
      { path: handedOff.path },
      expect.any(String),
    );
  });

  it("keeps the selected repository on a configuration change that is not a hand-off", async () => {
    const client = makeClient();
    const view = render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_A.path),
    );

    view.rerender(<GitClientWindow projectId={REPO_B.path} client={client} />);
    await act(async () => await Promise.resolve());
    expect(vi.mocked(client.getStatus).mock.calls.map((call) => call[0])).not.toContain(
      REPO_B.path,
    );
  });

  // CodeRabbit on #4553: the window follows the hand-off, so a failed connection of the handed-off
  // folder is shown instead of hiding behind the repository the window showed before.
  it("shows a failed hand-off connection while another repository was shown", async () => {
    const updateCfg = vi.fn();
    const client = makeClient({
      registerRepository: vi.fn(async () => {
        throw new Error("not a git repository");
      }),
    });
    const view = render(
      <GitClientWindow projectId={REPO_A.path} client={client} updateCfg={updateCfg} />,
    );
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_A.path),
    );

    view.rerender(
      <GitClientWindow
        projectId="/repos/not-git"
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Repository reconnection failed: not a git repository",
    );
    expect(client.registerRepository).toHaveBeenCalledOnce();
    expect(updateCfg).not.toHaveBeenCalledWith(expect.objectContaining({ projectPath: "" }));
    expect(updateCfg).toHaveBeenCalledWith({ connectRepository: undefined });
  });

  // The same failure class without a hand-off: another repository picked from the toolbar that
  // cannot connect is reported while the window keeps showing the current one.
  it("shows a failed repository switch from the toolbar", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      reconnectRepository: vi.fn(async (path: string) => {
        if (path === REPO_B.path) throw new Error("folder moved");
        return makeProjectResponse(REPO_A);
      }),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_A.path),
    );

    await user.click(await screen.findByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: new RegExp(REPO_B.path) }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Repository reconnection failed: folder moved",
    );
    expect(vi.mocked(client.getStatus).mock.calls.map((call) => call[0])).not.toContain(
      REPO_B.path,
    );
  });

  // CodeRabbit on #4553: Retry under a failed switch retries that switch, not only the list.
  it.each([
    ["the toolbar while another repository is shown", REPO_A.path],
    ["the connect panel", undefined],
  ])("retries a failed repository switch from %s", async (_case, projectId) => {
    const user = userEvent.setup();
    let finishRetry!: (result: ReturnType<typeof makeProjectResponse>) => void;
    const pending = new Promise<ReturnType<typeof makeProjectResponse>>((resolve) => {
      finishRetry = resolve;
    });
    let attempts = 0;
    const client = makeClient({
      reconnectRepository: vi.fn(async (path: string) => {
        if (path !== REPO_B.path) return makeProjectResponse(REPO_A);
        attempts += 1;
        if (attempts === 1) throw new Error("folder moved");
        return pending;
      }),
    });
    render(<GitClientWindow projectId={projectId} client={client} />);
    if (projectId === undefined) {
      await user.click(await screen.findByRole("button", { name: /^beta/ }));
    } else {
      await waitFor(() =>
        expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_A.path),
      );
      await user.click(await screen.findByRole("combobox", { name: "Repository" }));
      await user.click(await screen.findByRole("option", { name: new RegExp(REPO_B.path) }));
    }
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Repository reconnection failed: folder moved",
    );

    const retry = screen.getByRole("button", { name: /^Retry/ });
    await user.click(retry);
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    await act(async () => {
      finishRetry(makeProjectResponse(REPO_B));
    });
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_B.path),
    );
    expect(attempts).toBe(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["repository removal", "session reinspection", "failed session reinspection"] as const)(
    "keeps a running repository Retry focused and busy after %s",
    async (refresh) => {
      const user = userEvent.setup();
      const gamma = makeRepo("/repos/gamma", "gamma");
      let projects = [REPO_A, REPO_B, gamma];
      let finishRetry!: (result: ReturnType<typeof makeProjectResponse>) => void;
      const pending = new Promise<ReturnType<typeof makeProjectResponse>>((resolve) => {
        finishRetry = resolve;
      });
      const reconnectRepository = vi
        .fn<GitClientSeam["reconnectRepository"]>()
        .mockRejectedValueOnce(new Error("folder moved"))
        .mockReturnValue(pending);
      const listRepositories = vi.fn(() => Promise.resolve({ projects }));
      const client = makeClient({ listRepositories, reconnectRepository });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);

      await waitFor(() =>
        expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_A.path),
      );
      await user.click(await screen.findByRole("combobox", { name: "Repository" }));
      await user.click(await screen.findByRole("option", { name: new RegExp(REPO_B.path) }));
      expect(await screen.findByRole("alert")).toHaveTextContent("folder moved");
      const retry = screen.getByRole("button", { name: /^Retry/ });
      await user.click(retry);

      try {
        const listReads = listRepositories.mock.calls.length;
        if (refresh === "failed session reinspection") {
          listRepositories.mockRejectedValueOnce(new Error("list down"));
        }
        await act(async () => {
          if (refresh === "repository removal") {
            projects = [REPO_A, REPO_B];
            notifyProjectRemoved(gamma.path);
          } else {
            requestCodingAppSessionReinspection();
          }
        });
        expect(listRepositories).toHaveBeenCalledTimes(listReads + 1);
        expect(screen.getByRole("alert")).toHaveTextContent("folder moved");
        expect(retry).toHaveFocus();
        expect(retry).toHaveAttribute("aria-disabled", "true");
        await user.keyboard("{Enter}");
        expect(reconnectRepository).toHaveBeenCalledTimes(2);
      } finally {
        await act(async () => {
          finishRetry(makeProjectResponse(REPO_B));
        });
      }
      await waitFor(() =>
        expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_B.path),
      );
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  // #4667: a list read after an unrelated removal keeps a failed switch and its Retry; a removal of
  // the repository the switch failed for takes that failure with it.
  it.each([
    ["keeps a failed switch when another repository is removed", "/repos/gamma", true],
    ["drops a failed switch when its repository is removed", REPO_B.path, false],
  ])("%s", async (_case, removedPath, kept) => {
    const user = userEvent.setup();
    const gamma = makeRepo("/repos/gamma", "gamma");
    let projects = [REPO_A, REPO_B, gamma];
    let attempts = 0;
    const client = makeClient({
      listRepositories: vi.fn(() => Promise.resolve({ projects })),
      reconnectRepository: vi.fn((path: string) => {
        if (path !== REPO_B.path) return Promise.resolve(makeProjectResponse(REPO_A));
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("folder moved"));
        return Promise.resolve(makeProjectResponse(REPO_B));
      }),
    });
    render(<GitClientWindow client={client} />);
    await user.click(await screen.findByRole("button", { name: /^beta/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Repository reconnection failed: folder moved",
    );
    const listReads = vi.mocked(client.listRepositories).mock.calls.length;

    projects = projects.filter((project) => project.path !== removedPath);
    act(() => {
      notifyProjectRemoved(removedPath);
    });
    await waitFor(() =>
      expect(vi.mocked(client.listRepositories).mock.calls).toHaveLength(listReads + 1),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^alpha/ })).toBeInTheDocument(),
    );

    const removed = kept ? /gamma/ : /beta/;
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: removed })).not.toBeInTheDocument(),
    );
    if (!kept) {
      expect(screen.queryByRole("alert")).toBeNull();
      return;
    }
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Repository reconnection failed: folder moved",
    );
    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_B.path),
    );
    expect(attempts).toBe(2);
  });

  // CodeRabbit on #4553: a list load that fails after a failed switch owns the shown error, so
  // Retry reloads the list instead of connecting the earlier repository.
  it("retries the repository list when it fails after a failed switch", async () => {
    const user = userEvent.setup();
    const gamma = makeRepo("/repos/gamma", "gamma");
    let rejectList: (error: unknown) => void = () => undefined;
    let listCalls = 0;
    const client = makeClient({
      listRepositories: vi.fn(async () => {
        listCalls += 1;
        if (listCalls !== 2) return { projects: [REPO_A, REPO_B, gamma] };
        return await new Promise<{ readonly projects: readonly ProjectWithAvailability[] }>(
          (_resolve, reject) => {
            rejectList = reject;
          },
        );
      }),
      reconnectRepository: vi.fn(async (path: string) => {
        if (path === REPO_B.path) throw new Error("folder moved");
        return makeProjectResponse(path === gamma.path ? gamma : REPO_A);
      }),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_A.path),
    );

    // Switching to gamma succeeds and starts a list load that is still in flight.
    await user.click(await screen.findByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: new RegExp(gamma.path) }));
    await waitFor(() => expect(listCalls).toBe(2));
    // Switching to beta fails while that list load is still in flight.
    await user.click(await screen.findByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: new RegExp(REPO_B.path) }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Repository reconnection failed: folder moved",
    );
    await act(async () => {
      rejectList(new Error("list down"));
      await Promise.resolve();
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("list down");

    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await waitFor(() => expect(listCalls).toBe(3));
    expect(vi.mocked(client.reconnectRepository).mock.calls.map((call) => call[0])).toEqual([
      gamma.path,
      REPO_B.path,
    ]);
  });

  // The retry target belongs to the error it caused: a later refusal owns the shown error, so its
  // Retry reloads the list instead of connecting the repository whose switch failed before.
  it("retries the repository list after a refusal that follows a failed switch", async () => {
    const user = userEvent.setup();
    const legacy = makeRepo("/repos/legacy", "legacy", { available: false });
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [REPO_A, REPO_B, legacy] })),
      reconnectRepository: vi.fn(async (path: string) => {
        if (path === REPO_B.path) throw new Error("folder moved");
        return makeProjectResponse(REPO_A);
      }),
    });
    const view = render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_A.path),
    );
    await user.click(await screen.findByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: new RegExp(REPO_B.path) }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Repository reconnection failed: folder moved",
    );

    view.rerender(
      <GitClientWindow projectId={legacy.path} connectHandedOffRepository client={client} />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This local repository is unavailable.",
    );
    const listCallsBeforeRetry = vi.mocked(client.listRepositories).mock.calls.length;
    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await waitFor(() =>
      expect(client.listRepositories).toHaveBeenCalledTimes(listCallsBeforeRetry + 1),
    );
    expect(vi.mocked(client.reconnectRepository).mock.calls.map((call) => call[0])).toEqual([
      REPO_B.path,
    ]);
  });

  // CodeRabbit on #4553: a repository switch that completes after a newer Files hand-off neither
  // selects nor persists its own repository, so the handed-off folder is the one shown.
  it("keeps a newer hand-off when an earlier repository switch completes", async () => {
    const user = userEvent.setup();
    const gamma = makeRepo("/repos/gamma", "gamma");
    let resolveSwitch: (value: { readonly project: ProjectWithAvailability }) => void = () =>
      undefined;
    const updateCfg = vi.fn();
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [REPO_A, REPO_B, gamma] })),
      reconnectRepository: vi.fn(async (path: string) => {
        if (path !== gamma.path) return makeProjectResponse(REPO_A);
        return await new Promise<{ readonly project: ProjectWithAvailability }>((resolve) => {
          resolveSwitch = resolve;
        });
      }),
    });
    const view = render(
      <GitClientWindow projectId={REPO_A.path} client={client} updateCfg={updateCfg} />,
    );
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_A.path),
    );
    await user.click(await screen.findByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: new RegExp(gamma.path) }));
    await waitFor(() => expect(client.reconnectRepository).toHaveBeenCalledWith(gamma.path));

    view.rerender(
      <GitClientWindow
        projectId={REPO_B.path}
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
      />,
    );
    await act(async () => {
      resolveSwitch(makeProjectResponse(gamma));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_B.path),
    );
    expect(updateCfg).not.toHaveBeenCalledWith({ projectPath: gamma.path });
    expect(vi.mocked(client.getStatus).mock.calls.map((call) => call[0])).not.toContain(gamma.path);
    expect(updateCfg).toHaveBeenCalledWith({ connectRepository: undefined });
  });

  // The desktop mounts the Git window with `key={projectId}`, so a hand-off to another folder
  // replaces the window. A registration or switch the replaced window started must not write the
  // window configuration when it completes (independent audit of #4553).
  it("ignores a registration that completes after a keyed remount for a newer hand-off", async () => {
    const handedOff = makeRepo("/repos/handed-off", "handed-off");
    let resolveRegistration: (value: { readonly project: ProjectWithAvailability }) => void = () =>
      undefined;
    const updateCfg = vi.fn();
    const client = makeClient({
      registerRepository: vi.fn(
        async () =>
          await new Promise<{ readonly project: ProjectWithAvailability }>((resolve) => {
            resolveRegistration = resolve;
          }),
      ),
    });
    const view = render(
      <GitClientWindow
        key={handedOff.path}
        projectId={handedOff.path}
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
      />,
    );
    await waitFor(() => expect(client.registerRepository).toHaveBeenCalledOnce());

    view.rerender(
      <GitClientWindow
        key={REPO_B.path}
        projectId={REPO_B.path}
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
      />,
    );
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_B.path),
    );
    // The new window writes its own branch connector once its status arrives. Count from after
    // that write, so only a write of the replaced window's registration can change the count.
    await waitFor(() =>
      expect(updateCfg).toHaveBeenLastCalledWith(
        expect.objectContaining({ gitChangeHeadRef: "main" }),
      ),
    );
    const cfgWritesBefore = updateCfg.mock.calls.length;
    await act(async () => {
      resolveRegistration(makeProjectResponse(handedOff));
      await Promise.resolve();
    });
    expect(updateCfg.mock.calls).toHaveLength(cfgWritesBefore);
    expect(client.reconnectRepository).not.toHaveBeenCalledWith(handedOff.path);
  });

  it("ignores a repository switch that completes after a keyed remount", async () => {
    const user = userEvent.setup();
    const gamma = makeRepo("/repos/gamma", "gamma");
    let resolveSwitch: (value: { readonly project: ProjectWithAvailability }) => void = () =>
      undefined;
    const updateCfg = vi.fn();
    const connected = vi.fn();
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [REPO_A, REPO_B, gamma] })),
      reconnectRepository: vi.fn(async (path: string) => {
        if (path !== gamma.path) return makeProjectResponse(REPO_A);
        return await new Promise<{ readonly project: ProjectWithAvailability }>((resolve) => {
          resolveSwitch = resolve;
        });
      }),
    });
    const view = render(
      <GitClientWindow
        key={REPO_A.path}
        projectId={REPO_A.path}
        client={client}
        updateCfg={updateCfg}
        onRepositoryConnected={connected}
      />,
    );
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_A.path),
    );
    await user.click(await screen.findByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: new RegExp(gamma.path) }));
    await waitFor(() => expect(client.reconnectRepository).toHaveBeenCalledWith(gamma.path));

    view.rerender(
      <GitClientWindow
        key={REPO_B.path}
        projectId={REPO_B.path}
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
        onRepositoryConnected={connected}
      />,
    );
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_B.path),
    );
    await act(async () => {
      resolveSwitch(makeProjectResponse(gamma));
      await Promise.resolve();
    });
    expect(updateCfg).not.toHaveBeenCalledWith({ projectPath: gamma.path });
    expect(connected).not.toHaveBeenCalledWith(gamma.path);
  });

  // While the repository list has failed, nothing can be decided, so Retry reloads the list even
  // when a later switch failed too (independent audit of #4553).
  it("retries the failed repository list before a failed switch", async () => {
    const user = userEvent.setup();
    let listCalls = 0;
    const client = makeClient({
      listRepositories: vi.fn(async () => {
        listCalls += 1;
        if (listCalls === 1) throw new Error("list down");
        return { projects: [REPO_A] };
      }),
      registerRepository: vi.fn(async () => makeProjectResponse(REPO_B)),
      reconnectRepository: vi.fn(async () => {
        throw new Error("folder moved");
      }),
    });
    nativeFileDialogMock.pickWithNativeDialog.mockResolvedValue({
      kind: "picked",
      paths: [REPO_B.path],
    });
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("list down");

    await user.click(screen.getByRole("button", { name: "Connect repository" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Open local repository" }));
    await user.click(within(dialog).getByRole("button", { name: "Choose local repository" }));
    await waitFor(() =>
      expect(within(dialog).getByLabelText("Local repository path")).toHaveValue(REPO_B.path),
    );
    const open = within(dialog).getByRole("button", { name: "Open repository" });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    await waitFor(() => expect(client.reconnectRepository).toHaveBeenCalledWith(REPO_B.path));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Repository reconnection failed: folder moved",
      ),
    );

    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await waitFor(() => expect(listCalls).toBe(2));
    expect(client.reconnectRepository).toHaveBeenCalledOnce();
  });

  // CodeRabbit on #4553: the desktop keys the Git window by its root. Clearing the handed-off folder
  // after a failed or refused hand-off replaced the window, which dropped the failure and showed the
  // global selected repository instead.
  it("keeps a failed hand-off visible in the desktop's keyed window", async () => {
    const client = makeClient({
      registerRepository: vi.fn(async () => {
        throw new Error("not a git repository");
      }),
    });
    render(
      <DesktopKeyedGitWindow
        client={client}
        selectedRoot={REPO_A.path}
        initialCfg={{ projectPath: "/repos/not-git", connectRepository: true }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Repository reconnection failed: not a git repository",
      ),
    );
    expect(client.registerRepository).toHaveBeenCalledOnce();
    expect(client.getStatus).not.toHaveBeenCalled();
  });

  it("keeps a refused hand-off visible in the desktop's keyed window", async () => {
    const legacy = makeRepo("/repos/legacy", "legacy", { available: false });
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [REPO_A, legacy] })),
    });
    render(
      <DesktopKeyedGitWindow
        client={client}
        selectedRoot={REPO_A.path}
        initialCfg={{ projectPath: legacy.path, connectRepository: true }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("This local repository is unavailable."),
    );
    expect(client.registerRepository).not.toHaveBeenCalled();
    expect(client.getStatus).not.toHaveBeenCalled();
  });

  // #4103: a restored window whose configured repository is refused used to clear its path, so the
  // desktop re-keyed it onto the globally selected repository and the notice vanished silently.
  it("keeps a refused restored repository visible in the desktop's keyed window", async () => {
    const legacy = makeRepo("/repos/legacy", "legacy", { available: false });
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [REPO_A, legacy] })),
    });
    render(
      <DesktopKeyedGitWindow
        client={client}
        selectedRoot={REPO_A.path}
        initialCfg={{ projectPath: legacy.path }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("This local repository is unavailable."),
    );
    expect(client.getStatus).not.toHaveBeenCalled();
    expect(client.registerRepository).not.toHaveBeenCalled();
  });

  it("leaves a refused restored repository for another one the person chooses", async () => {
    const user = userEvent.setup();
    const legacy = makeRepo("/repos/legacy", "legacy", { available: false });
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [REPO_A, REPO_B, legacy] })),
    });
    render(
      <DesktopKeyedGitWindow
        client={client}
        selectedRoot={REPO_A.path}
        initialCfg={{ projectPath: legacy.path }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("This local repository is unavailable."),
    );

    await user.click(screen.getByRole("button", { name: /^beta/ }));

    await waitFor(() => expect(client.getStatus).toHaveBeenCalledWith(REPO_B.path, SIGNAL_OPTIONS));
    expect(statusReadPaths(client)).not.toContain(REPO_A.path);
    expect(statusReadPaths(client)).not.toContain(legacy.path);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("retries a refused restored repository and shows it once it is available again", async () => {
    const user = userEvent.setup();
    let listed = 0;
    const client = makeClient({
      listRepositories: vi.fn(async () => {
        listed += 1;
        return {
          projects: [REPO_A, makeRepo("/repos/legacy", "legacy", { available: listed > 1 })],
        };
      }),
    });
    render(
      <DesktopKeyedGitWindow
        client={client}
        selectedRoot={REPO_A.path}
        initialCfg={{ projectPath: "/repos/legacy" }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("This local repository is unavailable."),
    );

    await user.click(screen.getByRole("button", { name: /^Retry/ }));

    await waitFor(() =>
      expect(client.getStatus).toHaveBeenCalledWith("/repos/legacy", SIGNAL_OPTIONS),
    );
    expect(statusReadPaths(client)).not.toContain(REPO_A.path);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    { reason: "unavailable", listed: { available: false } },
    { reason: "without a workspace", listed: { workspaceAvailable: false } },
  ])("keeps Retry focused when a repository $reason is refused again", async ({ listed }) => {
    const user = userEvent.setup();
    type Projects = Awaited<ReturnType<GitClientSeam["listRepositories"]>>;
    const refused = { projects: [REPO_A, makeRepo("/repos/legacy", "legacy", listed)] };
    let finishRetry!: (result: Projects) => void;
    const listRepositories = vi
      .fn<GitClientSeam["listRepositories"]>()
      .mockResolvedValueOnce(refused)
      .mockReturnValueOnce(
        new Promise<Projects>((resolve) => {
          finishRetry = resolve;
        }),
      );
    render(
      <DesktopKeyedGitWindow
        client={makeClient({ listRepositories })}
        selectedRoot={REPO_A.path}
        initialCfg={{ projectPath: "/repos/legacy" }}
      />,
    );
    const retry = await screen.findByRole("button", { name: /^Retry/ });
    await user.click(retry);
    expect(retry).toHaveAttribute("aria-disabled", "true");
    await act(async () => {
      finishRetry(refused);
    });

    expect(retry).toHaveFocus();
    expect(retry).not.toHaveAttribute("aria-disabled");
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("keeps Retry focused when the server spells the handed-off folder differently", async () => {
    const user = userEvent.setup();
    const canonical = makeRepo("/private/repos/handed-off", "handed-off");
    const reconnecting = new Promise<never>(() => undefined);
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [REPO_A] })),
      registerRepository: vi
        .fn<GitClientSeam["registerRepository"]>()
        .mockRejectedValueOnce(new Error("register failed"))
        .mockResolvedValueOnce(makeProjectResponse(canonical)),
      reconnectRepository: vi.fn(() => reconnecting),
    });
    render(
      <DesktopKeyedGitWindow
        client={client}
        selectedRoot={REPO_A.path}
        initialCfg={{ projectPath: "/repos/handed-off", connectRepository: true }}
      />,
    );
    const retry = await screen.findByRole("button", { name: /^Retry/ });
    await user.click(retry);

    await waitFor(() => expect(client.reconnectRepository).toHaveBeenCalledWith(canonical.path));
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
  });

  it("keeps the list Retry focused while the hand-off it was holding back connects", async () => {
    const user = userEvent.setup();
    const handedOff = makeRepo("/repos/handed-off", "handed-off");
    let finish!: (result: ReturnType<typeof makeProjectResponse>) => void;
    const registering = new Promise<ReturnType<typeof makeProjectResponse>>((resolve) => {
      finish = resolve;
    });
    let registered = false;
    const client = makeClient({
      listRepositories: vi
        .fn<GitClientSeam["listRepositories"]>()
        .mockRejectedValueOnce(new Error("list failed"))
        .mockImplementation(async () => ({
          projects: registered ? [REPO_A, handedOff] : [REPO_A],
        })),
      registerRepository: vi.fn(() => registering),
      reconnectRepository: vi.fn(async () => makeProjectResponse(handedOff)),
    });
    render(
      <DesktopKeyedGitWindow
        client={client}
        selectedRoot={REPO_A.path}
        initialCfg={{ projectPath: handedOff.path, connectRepository: true }}
      />,
    );
    const retry = await screen.findByRole("button", { name: /^Retry/ });
    await user.click(retry);
    await waitFor(() => expect(client.registerRepository).toHaveBeenCalledOnce());
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");

    await act(async () => {
      registered = true;
      finish(makeProjectResponse(handedOff));
    });

    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    expect(retry).not.toBeInTheDocument();
    expect(client.registerRepository).toHaveBeenCalledOnce();
  });

  it("retries a failed hand-off by running the hand-off again", async () => {
    const user = userEvent.setup();
    const handedOff = makeRepo("/repos/handed-off", "handed-off");
    let finishRetry!: (result: ReturnType<typeof makeProjectResponse>) => void;
    const pending = new Promise<ReturnType<typeof makeProjectResponse>>((resolve) => {
      finishRetry = resolve;
    });
    let registrations = 0;
    const client = makeClient({
      listRepositories: vi.fn(async () => ({
        projects: registrations > 1 ? [REPO_A, handedOff] : [REPO_A],
      })),
      registerRepository: vi.fn(async () => {
        registrations += 1;
        if (registrations === 1) throw new Error("folder is busy");
        return pending;
      }),
      reconnectRepository: vi.fn(async () => makeProjectResponse(handedOff)),
    });
    render(
      <DesktopKeyedGitWindow
        client={client}
        selectedRoot={REPO_A.path}
        initialCfg={{ projectPath: handedOff.path, connectRepository: true }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Repository reconnection failed: folder is busy",
      ),
    );

    const retry = screen.getByRole("button", { name: /^Retry/ });
    await user.click(retry);
    await waitFor(() => expect(client.registerRepository).toHaveBeenCalledTimes(2));
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    await act(async () => {
      finishRetry(makeProjectResponse(handedOff));
    });
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(handedOff.path),
    );
    expect(client.registerRepository).toHaveBeenCalledTimes(2);
    expect(vi.mocked(client.getStatus).mock.calls.map((call) => call[0])).not.toContain(
      REPO_A.path,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retries a refused hand-off on a freshly loaded repository list", async () => {
    const user = userEvent.setup();
    let listCalls = 0;
    const client = makeClient({
      listRepositories: vi.fn(async () => {
        listCalls += 1;
        return {
          projects: [REPO_A, makeRepo("/repos/legacy", "legacy", { available: listCalls > 1 })],
        };
      }),
    });
    render(
      <DesktopKeyedGitWindow
        client={client}
        selectedRoot={REPO_A.path}
        initialCfg={{ projectPath: "/repos/legacy", connectRepository: true }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("This local repository is unavailable."),
    );

    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe("/repos/legacy"),
    );
    expect(listCalls).toBe(2);
    expect(client.registerRepository).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // CodeRabbit on #4553: a repository refused earlier must not block a later hand-off.
  it("connects a handed-off repository after an earlier repository was refused", async () => {
    const legacy = makeRepo("/repos/legacy", "legacy", { available: false });
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [legacy, REPO_B] })),
    });
    const view = render(<GitClientWindow projectId={legacy.path} client={client} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This local repository is unavailable.",
    );

    view.rerender(
      <GitClientWindow projectId={REPO_B.path} connectHandedOffRepository client={client} />,
    );
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_B.path),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // CodeRabbit on #4553: a registration that settles after a newer hand-off neither ends that
  // hand-off nor selects or persists its own folder.
  it("keeps a newer hand-off when an earlier registration settles", async () => {
    const handedOff = makeRepo("/repos/handed-off", "handed-off");
    let resolveRegistration: (value: { readonly project: ProjectWithAvailability }) => void = () =>
      undefined;
    const updateCfg = vi.fn();
    const client = makeClient({
      registerRepository: vi.fn(
        async () =>
          await new Promise<{ readonly project: ProjectWithAvailability }>((resolve) => {
            resolveRegistration = resolve;
          }),
      ),
    });
    const view = render(
      <GitClientWindow
        projectId={handedOff.path}
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
      />,
    );
    await waitFor(() => expect(client.registerRepository).toHaveBeenCalledOnce());

    view.rerender(
      <GitClientWindow
        projectId={REPO_B.path}
        connectHandedOffRepository
        client={client}
        updateCfg={updateCfg}
      />,
    );
    await act(async () => {
      resolveRegistration(makeProjectResponse(handedOff));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.at(-1)?.[0]).toBe(REPO_B.path),
    );
    expect(client.reconnectRepository).not.toHaveBeenCalledWith(handedOff.path);
    expect(updateCfg).not.toHaveBeenCalledWith({ projectPath: handedOff.path });
    expect(vi.mocked(client.getStatus).mock.calls.map((call) => call[0])).not.toContain(
      handedOff.path,
    );
    // Only the newer hand-off ended, once its folder was shown.
    expect(updateCfg).toHaveBeenCalledWith({ connectRepository: undefined });
  });

  it("offers Connect repository and Clone from URL actions in the connect panel", async () => {
    render(<GitClientWindow client={makeClient()} />);
    expect(screen.getByRole("button", { name: "Connect repository" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clone from URL" })).toBeInTheDocument();
  });

  it("renders recent repositories as focusable buttons", async () => {
    render(<GitClientWindow client={makeClient()} />);
    const alpha = await screen.findByRole("button", { name: /^alpha/ });
    alpha.focus();
    expect(alpha).toHaveFocus();
    expect(screen.getByRole("button", { name: /^beta/ })).toBeInTheDocument();
  });
});

describe("GitClientWindow — repository selector combobox (toolbar)", () => {
  it("renders the Repository combobox trigger in the toolbar", async () => {
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    expect(await screen.findByRole("combobox", { name: "Repository" })).toBeInTheDocument();
  });

  // #3390: the probe rehearsal of 2026-09-08 timed out in a Git window connected to the controlled
  // clone -- there was no way to add the scenario's unregistered checkout from that state.
  it("opens the Add repository dialog in open-local mode from the Repository menu", async () => {
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    await user.click(await screen.findByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog", { name: "Add repository" });
    expect(within(dialog).getByLabelText("Local repository path")).toBeInTheDocument();
  });
});

describe("GitClientWindow — add-repository dialog", () => {
  it("consumes a Coding Workbench clone handoff and returns only the reconnected project", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const updateCfg = vi.fn();
    const connected = vi.fn();
    render(
      <GitClientWindow
        client={client}
        initialRepositoryDialog="clone"
        onRepositoryConnected={connected}
        updateCfg={updateCfg}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Add repository" });
    expect(updateCfg).toHaveBeenCalledWith({ repositoryDialog: "" });
    expect(connected).not.toHaveBeenCalled();
    await user.type(
      within(dialog).getByLabelText("Repository URL"),
      "https://github.com/org/repo.git",
    );
    await user.type(within(dialog).getByLabelText("Clone to folder"), "/tmp/repo");
    await user.click(within(dialog).getAllByRole("button", { name: "Clone repository" }).at(-1)!);
    await waitFor(() => expect(connected).toHaveBeenCalledWith(REPO_A.path));
    expect(client.reconnectRepository).toHaveBeenCalledWith(REPO_A.path);
  });

  // Owner audit b3-21 — this exact string must stay in sync with the
  // `BODY_FREE_CLIENT_NOTE_PATTERNS` entry log-redaction.ts added for it, or the server collapses
  // it to the generic shape marker (`[redacted:shape]`) and the dialog mode is lost.
  it("reports a body-free client diagnostic naming the handed-off dialog mode", async () => {
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => diagnostics.push(message));
    render(<GitClientWindow client={makeClient()} initialRepositoryDialog="clone" />);
    await screen.findByRole("dialog", { name: "Add repository" });
    expect(diagnostics).toContain("[keiko] git repository dialog handoff: clone");
  });

  it("cancelling a handed-off clone never returns a project or calls the clone route", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const connected = vi.fn();
    render(
      <GitClientWindow
        client={client}
        initialRepositoryDialog="clone"
        onRepositoryConnected={connected}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Add repository" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(client.cloneRepository).not.toHaveBeenCalled();
    expect(connected).not.toHaveBeenCalled();
  });

  // #3646: unlike cancelling BEFORE submitting (above), this covers a request already in flight
  // when the dialog closes — Cancel stays enabled while `busy` is true, and the eventual
  // successful response must not silently reconnect and select the repository after the user has
  // already dismissed the dialog.
  it("ignores a clone result that resolves after Cancel closed the dialog mid-request", async () => {
    const user = userEvent.setup();
    let resolveClone!: (value: ReturnType<typeof makeProjectResponse>) => void;
    const clonePromise = new Promise<ReturnType<typeof makeProjectResponse>>((resolve) => {
      resolveClone = resolve;
    });
    const client = makeClient({ cloneRepository: vi.fn(() => clonePromise) });
    const connected = vi.fn();
    render(<GitClientWindow client={client} onRepositoryConnected={connected} />);
    await user.click(await screen.findByRole("button", { name: "Clone from URL" }));
    const dialog = screen.getByRole("dialog", { name: "Add repository" });
    await user.type(
      within(dialog).getByLabelText("Repository URL"),
      "https://github.com/org/repo.git",
    );
    await user.type(within(dialog).getByLabelText("Clone to folder"), "/tmp/repo");
    const cloneBtns = within(dialog).getAllByRole("button", { name: "Clone repository" });
    await user.click(cloneBtns[cloneBtns.length - 1]!);
    await waitFor(() => expect(client.cloneRepository).toHaveBeenCalled());

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await act(async () => {
      resolveClone(makeProjectResponse(REPO_B));
      await clonePromise;
    });

    expect(connected).not.toHaveBeenCalled();
    expect(client.reconnectRepository).not.toHaveBeenCalled();
  });

  it("opens the dialog when the connect-repository button is clicked", async () => {
    const user = userEvent.setup();
    render(<GitClientWindow client={makeClient()} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clone from URL" }));

    const dialog = screen.getByRole("dialog", { name: "Add repository" });
    expect(dialog).toBeInTheDocument();
    expect(dialog.parentElement?.parentElement).toBe(document.body);
  });

  it("Clone mode calls cloneRepository with {repositoryUrl, destinationPath}", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clone from URL" }));
    const dialog = screen.getByRole("dialog");

    // Clone mode is default
    await user.type(
      within(dialog).getByLabelText("Repository URL"),
      "https://github.com/org/repo.git",
    );
    await user.type(within(dialog).getByLabelText("Clone to folder"), "/tmp/repo");
    // Two buttons are named "Clone repository": the mode-toggle and the submit.
    // Target the submit button (last in the dialog).
    const cloneBtns = within(dialog).getAllByRole("button", { name: "Clone repository" });
    await user.click(cloneBtns[cloneBtns.length - 1]!);

    await waitFor(() =>
      expect(client.cloneRepository).toHaveBeenCalledWith(
        {
          repositoryUrl: "https://github.com/org/repo.git",
          destinationPath: "/tmp/repo",
        },
        expect.any(String),
        {
          onProgress: expect.any(Function),
          onRedirect: expect.any(Function),
          signal: expect.any(AbortSignal),
        },
      ),
    );
    await waitFor(() => expect(client.reconnectRepository).toHaveBeenCalledWith(REPO_A.path));
    expect(client.registerRepository).not.toHaveBeenCalled();
  });

  it("keeps a standing refusal when the chooser is cancelled and focuses a picked path", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      registerRepository: vi.fn(async () => {
        throw new ApiError("PATH_NOT_FOUND", "The path does not exist.", 400);
      }),
    });
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Connect repository" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Open local repository" }));
    const field = within(dialog).getByLabelText("Local repository path");
    await user.type(field, "/home/me/missing");
    const open = within(dialog).getByRole("button", { name: "Open repository" });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "This folder does not exist.",
    );
    const choose = within(dialog).getByRole("button", { name: "Choose local repository" });
    nativeFileDialogMock.pickWithNativeDialog.mockResolvedValueOnce({ kind: "cancelled" });
    await user.click(choose);
    await waitFor(() => expect(choose).not.toHaveAttribute("aria-disabled"));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("This folder does not exist.");
    nativeFileDialogMock.pickWithNativeDialog.mockResolvedValueOnce({
      kind: "picked",
      paths: ["/home/me/existing-repo"],
    });
    await user.click(choose);
    await waitFor(() => expect(field).toHaveValue("/home/me/existing-repo"));
    expect(field).toHaveFocus();
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it("clears a refusal when the person switches to the other way of adding", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      registerRepository: vi.fn(async () => {
        throw new ApiError("PATH_NOT_FOUND", "The path does not exist.", 400);
      }),
    });
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Connect repository" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Open local repository" }));
    await user.type(within(dialog).getByLabelText("Local repository path"), "/home/me/missing");
    const open = within(dialog).getByRole("button", { name: "Open repository" });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "This folder does not exist.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Clone repository" }));
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it("says why the folder button does nothing where Keiko has no folder chooser", async () => {
    const user = userEvent.setup();
    nativeFileDialogCapability.supported = false;
    try {
      render(<GitClientWindow client={makeClient()} />);
      await user.click(await screen.findByRole("button", { name: "Connect repository" }));
      const dialog = screen.getByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: "Open local repository" }));
      const choose = within(dialog).getByRole("button", { name: "Choose local repository" });
      expect(choose).toHaveAttribute("aria-disabled", "true");
      await user.click(choose);
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(
        "Folder selection is not available in this Keiko session.",
      );
      expect(nativeFileDialogMock.pickWithNativeDialog).not.toHaveBeenCalled();
    } finally {
      nativeFileDialogCapability.supported = true;
    }
  });

  it("Open local mode picks a folder and calls registerRepository with {path}", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    nativeFileDialogMock.pickWithNativeDialog.mockResolvedValue({
      kind: "picked",
      paths: ["/home/me/existing-repo"],
    });
    render(<GitClientWindow client={client} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Connect repository" }));
    const dialog = screen.getByRole("dialog");

    await user.click(within(dialog).getByRole("button", { name: "Open local repository" }));
    await user.click(within(dialog).getByRole("button", { name: "Choose local repository" }));
    await waitFor(() =>
      expect(nativeFileDialogMock.pickWithNativeDialog).toHaveBeenCalledWith({
        mode: "open-directory",
        title: "Choose local repository",
      }),
    );
    await waitFor(() =>
      expect(within(dialog).getByLabelText("Local repository path")).toHaveValue(
        "/home/me/existing-repo",
      ),
    );
    const open = within(dialog).getByRole("button", { name: "Open repository" });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);

    await waitFor(() =>
      expect(client.registerRepository).toHaveBeenCalledWith(
        { path: "/home/me/existing-repo" },
        expect.any(String),
      ),
    );
    await waitFor(() => expect(client.reconnectRepository).toHaveBeenCalledWith(REPO_A.path));
  });

  it.each([
    [{ kind: "busy" } as const, "Another folder chooser is already open."],
    [{ kind: "unsupported" } as const, "Folder selection is not available in this Keiko session."],
    [
      { kind: "error", message: "Picker failed" } as const,
      "The folder chooser could not be opened. Enter the folder path instead.",
    ],
  ])("surfaces native picker outcome %#", async (outcome, expectedMessage) => {
    const user = userEvent.setup();
    nativeFileDialogMock.pickWithNativeDialog.mockResolvedValue(outcome);
    render(<GitClientWindow client={makeClient()} />);
    await user.click(await screen.findByRole("button", { name: "Connect repository" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Open local repository" }));

    await user.click(within(dialog).getByRole("button", { name: "Choose local repository" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(expectedMessage);
  });

  it("does not select a newly added repository without explicit workspace membership", async () => {
    const user = userEvent.setup();
    const updateCfg = vi.fn();
    const project = makeRepo("/home/me/stale-repo", "stale", { workspaceAvailable: false });
    const client = makeClient({
      registerRepository: vi.fn(async () => makeProjectResponse(project)),
      reconnectRepository: vi.fn(async () => makeProjectResponse(project)),
    });
    nativeFileDialogMock.pickWithNativeDialog.mockResolvedValue({
      kind: "picked",
      paths: [project.path],
    });
    render(<GitClientWindow client={client} updateCfg={updateCfg} />);
    await user.click(await screen.findByRole("button", { name: "Connect repository" }));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Open local repository" }));
    await user.click(within(dialog).getByRole("button", { name: "Choose local repository" }));
    const open = within(dialog).getByRole("button", { name: "Open repository" });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This repository is not currently connected to a workspace.",
    );
    expect(updateCfg).not.toHaveBeenCalledWith({ projectPath: project.path });
    expect(client.getStatus).not.toHaveBeenCalled();
  });

  it("closes the dialog on Escape", async () => {
    const user = userEvent.setup();
    render(<GitClientWindow client={makeClient()} />);
    expect(await screen.findByRole("button", { name: /^alpha/ })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Clone from URL" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("GitClientWindow — toolbar actions", () => {
  it("Open in Editor calls onOpenEditor with the selected repository path", async () => {
    const onOpenEditor = vi.fn();
    const client = makeClient();
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        client={client}
        onOpenEditor={onOpenEditor}
        onOpenFiles={vi.fn()}
      />,
    );
    await waitFor(() => expect(client.listBranches).toHaveBeenCalled());

    const openEditor = screen.getByRole("button", { name: /Open in Editor/ });
    // #2694 gives governed Coding Workbench a dedicated glyph; repository-editor navigation keeps
    // the generic source-code glyph so the two surfaces do not become visually conflated.
    expect(openEditor.querySelector('path[d*="M13.5 5.5"]')).toBeInTheDocument();
    expect(openEditor.querySelector('path[d*="M16.4 6.5"]')).not.toBeInTheDocument();
    fireEvent.click(openEditor);
    expect(onOpenEditor).toHaveBeenCalledWith(REPO_A.path);
  });

  it("Open Files calls onOpenFiles with the selected repository path", async () => {
    const onOpenFiles = vi.fn();
    const client = makeClient();
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        client={client}
        onOpenEditor={vi.fn()}
        onOpenFiles={onOpenFiles}
      />,
    );
    await waitFor(() => expect(client.listBranches).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: /Open Files/ }));
    expect(onOpenFiles).toHaveBeenCalledWith(REPO_A.path);
  });

  it("Open in Editor and Open Files are absent when callbacks are not provided", () => {
    render(<GitClientWindow client={makeClient()} />);
    expect(screen.queryByRole("button", { name: /Open in Editor/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open Files/ })).not.toBeInTheDocument();
  });

  // Issue #3400 — the Git window's own "Connect to Chat" affordance: before RepositoryToolbar and
  // GitClientWindow were wired to ConnectToChatDialog, no button existed anywhere in this window to
  // start connecting a comparison to a Chat, making the entire server-side git-change feature
  // unreachable from the product.
  it("Connect to Chat opens the connect-to-chat dialog for the active repository", async () => {
    const client = makeClient();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.listBranches).toHaveBeenCalled());

    expect(screen.queryByRole("dialog", { name: /Connect Git change to chat/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Connect to Chat/i }));
    expect(
      await screen.findByRole("dialog", { name: /Connect Git change to chat/i }),
    ).toBeInTheDocument();
    // The dialog is scoped to THIS window's own facts: the active repository (for its chat
    // picker) and the active branch (as the fixed comparison head) — never browser-authored.
    await waitFor(() => expect(gitChangeChatMocks.fetchChats).toHaveBeenCalledWith(REPO_A.path));
    expect(screen.getByLabelText("Head branch")).toHaveValue("main");
  });

  it("Connect to Chat is absent when no repository is selected", () => {
    render(<GitClientWindow client={makeClient()} />);
    expect(screen.queryByRole("button", { name: /Connect to Chat/i })).not.toBeInTheDocument();
  });

  it("Sync status renders with a text label", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatus({ clean: true })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());

    const pill = await screen.findByRole("status", { name: /^Sync/ });
    expect(pill).toBeInTheDocument();
  });

  it("Create Pull Request opens an embedded PR panel with selected repository context", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () =>
        makeSummary({
          branch: "feat/issue-1577",
        }),
      ),
      getRemotes: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: REPO_A.path,
        state: "available" as const,
        available: true,
        remotes: [
          {
            name: "origin",
            fetchUrl: "git@github.com:oscharko-dev/Keiko.git",
            github: { webUrl: "https://github.com", ownerAndRepo: "oscharko-dev/Keiko" },
          },
        ],
        truncated: false,
      })),
      getStatus: vi.fn(async () => makeStatus({ branch: "feat/issue-1577" })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    await waitFor(() =>
      expect(client.getRemotes).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction(/Create pull request/));

    // The PR flow opens an embedded panel in the right pane — never a standalone window.
    const panel = await screen.findByRole("region", { name: "Pull Request" });
    expect(panel).toBeInTheDocument();
    // What the window knows is a fact; only the target branch is the person's to choose.
    const facts = within(panel).getByTestId("gpr-facts");
    expect(facts).toHaveTextContent("Fromfeat/issue-1577");
    expect(facts).toHaveTextContent("Repositoryoscharko-dev/Keiko");
    expect(within(panel).queryByLabelText("From")).not.toBeInTheDocument();
    expect(within(panel).getByLabelText("Into")).toHaveValue("main");
    expect(client.getHistory).not.toHaveBeenCalled();

    await user.click(within(panel).getByRole("button", { name: "Preview" }));
    await waitFor(() =>
      expect(client.prPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: REPO_A.path,
          ownerAndRepo: "oscharko-dev/Keiko",
          headBranchName: "feat/issue-1577",
          baseBranchName: "main",
        }),
      ),
    );
  });

  it.each([
    {
      case: "origin over a mirror listed before it",
      remotes: [
        {
          name: "mirror",
          fetchUrl: "https://github.com/mirror/copy.git",
          github: { webUrl: "https://github.com", ownerAndRepo: "mirror/copy" },
        },
        {
          name: "origin",
          fetchUrl: "https://forge.example/team/project.git",
          github: { webUrl: "https://forge.example", ownerAndRepo: "team/project" },
        },
      ],
      expected: "team/project",
    },
    {
      case: "nothing when origin is not recognised, whatever a mirror says",
      remotes: [
        { name: "origin", fetchUrl: "https://forge.example/team/project.git" },
        {
          name: "mirror",
          fetchUrl: "https://github.com/mirror/copy.git",
          github: { webUrl: "https://github.com", ownerAndRepo: "mirror/copy" },
        },
      ],
      expected: "",
    },
  ])("prefills the pull request repository with $case", async ({ remotes, expected }) => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ branch: "feat/issue-1577" })),
      getRemotes: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: REPO_A.path,
        state: "available" as const,
        available: true,
        remotes,
        truncated: false,
      })),
      getStatus: vi.fn(async () => makeStatus({ branch: "feat/issue-1577" })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(client.getRemotes).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );
    await user.click(await readyAction(/Create pull request/));
    const panel = await screen.findByRole("region", { name: "Pull Request" });
    // A repository the window doesn't know is asked for.
    if (expected === "")
      expect(within(panel).getByLabelText("Repository (owner/repo)")).toHaveValue("");
    else expect(within(panel).getByTestId("gpr-facts")).toHaveTextContent(`Repository${expected}`);
  });

  // Repair for a review residual on #3399/#3400: before git-client-seam.ts carried prApprove and
  // the four prDescription* clients, GitClientSeam only had `mergeApprove` for the sibling merge
  // card, so the embedded PR pane's GovernedPullRequestCard always saw those fields as `undefined`
  // and (a) the Description panel never rendered (`requiredPrDescriptionClient` returns undefined
  // unless all three prDescription* methods are present) and (b) `runExecute` fell back to the
  // legacy unapproved pr-execute call, which the real BFF route rejects as approval-required
  // forever. Failing-before: with the pre-fix seam (no prApprove/prDescription* fields at all),
  // `screen.findByTestId("gpr-description")` never resolves and `client.prExecute` is called
  // without an `approval` field — both assertions below fail against that code.
  it("shows the Description panel and mints a PR approval through the seam before create (#3399/#3400)", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ branch: "feat/issue-1577" })),
      getRemotes: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: REPO_A.path,
        state: "available" as const,
        available: true,
        remotes: [
          {
            name: "origin",
            fetchUrl: "git@github.com:oscharko-dev/Keiko.git",
            github: { webUrl: "https://github.com", ownerAndRepo: "oscharko-dev/Keiko" },
          },
        ],
        truncated: false,
      })),
      getStatus: vi.fn(async () => makeStatus({ branch: "feat/issue-1577" })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    await waitFor(() =>
      expect(client.getRemotes).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction(/Create pull request/));
    const panel = await screen.findByRole("region", { name: "Pull Request" });

    // (a) the Description panel is now reachable through the generic Git window's own client.
    expect(await within(panel).findByTestId("gpr-description")).toBeInTheDocument();

    // (b) create still mints and attaches a server-issued approval before execute.
    const titleInput = within(panel).getByLabelText("Pull Request title");
    fireEvent.change(titleInput, { target: { value: "feat: seam wiring" } });
    const submit = within(panel).getByRole("button", { name: "Create pull request" });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await confirmPullRequest(user);

    await waitFor(() => expect(client.prApprove).toHaveBeenCalledTimes(1));
    expect(client.prExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        approval: { schemaVersion: "1", approvalId: "gda_gcw_pr", approvalToken: "token-gcw-pr" },
      }),
    );
  });

  // #3389 (epic #3384 correction 1): the approval-less draft->ready transition through this generic
  // embedded panel is closed — "Mark ready" ("to-ready") is no longer a Draft state option, so this
  // pin is relocated to "Convert to draft" (still a plain pr-update) to keep proving the embedded
  // panel forwards repository context and the draft-transition flag correctly.
  it("updates a Pull Request from the embedded panel with selected repository context", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () =>
        makeSummary({
          branch: "feat/issue-1577",
        }),
      ),
      getRemotes: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: REPO_A.path,
        state: "available" as const,
        available: true,
        remotes: [
          {
            name: "origin",
            fetchUrl: "git@github.com:oscharko-dev/Keiko.git",
            github: { webUrl: "https://github.com", ownerAndRepo: "oscharko-dev/Keiko" },
          },
        ],
        truncated: false,
      })),
      getStatus: vi.fn(async () => makeStatus({ branch: "feat/issue-1577" })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    await waitFor(() =>
      expect(client.getRemotes).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction(/Create pull request/));
    const panel = await screen.findByRole("region", { name: "Pull Request" });
    await user.click(within(panel).getByLabelText("Update"));
    await user.type(within(panel).getByLabelText("Pull Request number"), "1640");
    await user.type(within(panel).getByLabelText("Pull Request title"), "fix: harden pr path");
    await user.selectOptions(within(panel).getByLabelText("Draft state"), "to-draft");
    await user.click(within(panel).getByRole("button", { name: "Update pull request" }));

    await waitFor(() =>
      expect(client.prExecute).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: REPO_A.path,
          kind: "pr-update",
          ownerAndRepo: "oscharko-dev/Keiko",
          headBranchName: "feat/issue-1577",
          baseBranchName: "main",
          prExternalId: "1640",
          convertToDraft: true,
          convertFromDraft: false,
        }),
      ),
    );
  });

  // #3389 (epic #3384 correction 1): failing-before-fix — before this change, selecting "to-ready"
  // reached the generic pr-update execute call with convertFromDraft: true. The option no longer
  // exists in the DOM at all.
  it("does not offer Mark ready in the embedded panel's Draft state select", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ branch: "feat/issue-1577" })),
      getRemotes: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: REPO_A.path,
        state: "available" as const,
        available: true,
        remotes: [
          {
            name: "origin",
            fetchUrl: "git@github.com:oscharko-dev/Keiko.git",
            github: { webUrl: "https://github.com", ownerAndRepo: "oscharko-dev/Keiko" },
          },
        ],
        truncated: false,
      })),
      getStatus: vi.fn(async () => makeStatus({ branch: "feat/issue-1577" })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    await user.click(await readyAction(/Create pull request/));
    const panel = await screen.findByRole("region", { name: "Pull Request" });
    await user.click(within(panel).getByLabelText("Update"));
    const select = within(panel).getByLabelText("Draft state");
    const optionValues = [...select.querySelectorAll("option")].map((option) => option.value);
    expect(optionValues).toEqual(["none", "to-draft"]);
  });

  it("surfaces embedded Pull Request provider-auth failures without sensitive text", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () =>
        makeSummary({
          branch: "feat/issue-1577",
        }),
      ),
      getRemotes: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: REPO_A.path,
        state: "available" as const,
        available: true,
        remotes: [
          {
            name: "origin",
            fetchUrl: "https://github.com/oscharko-dev/Keiko.git",
            github: { webUrl: "https://github.com", ownerAndRepo: "oscharko-dev/Keiko" },
          },
        ],
        truncated: false,
      })),
      getStatus: vi.fn(async () => makeStatus({ branch: "feat/issue-1577" })),
      prExecute: vi.fn<GitClientSeam["prExecute"]>(async () => ({
        schemaVersion: "1",
        status: "failed",
        actionKind: "pr-create",
        executionErrorCode: "provider-rejected",
        prRejectionReason: "provider-auth",
        recoveryDisposition: "user-fixable",
        recoveryActionHint: "Reconnect provider access.",
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    await waitFor(() =>
      expect(client.getRemotes).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction(/Create pull request/));
    const panel = await screen.findByRole("region", { name: "Pull Request" });
    const titleInput = within(panel).getByLabelText("Pull Request title");
    fireEvent.change(titleInput, { target: { value: "fix: auth path" } });
    await waitFor(() => expect(titleInput).toHaveValue("fix: auth path"));
    const submit = within(panel).getByRole("button", { name: "Create pull request" });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await confirmPullRequest(user);

    const notice = await findResultText(
      "git-send-notice",
      "The pull request was not created",
      panel,
    );
    expect(within(notice).getByText("rejected: provider-auth").closest("details")).not.toBeNull();
    expect(notice).not.toHaveTextContent(/token|secret|authorization/i);
  });

  it.each([
    ["offers the fetch", {}, true],
    [
      "fetches origin even when the branch tracks a fork",
      {
        remotes: [{ name: "origin" }, { name: "fork" }],
        upstream: { ref: "fork/other", remote: "fork", branch: "other" },
      },
      true,
    ],
    ["offers no fetch it can't run", { remotes: [] }, false],
  ] as const)("%s where the branch on the server differs", async (_case, summary, offered) => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () =>
        makeSummary({
          branch: "feat/issue-1577",
          ...summary,
        }),
      ),
      getRemotes: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: REPO_A.path,
        state: "available" as const,
        available: true,
        remotes: [
          {
            name: "origin",
            fetchUrl: "https://github.com/oscharko-dev/Keiko.git",
            github: { webUrl: "https://github.com", ownerAndRepo: "oscharko-dev/Keiko" },
          },
        ],
        truncated: false,
      })),
      getStatus: vi.fn(async () => makeStatus({ branch: "feat/issue-1577" })),
      prExecute: vi.fn<GitClientSeam["prExecute"]>(async () => ({
        schemaVersion: "1",
        status: "failed",
        actionKind: "pr-create",
        executionErrorCode: "precondition-failed",
        prRejectionReason: "unknown",
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    await waitFor(() =>
      expect(client.getRemotes).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction(/Create pull request/));
    const panel = await screen.findByRole("region", { name: "Pull Request" });
    const titleInput = within(panel).getByLabelText("Pull Request title");
    fireEvent.change(titleInput, { target: { value: "fix: auth path" } });
    await waitFor(() => expect(titleInput).toHaveValue("fix: auth path"));
    const submit = within(panel).getByRole("button", { name: "Create pull request" });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await confirmPullRequest(user);

    const notice = await findResultText(
      "git-send-notice",
      "on the server doesn't match your branch here",
      panel,
    );
    const fetchStep = within(notice).queryByRole("button", { name: "Fetch" });
    expect(fetchStep !== null).toBe(offered);
    if (fetchStep === null) return;
    await user.click(fetchStep);
    await waitFor(() =>
      expect(client.syncExecute).toHaveBeenCalledWith(
        expect.objectContaining({ operation: "fetch", remote: "origin" }),
      ),
    );
  });

  it("Merge opens an embedded merge panel with selected repository context", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () =>
        makeSummary({
          branch: "feat/issue-1577",
        }),
      ),
      getRemotes: vi.fn(async () => ({
        schemaVersion: "1" as const,
        root: REPO_A.path,
        state: "available" as const,
        available: true,
        remotes: [
          {
            name: "origin",
            fetchUrl: "https://github.com/oscharko-dev/Keiko.git",
            github: { webUrl: "https://github.com", ownerAndRepo: "oscharko-dev/Keiko" },
          },
        ],
        truncated: false,
      })),
      getStatus: vi.fn(async () => makeStatus({ branch: "feat/issue-1577" })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    await waitFor(() =>
      expect(client.getRemotes).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction(/Merge/));

    // The merge flow opens an embedded panel in the right pane — never a standalone window.
    const panel = await screen.findByRole("region", { name: "Merge" });
    expect(panel).toBeInTheDocument();
    expect(within(panel).getByLabelText("Head branch")).toHaveValue("feat/issue-1577");
    expect(within(panel).getByLabelText("Base branch")).toHaveValue("main");
    expect(within(panel).getByDisplayValue("oscharko-dev/Keiko")).toBeInTheDocument();

    fireEvent.change(within(panel).getByLabelText("Pull Request number"), {
      target: { value: "1577" },
    });
    expect(within(panel).getByLabelText("Pull Request number")).toHaveValue("1577");
    await user.click(within(panel).getByRole("button", { name: "Preview" }));
    await waitFor(() =>
      expect(client.mergePreview).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: REPO_A.path,
          ownerAndRepo: "oscharko-dev/Keiko",
          headBranchName: "feat/issue-1577",
          baseBranchName: "main",
          prExternalId: "1577",
        }),
      ),
    );
  });

  it("returns from embedded PR and Merge panels to the diff pane", async () => {
    const user = userEvent.setup();
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();
    await user.click(screen.getByText("README.md"));
    expect(await screen.findByRole("region", { name: "Diff" })).toBeInTheDocument();

    await user.click(await readyAction(/Create pull request/));
    expect(await screen.findByRole("region", { name: "Pull Request" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back to changes" }));
    const diff = screen.getByRole("region", { name: "Diff" });
    expect(diff).toBeInTheDocument();
    await waitFor(() => expect(diff).toHaveFocus());
    expect(screen.getByText("Changes view opened.")).toBeInTheDocument();
  });

  it("returns from the PR panel to the commit workspace when no diff is selected", async () => {
    const user = userEvent.setup();
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByRole("region", { name: "Commit draft" })).toBeInTheDocument();

    const create = screen.getByRole("button", { name: /Create pull request/ });
    await waitFor(() => expect(create).toBeEnabled());
    await user.click(create);
    expect(await screen.findByRole("region", { name: "Pull Request" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back to changes" }));

    const commitWorkspace = await screen.findByRole("region", { name: "Commit draft" });
    await waitFor(() => expect(commitWorkspace).toHaveFocus());
  });
});

describe("GitClientWindow — branch, history, and sync workflows (Issue #1576)", () => {
  it("requires explicit confirmation for a branch switch and cancellation is a no-op", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await readyAction("Branch: main"));
    await user.click(screen.getByRole("menuitemradio", { name: /feat\/x/ }));

    const dialog = screen.getByRole("alertdialog", { name: "Confirm branch switch" });
    expect(client.branchSwitch).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(client.branchSwitch).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("alertdialog", { name: "Confirm branch switch" }),
    ).not.toBeInTheDocument();
  });

  it("reconciles editor buffers exactly once after a successful branch switch", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const reconcileEditorBuffers = vi.fn(async () => undefined);
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        client={client}
        reconcileEditorBuffers={reconcileEditorBuffers}
      />,
    );
    await user.click(await readyAction("Branch: main"));
    await user.click(screen.getByRole("menuitemradio", { name: /feat\/x/ }));
    await user.click(screen.getByRole("button", { name: "Switch branch" }));

    await waitFor(() => expect(reconcileEditorBuffers).toHaveBeenCalledTimes(1));
    expect(reconcileEditorBuffers).toHaveBeenCalledWith(REPO_A.path);
  });

  it("keeps a Git refusal separate and does not reconcile editor buffers", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      branchSwitch: vi.fn<GitClientSeam["branchSwitch"]>(async () => ({
        schemaVersion: "1",
        status: "blocked",
        actionKind: "branch-switch",
        preflightFindingCodes: ["dirty-worktree"],
      })),
    });
    const reconcileEditorBuffers = vi.fn(async () => undefined);
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        client={client}
        reconcileEditorBuffers={reconcileEditorBuffers}
      />,
    );
    await user.click(await readyAction("Branch: main"));
    await user.click(screen.getByRole("menuitemradio", { name: /feat\/x/ }));
    await user.click(screen.getByRole("button", { name: "Switch branch" }));

    const outcome = await findResultText("git-branch-outcome", "dirty-worktree");
    expect(outcome).toHaveTextContent("Blocked");
    expect(reconcileEditorBuffers).not.toHaveBeenCalled();
  });

  it("surfaces recovery-required when Git succeeded but editor reconciliation failed", async () => {
    const user = userEvent.setup();
    const reconcileEditorBuffers = vi.fn(async () => Promise.reject(new Error("raw path")));
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        client={makeClient()}
        reconcileEditorBuffers={reconcileEditorBuffers}
      />,
    );
    await user.click(await readyAction("Branch: main"));
    await user.click(screen.getByRole("menuitemradio", { name: /feat\/x/ }));
    await user.click(screen.getByRole("button", { name: "Switch branch" }));

    const outcome = await findResultText(
      "git-branch-outcome",
      "editor-buffer-reconciliation-failed",
    );
    expect(outcome).toHaveTextContent("Recovery required");
    expect(outcome).not.toHaveTextContent("raw path");
  });

  it("filters real branches and switches only to a selected branch option", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(client.listBranches).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction("Branch: main"));
    const search = screen.getByRole("searchbox", { name: "Search branches" });
    await user.type(search, "feat");

    expect(screen.getByRole("menuitemradio", { name: /feat\/x/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitemradio", { name: /main/ })).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("bbb");

    await user.click(screen.getByRole("menuitemradio", { name: /feat\/x/ }));
    await user.click(screen.getByRole("button", { name: "Switch branch" }));

    await waitFor(() =>
      expect(client.branchSwitch).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        branchName: "feat/x",
      }),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Branch: main" })).toHaveFocus());
  });

  it("keeps the current branch option focusable for keyboard users", async () => {
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);

    await user.click(await readyAction("Branch: main"));
    const search = screen.getByRole("searchbox", { name: "Search branches" });
    await user.keyboard("{ArrowDown}");

    expect(search).not.toHaveFocus();
    expect(screen.getByRole("menuitemradio", { name: /main/ })).toHaveFocus();
  });

  it("creates a branch at a detached HEAD's commit so the work on it stays", async () => {
    const user = userEvent.setup();
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const detached = { detached: true, branch: undefined, headCommit: commit } as const;
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatus({ ...makeStatusWithChanges(), ...detached })),
      getSummary: vi.fn(async () => makeSummary(detached)),
      listBranches: vi.fn(async () =>
        makeBranchList({
          branches: [
            { name: "main", headRefHash: "aaa", current: false },
            { name: "feat/x", headRefHash: "bbb", current: false },
          ],
        }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    await user.click(await readyAction("New branch"));
    const dialog = screen.getByRole("dialog", { name: "New branch" });
    expect(within(dialog).getByRole("combobox", { name: "Base branch" })).toHaveTextContent(
      "Current commit 0123456",
    );
    expect(dialog).toHaveTextContent("The branch starts at this commit");
    await user.type(within(dialog).getByLabelText("Branch name"), "keep-work");
    await user.click(within(dialog).getByRole("button", { name: "Create branch" }));

    await waitFor(() =>
      expect(client.branchCreate).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        branchName: "keep-work",
        baseBranchName: "HEAD",
        startPointRefHash: commit,
        startPointKind: "revision",
        thenSwitch: true,
      }),
    );
    expect(client.branchSwitch).toHaveBeenCalledWith({
      projectId: REPO_A.path,
      branchName: "keep-work",
    });
  });

  it("restores focus to the branch trigger when the popup is dismissed", async () => {
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);

    const trigger = await screen.findByRole("button", { name: "Branch: main" });
    await user.click(trigger);
    await user.keyboard("{Escape}");

    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("creates a new branch from a real base branch while keeping hashes out of the UI", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(client.listBranches).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction("New branch"));
    const dialog = screen.getByRole("dialog", { name: "New branch" });
    expect(dialog).not.toHaveTextContent("aaa");
    expect(dialog).not.toHaveTextContent("bbb");

    await user.type(within(dialog).getByLabelText("Branch name"), "feature/new");
    await user.click(within(dialog).getByRole("button", { name: "Create branch" }));

    await waitFor(() =>
      expect(client.branchCreate).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        branchName: "feature/new",
        baseBranchName: "main",
        startPointRefHash: "aaa",
        thenSwitch: true,
      }),
    );
    expect(client.branchSwitch).toHaveBeenCalledWith({
      projectId: REPO_A.path,
      branchName: "feature/new",
    });
    expect(document.body).not.toHaveTextContent("aaa");
    expect(document.body).not.toHaveTextContent("bbb");
    await waitFor(() => expect(screen.getByRole("button", { name: "New branch" })).toHaveFocus());
  });

  it("restores new-branch focus after an asynchronous branch-list refresh", async () => {
    const user = userEvent.setup();
    const listBranches = vi.fn<GitClientSeam["listBranches"]>(async () => makeBranchList());
    const client = makeClient({ listBranches });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    const trigger = await screen.findByRole("button", { name: "New branch" });
    await waitFor(() => expect(trigger).toBeEnabled());
    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "New branch" });
    await user.type(within(dialog).getByLabelText("Branch name"), "feature/deferred-refresh");
    const pending: Array<(branches: GitBranchListResponse) => void> = [];
    listBranches.mockImplementation(
      () => new Promise<GitBranchListResponse>((resolve) => pending.push(resolve)),
    );

    await user.click(within(dialog).getByRole("button", { name: "Create branch" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(trigger).toBeDisabled();
    expect(pending.length).toBeGreaterThan(0);
    // The first restoration attempt must actually encounter the disabled trigger.
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await act(async () => {
      for (const complete of pending) complete(makeBranchList());
    });

    await waitFor(() => expect(trigger).toBeEnabled());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("explains a refused branch name and keeps Escape available", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      branchCreate: vi.fn<GitClientSeam["branchCreate"]>(async () => ({
        schemaVersion: "1",
        status: "recovery-required",
        actionKind: "branch-create",
        executionErrorCode: "precondition-failed",
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await readyAction("New branch"));
    const dialog = screen.getByRole("dialog", { name: "New branch" });
    await user.type(within(dialog).getByLabelText("Branch name"), "bad ..name");
    await user.click(within(dialog).getByRole("button", { name: "Create branch" }));
    expect(await within(dialog).findByText(/valid branch name/u)).toBeInTheDocument();
    expect(client.branchSwitch).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(dialog).not.toBeInTheDocument();
  });

  it("keeps the new-branch dialog open and shows the reason when the create-then-switch is blocked", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      branchCreate: vi.fn<GitClientSeam["branchCreate"]>(async () => ({
        schemaVersion: "1",
        status: "blocked",
        actionKind: "branch-create",
        preflightFindingCodes: ["branch-already-exists"],
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(client.listBranches).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction("New branch"));
    const dialog = screen.getByRole("dialog", { name: "New branch" });
    await user.type(within(dialog).getByLabelText("Branch name"), "feat/x");
    await user.click(within(dialog).getByRole("button", { name: "Create branch" }));

    await waitFor(() => expect(client.branchCreate).toHaveBeenCalled());
    // A rejected create must never proceed to switch, and the dialog must stay open with the
    // rejection reason visible instead of silently sitting there with no explanation.
    expect(client.branchSwitch).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "New branch" })).toBeInTheDocument();
    const outcome = await findResultText("git-branch-outcome", "branch-already-exists", dialog);
    expect(outcome).toHaveTextContent("Blocked");
    expect(outcome).toHaveTextContent("already exists");
    expect(within(dialog).getByLabelText("Branch name")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(dialog).not.toBeInTheDocument();
  });

  // #3645: branch creation can succeed while the automatic switch fails (e.g. a dirty worktree
  // conflicting with the target branch's version of a file). The dialog must not strand the user
  // in the branch-creation state, since retrying "Create branch" with the same name can only ever
  // fail again with an already-exists error.
  it("closes the New Branch dialog and names the created branch when only the follow-on switch is blocked", async () => {
    const user = userEvent.setup();
    const listBranches = vi.fn<GitClientSeam["listBranches"]>(async () => makeBranchList());
    const client = makeClient({
      listBranches,
      branchSwitch: vi.fn<GitClientSeam["branchSwitch"]>(async () => ({
        schemaVersion: "1",
        status: "blocked",
        actionKind: "branch-switch",
        preflightFindingCodes: ["dirty-worktree"],
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(listBranches).toHaveBeenCalledWith(REPO_A.path, expect.anything()));
    const branchReadsBeforeCreate = listBranches.mock.calls.length;

    await user.click(await readyAction("New branch"));
    const dialog = screen.getByRole("dialog", { name: "New branch" });
    await user.type(within(dialog).getByLabelText("Branch name"), "feature/new");
    await user.click(within(dialog).getByRole("button", { name: "Create branch" }));

    await waitFor(() =>
      expect(client.branchCreate).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        branchName: "feature/new",
        baseBranchName: "main",
        startPointRefHash: "aaa",
        thenSwitch: true,
      }),
    );
    expect(client.branchSwitch).toHaveBeenCalledWith({
      projectId: REPO_A.path,
      branchName: "feature/new",
    });

    // Branch creation succeeded, so the dialog closes instead of leaving a "Create branch" action
    // that would only fail a second time with an already-exists error.
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "New branch" })).not.toBeInTheDocument(),
    );

    // The residual switch failure surfaces through the ordinary banner, naming the branch that now
    // durably exists rather than only reporting the switch's own rejection.
    await findResultText("git-branch-created-notice", "feature/new");
    const outcome = screen.getByTestId("git-branch-outcome");
    expect(outcome).toHaveTextContent("Blocked");
    expect(outcome).toHaveTextContent("dirty-worktree");

    // A "blocked" switch does not, by itself, invalidate repository state (useMutationFlow only
    // does that for succeeded/failed/recovery-required) — the branch list must still refresh so
    // the newly created branch is reachable from the selector as the recovery path.
    await waitFor(() =>
      expect(listBranches.mock.calls.length).toBeGreaterThan(branchReadsBeforeCreate),
    );
  });

  // Sibling-handoff gap: sync-outcome classification was fixed for fetch/pull/push, but a
  // rejected branch switch was never wired to any visible outcome — the busy spinner just turns
  // off and the branch silently stays put with no reason shown (#2841 follow-up).
  it("surfaces a blocked branch-switch outcome instead of silently swallowing it", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      branchSwitch: vi.fn<GitClientSeam["branchSwitch"]>(async () => ({
        schemaVersion: "1",
        status: "blocked",
        actionKind: "branch-switch",
        preflightFindingCodes: ["switch-target-missing"],
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(client.listBranches).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction("Branch: main"));
    await user.click(screen.getByRole("menuitemradio", { name: /feat\/x/ }));
    await user.click(screen.getByRole("button", { name: "Switch branch" }));

    await waitFor(() =>
      expect(client.branchSwitch).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        branchName: "feat/x",
      }),
    );

    const outcome = await findResultText("git-branch-outcome", "switch-target-missing");
    expect(outcome).toHaveTextContent("Blocked");
  });

  it("surfaces a failed branch-switch outcome with its execution error code", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      branchSwitch: vi.fn<GitClientSeam["branchSwitch"]>(async () => ({
        schemaVersion: "1",
        status: "failed",
        actionKind: "branch-switch",
        executionErrorCode: "conflict",
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(client.listBranches).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    await user.click(await readyAction("Branch: main"));
    await user.click(screen.getByRole("menuitemradio", { name: /feat\/x/ }));
    await user.click(screen.getByRole("button", { name: "Switch branch" }));

    await waitFor(() => expect(client.branchSwitch).toHaveBeenCalled());

    const outcome = await findResultText("git-branch-outcome", "conflict");
    expect(outcome).toHaveTextContent("Failed");
  });

  it("does not surface a stale branch-switch outcome after switching repositories", async () => {
    let resolveSwitch!: (v: {
      readonly schemaVersion: "1";
      readonly status: "blocked";
      readonly actionKind: string;
      readonly preflightFindingCodes: readonly string[];
    }) => void;
    const switchPending = new Promise<{
      readonly schemaVersion: "1";
      readonly status: "blocked";
      readonly actionKind: string;
      readonly preflightFindingCodes: readonly string[];
    }>((res) => {
      resolveSwitch = res;
    });
    const client = makeClient({
      branchSwitch: vi.fn<GitClientSeam["branchSwitch"]>(() => switchPending),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() =>
      expect(client.listBranches).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );

    fireEvent.click(await readyAction("Branch: main"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /feat\/x/ }));
    fireEvent.click(screen.getByRole("button", { name: "Switch branch" }));
    await waitFor(() => expect(client.branchSwitch).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("combobox", { name: "Repository" }));
    fireEvent.click(await screen.findByRole("option", { name: /^beta/ }));
    await waitFor(() => expect(client.getStatus).toHaveBeenCalledWith(REPO_B.path, SIGNAL_OPTIONS));

    await act(async () => {
      resolveSwitch({
        schemaVersion: "1",
        status: "blocked",
        actionKind: "branch-switch",
        preflightFindingCodes: ["switch-target-missing"],
      });
    });

    expect(screen.queryByTestId("git-branch-outcome")).not.toBeInTheDocument();
  });

  // #3651: a rejected branch-list read must not be silently treated as "no branches" — both the
  // branch selector and New branch went from a temporary read failure to permanently disabled,
  // with no explanation and no way back short of an unrelated invalidation or reopening the window.
  it("explains a branch-list failure and recovers via Retry instead of disabling branch actions silently", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    const listBranches = vi.fn<GitClientSeam["listBranches"]>(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("branch list unavailable");
      return makeBranchList();
    });
    const client = makeClient({ listBranches });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("branch list unavailable");
    expect(screen.queryByRole("button", { name: /^Branch:/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New branch" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^Retry/ }));

    expect(await screen.findByRole("button", { name: "Branch: main" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New branch" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // #3653: a transient summary-read failure disabled Sync and showed its error as the description
  // of a permanently disabled control, with no way to retry once the connection recovered.
  it("retries a failed summary read and restores the Sync control", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    const getSummary = vi.fn<GitClientSeam["getSummary"]>(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("Summary fetch failed");
      return makeSummary();
    });
    const client = makeClient({ getSummary });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    // The Sync button exists (in its loading state) before the rejected read has propagated into
    // state, so wait for the error text itself rather than asserting immediately on the button.
    expect(await screen.findByText("Summary fetch failed")).toBeInTheDocument();
    const syncButton = screen.getByRole("button", { name: /Run sync/ });
    expect(syncButton).toBeDisabled();

    await user.click(screen.getByRole("button", { name: /^Retry/ }));

    await waitFor(() => expect(syncButton).toBeEnabled());
    expect(screen.queryByText("Summary fetch failed")).not.toBeInTheDocument();
  });

  it("gives simultaneous Git read failures distinct Retry names", async () => {
    const unavailable = { available: false, state: "unavailable", reason: "git-error" } as const;
    const client = makeClient({
      getStatus: vi.fn<GitClientSeam["getStatus"]>().mockResolvedValue(makeStatus(unavailable)),
      listBranches: vi
        .fn<GitClientSeam["listBranches"]>()
        .mockResolvedValue(makeBranchList(unavailable)),
      getSummary: vi.fn<GitClientSeam["getSummary"]>().mockResolvedValue(makeSummary(unavailable)),
      getRemotes: vi
        .fn<GitClientSeam["getRemotes"]>()
        .mockRejectedValue(new Error("Remotes unavailable")),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    const names = [
      "Retry: Check Git status",
      "Retry: List branches",
      "Retry: Read branch overview",
      "Retry: Load Git remotes",
    ];
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /^Retry/u })).toHaveLength(names.length);
      for (const name of names) {
        expect(screen.getByRole("button", { name })).toBeVisible();
      }
    });
  });

  // PR #3625 review: a read can fail and still resolve — `for-each-ref` or `git status` failing
  // answers HTTP 200 with `available: false` — and that must get the same Retry as a rejection.
  it("treats a resolved unavailable branch read as a failure with Retry", async () => {
    const settlements = captureRetrySettlements();
    const user = userEvent.setup();
    let attempt = 0;
    const listBranches = vi.fn<GitClientSeam["listBranches"]>(async () => {
      attempt += 1;
      return attempt === 1
        ? makeBranchList({
            available: false,
            state: "unavailable",
            reason: "git-error",
            branches: [],
          })
        : makeBranchList();
    });
    const client = makeClient({ listBranches });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load branches.");
    await user.click(screen.getByRole("button", { name: /^Retry/ }));

    expect(await screen.findByRole("button", { name: "Branch: main" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // PR #3625 review: the settlement now carries the retry's own client-minted correlation id
    // (joinable to its attempt line — proven directly in the "joins a retry attempt..." test below).
    expect(settlements()).toEqual([
      {
        kind: "other",
        correlationId: expect.any(String),
        gitClientOperation: { operation: "branches-read", outcome: "retry-recovered" },
      },
    ]);
  });

  it("treats a resolved unavailable summary as a failed read and restores Sync via Retry", async () => {
    const settlements = captureRetrySettlements();
    const user = userEvent.setup();
    let attempt = 0;
    const getSummary = vi.fn<GitClientSeam["getSummary"]>(async () => {
      attempt += 1;
      return attempt === 1
        ? makeSummary({
            available: false,
            state: "error",
            reason: "git-error",
            upstream: undefined,
          })
        : makeSummary();
    });
    const client = makeClient({ getSummary });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    const failure = await screen.findByText("Could not read the sync state.");
    expect(failure).toHaveAttribute("role", "alert");
    const syncButton = screen.getByRole("button", { name: /Run sync/ });
    expect(syncButton).toBeDisabled();

    await user.click(screen.getByRole("button", { name: /^Retry/ }));

    await waitFor(() => expect(syncButton).toBeEnabled());
    expect(screen.queryByText("Could not read the sync state.")).not.toBeInTheDocument();
    expect(settlements()).toEqual([
      {
        kind: "other",
        correlationId: expect.any(String),
        gitClientOperation: { operation: "summary-read", outcome: "retry-recovered" },
      },
    ]);
  });

  it.each(["status", "branches", "summary"])(
    "explains a %s timeout and retries the failed read (FU-1218-66.1)",
    async (operation) => {
      const user = userEvent.setup();
      const timeout = { available: false, state: "unavailable", reason: "timeout" } as const;
      const client = makeClient();
      if (operation === "status") {
        vi.mocked(client.getStatus).mockResolvedValueOnce(makeStatus(timeout));
      } else if (operation === "branches") {
        vi.mocked(client.listBranches).mockResolvedValueOnce(makeBranchList(timeout));
      } else {
        vi.mocked(client.getSummary).mockResolvedValueOnce(makeSummary(timeout));
      }
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);

      const message = "Git took too long, so Keiko stopped.";
      expect((await screen.findByText(message)).closest('output, [role="status"]')).not.toBeNull();
      if (operation === "status")
        expect(screen.getByRole("tab", { name: "Changes" })).toHaveTextContent(/^Changes$/u);
      await user.click(screen.getByRole("button", { name: /^Retry/ }));
      await waitFor(() => expect(screen.queryByText(message)).not.toBeInTheDocument());
      expect(screen.queryByRole("button", { name: /^Retry/ })).not.toBeInTheDocument();
    },
  );

  it("offers Retry after a failed history read and shows the history afterwards", async () => {
    const settlements = captureRetrySettlements();
    const user = userEvent.setup();
    const client = makeClient();
    vi.mocked(client.getHistory).mockRejectedValueOnce(new Error("history failed"));
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("tab", { name: "History" }));
    const retry = await screen.findByRole("button", { name: "Retry: Read history" });

    await user.click(retry);

    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(client.getHistory).toHaveBeenCalledTimes(2);
    // FU-1222-02.2: the person's Retry leaves how it ended in the Activity Log.
    expect(settlements()).toEqual([
      expect.objectContaining({
        correlationId: expect.any(String),
        gitClientOperation: { operation: "history-read", outcome: "retry-recovered" },
      }),
    ]);
  });

  const failedHistory = (reason: "timeout" | "git-error"): GitHistoryResponse =>
    makeHistory({ available: false, state: "unavailable", reason, entries: [] });

  async function openHistory(client: GitClientSeam): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("tab", { name: "History" }));
    return user;
  }

  it.each(["timeout", "git-error"] as const)(
    "keeps a %s history failure and the focus on Retry while it is read again",
    async (reason) => {
      const getHistory = vi
        .fn<GitClientSeam["getHistory"]>()
        .mockResolvedValueOnce(failedHistory(reason))
        .mockImplementationOnce(() => new Promise(() => undefined));
      const user = await openHistory(makeClient({ getHistory }));
      const retry = await screen.findByRole("button", { name: "Retry: Read history" });

      await user.click(retry);

      expect(getHistory).toHaveBeenCalledTimes(2);
      expect(retry).toHaveFocus();
      expect(retry).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByText("Loading history…")).toBeNull();
    },
  );

  it("replaces an earlier history error with what the next read answered", async () => {
    const getHistory = vi
      .fn<GitClientSeam["getHistory"]>()
      .mockRejectedValueOnce(new Error("history failed"))
      .mockResolvedValueOnce(failedHistory("timeout"));
    const user = await openHistory(makeClient({ getHistory }));

    await user.click(await screen.findByRole("button", { name: "Retry: Read history" }));

    expect(await screen.findByText("Git took too long, so Keiko stopped.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a failed further page and its button while that page is asked again", async () => {
    const settlements = captureRetrySettlements();
    let answer: (page: GitHistoryResponse) => void = () => undefined;
    const getHistory = vi
      .fn<GitClientSeam["getHistory"]>()
      .mockResolvedValueOnce(makeHistory({ truncated: true }))
      .mockResolvedValueOnce(failedHistory("git-error"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
    const user = await openHistory(makeClient({ getHistory }));
    await user.click(await screen.findByRole("button", { name: "Load more commits" }));
    const retry = await screen.findByRole("button", { name: "Retry loading commits" });

    await user.click(retry);

    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    await act(async () => {
      answer(failedHistory("git-error"));
    });
    // The attempt, the request and its outcome carry one id.
    const sent = getHistory.mock.calls[2]?.[1]?.correlationId;
    expect(sent).toEqual(expect.any(String));
    expect(settlements()).toEqual([
      expect.objectContaining({
        correlationId: sent,
        gitClientOperation: {
          operation: "history-read",
          outcome: "retry-failed",
          reason: "git-error",
        },
      }),
    ]);
  });

  it("says as a hint above the list that the asked commit is not in it", async () => {
    const client = makeClient({ getHistory: vi.fn(async () => makeHistory()) });
    render(
      <GitClientWindow projectId={REPO_A.path} initialCommit={"f".repeat(40)} client={client} />,
    );

    expect(await screen.findByRole("list", { name: "Commit history" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Retry/ })).toBeNull();
  });

  it("keeps the failure, not the failed answer, while a failed status is read again", async () => {
    const user = userEvent.setup();
    let answer: (status: GitRepositoryStatusResponse) => void = () => undefined;
    const getStatus = vi
      .fn<GitClientSeam["getStatus"]>()
      .mockResolvedValueOnce(
        makeStatus({
          available: false,
          state: "error",
          reason: "git-error",
          message: "Git failed",
        }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);
    expect(await screen.findByText("Could not load the repository status.")).toBeInTheDocument();

    const retry = screen.getByRole("button", { name: "Retry: Check Git status" });
    await user.click(retry);

    // The failure stays, its Retry busy and still focused (FU-1222-02.3, FU-1222-06.2).
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(retry).toHaveFocus();
    await user.click(retry);
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Git failed")).not.toBeInTheDocument();
    await act(async () => {
      answer(makeStatus());
      await Promise.resolve();
    });
    expect(await screen.findByText("No changes")).toBeInTheDocument();
  });

  // PR #3625 review: `git status` (or `for-each-ref`) failing or timing out answers HTTP 200 with
  // `available: false` and `reason: "git-error"` — that used to render only the static "not a Git
  // repository" text, with no Retry at all, indistinguishable from a genuinely non-repository
  // folder.
  it("treats a resolved unavailable status read as a failed read with Retry", async () => {
    const settlements = captureRetrySettlements();
    let attempt = 0;
    const getStatus = vi.fn<GitClientSeam["getStatus"]>(async () => {
      attempt += 1;
      return attempt === 1
        ? makeStatus({ available: false, state: "error", reason: "git-error" })
        : makeStatus({ clean: true });
    });
    const client = makeClient({ getStatus });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByText("Could not load the repository status.")).toBeInTheDocument();
    const changesTab = screen.getByRole("tab", { name: "Changes" });
    expect(changesTab).toHaveTextContent(/^Changes$/u);
    expect(screen.queryByText("This folder is not a Git repository.")).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Retry/ }));

    expect(await screen.findByText("No changes")).toBeInTheDocument();
    expect(changesTab).toHaveTextContent(/^Changes0$/u);
    expect(screen.queryByText("Could not load the repository status.")).not.toBeInTheDocument();
    expect(settlements()).toEqual([
      {
        kind: "other",
        correlationId: expect.any(String),
        gitClientOperation: { operation: "status-read", outcome: "retry-recovered" },
      },
    ]);
  });

  // A structural non-repository state is still explained by the changes pane alone, with no Retry
  // (unchanged) — and, since status now has its own Retry, it must not hide branches'/summary's own.
  it("keeps the branches Retry visible while status failed for a non-structural reason", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () =>
        makeStatus({ available: false, state: "error", reason: "git-error" }),
      ),
      listBranches: vi.fn(async () => {
        throw new Error("branch list unavailable");
      }),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByText("Could not load the repository status.")).toBeInTheDocument();
    // Both errors carry role="alert"; findByRole (which expects exactly one match) would throw
    // here, so target the branches error by its own text instead.
    expect(await screen.findByText("branch list unavailable")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Retry/ }).length).toBeGreaterThanOrEqual(2);
  });

  // The closed reason a resolved-unavailable response gave travels only with a retry-FAILED
  // settlement (never a recovery). The reason code is never rendered: a timeout has its own
  // message, every other git failure here shows the generic one.
  it.each(["git-error", "timeout"] as const)(
    "preserves the closed diagnostic reason when a status retry returns %s",
    async (reason) => {
      const settlements = captureRetrySettlements();
      const getStatus = vi.fn<GitClientSeam["getStatus"]>(async () =>
        makeStatus({ available: false, state: "error", reason }),
      );
      const client = makeClient({ getStatus });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);

      const user = userEvent.setup();
      const message =
        reason === "timeout"
          ? "Git took too long, so Keiko stopped."
          : "Could not load the repository status.";
      expect(await screen.findByText(message)).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /^Retry/ }));
      await waitFor(() => expect(settlements()).toHaveLength(1));

      expect(settlements()).toEqual([
        {
          kind: "other",
          correlationId: expect.any(String),
          errorKind: "unavailable",
          gitClientOperation: {
            operation: "status-read",
            outcome: "retry-failed",
            reason,
          },
        },
      ]);
      // The retry's request carried the settlement's own id, so the server's lines for that read join
      // it. The automatic read before it has a different id and no retry attempt.
      const [settlement] = settlements() as ClientDiagnosticMeta[];
      expect(getStatus).toHaveBeenLastCalledWith(REPO_A.path, {
        hideKeikoFiles: true,
        correlationId: settlement?.correlationId,
        signal: expect.any(AbortSignal),
      });
      expect(getStatus.mock.calls[0]?.[0]).toBe(REPO_A.path);
      const automaticId = getStatus.mock.calls[0]?.[1]?.correlationId;
      expect(automaticId).toEqual(expect.any(String));
      expect(automaticId).not.toBe(settlement?.correlationId);
    },
  );

  it("offers no read Retry for a folder that is not a Git repository", async () => {
    const unavailable = {
      available: false,
      state: "unavailable",
      reason: "not-a-repository",
    } as const;
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatus(unavailable)),
      listBranches: vi.fn(async () => makeBranchList({ ...unavailable, branches: [] })),
      getSummary: vi.fn(async () => makeSummary({ ...unavailable, upstream: undefined })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await waitFor(() =>
      expect(client.getSummary).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );
    await waitFor(() =>
      expect(client.listBranches).toHaveBeenCalledWith(REPO_A.path, expect.anything()),
    );
    expect(await screen.findByText("This folder is not a Git repository.")).toBeInTheDocument();
    expect(screen.queryByText("Could not load branches.")).not.toBeInTheDocument();
    expect(screen.queryByText("Could not read the sync state.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Retry/ })).not.toBeInTheDocument();
  });

  it("initializes a folder that is not a Git repository only after the person confirms", async () => {
    const user = userEvent.setup();
    let initialized = false;
    const unavailable = {
      available: false,
      state: "unavailable",
      reason: "not-a-repository",
      message: "Git status is unavailable for this folder.",
    } as const;
    const initializeRepository = vi.fn<GitClientSeam["initializeRepository"]>(async () => {
      initialized = true;
      return { schemaVersion: "1", status: "succeeded", initialized: true };
    });
    const client = makeClient({
      initializeRepository,
      getStatus: vi.fn(async () => makeStatus(initialized ? {} : unavailable)),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByText("This folder is not a Git repository.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Initialize Git repository" }));
    const question = screen.getByRole("alertdialog", {
      name: "Initialize this folder as a Git repository?",
    });
    expect(question).toHaveAccessibleDescription(expect.stringContaining(REPO_A.path));
    await user.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(initializeRepository).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Initialize Git repository" }));
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Initialize Git repository",
      }),
    );

    expect(initializeRepository).toHaveBeenCalledExactlyOnceWith({
      projectId: REPO_A.path,
      initialBranch: "main",
    });
    await waitFor(() =>
      expect(screen.queryByText("This folder is not a Git repository.")).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    // The button is gone with the empty state: focus goes to the tab, not to the page body.
    expect(screen.getByRole("tab", { name: "Changes" })).toHaveFocus();
  });

  it("keeps the question open and says why when initializing the repository fails", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      initializeRepository: vi.fn<GitClientSeam["initializeRepository"]>(async () => {
        throw new ApiError("GIT_REPOSITORY_INITIALIZE_FAILED", "Git did not answer.", 502);
      }),
      getStatus: vi.fn(async () =>
        makeStatus({ available: false, state: "unavailable", reason: "not-a-repository" }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("button", { name: "Initialize Git repository" }));
    const question = screen.getByRole("alertdialog");
    await user.click(within(question).getByRole("button", { name: "Initialize Git repository" }));

    expect(await within(question).findByRole("alert")).toHaveTextContent(
      "The repository could not be initialized. Git did not answer.",
    );
    expect(
      within(question).getByRole("button", { name: "Initialize Git repository" }),
    ).toHaveAttribute("aria-disabled", "false");
  });

  it.each([true, false])(
    "only reports a pending initialization in a reopened question (reopened early: %s)",
    async (reopenEarly) => {
      const user = userEvent.setup();
      let reject!: (error: Error) => void;
      const pending = new Promise<never>((_, fail) => {
        reject = fail;
      });
      const client = makeClient({
        initializeRepository: vi.fn(() => pending),
        getStatus: vi.fn(async () =>
          makeStatus({ available: false, state: "unavailable", reason: "not-a-repository" }),
        ),
      });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);
      const action = { name: "Initialize Git repository" };
      await user.click(await screen.findByRole("button", action));
      await user.click(within(screen.getByRole("alertdialog")).getByRole("button", action));
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      if (reopenEarly) await user.click(screen.getByRole("button", action));
      await act(async () => reject(new Error("Late failure")));
      if (!reopenEarly) await user.click(await screen.findByRole("button", action));
      const question = within(screen.getByRole("alertdialog"));
      expect(question.queryByRole("alert")).not.toBeInTheDocument();
      expect(question.queryByText("Late failure")).not.toBeInTheDocument();
      const notice = question.queryByText("Repository initialization did not complete.");
      if (reopenEarly) expect(notice).toHaveRole("status");
      else expect(notice).not.toBeInTheDocument();
      expect(question.getByRole("button", action)).toHaveAttribute("aria-disabled", "false");
      expect(client.getStatus).toHaveBeenCalledTimes(2);
    },
  );

  it("sends one request while an initialization runs, even after the question was closed", async () => {
    const user = userEvent.setup();
    const initializeRepository = vi.fn<GitClientSeam["initializeRepository"]>(
      () => new Promise(() => undefined),
    );
    const client = makeClient({
      initializeRepository,
      getStatus: vi.fn(async () =>
        makeStatus({ available: false, state: "unavailable", reason: "not-a-repository" }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    const open = await screen.findByRole("button", { name: "Initialize Git repository" });
    await user.click(open);
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Initialize Git repository",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(open);
    await user.click(screen.getByRole("button", { name: "Initializing…" }));

    expect(initializeRepository).toHaveBeenCalledTimes(1);
  });

  it("shows the repository when another tool initialized the folder meanwhile", async () => {
    const user = userEvent.setup();
    let initialized = false;
    const client = makeClient({
      initializeRepository: vi.fn<GitClientSeam["initializeRepository"]>(async () => {
        initialized = true;
        throw new ApiError("GIT_REPOSITORY_ALREADY_INITIALIZED", "Already a repository.", 409);
      }),
      getStatus: vi.fn(async () =>
        makeStatus(
          initialized ? {} : { available: false, state: "unavailable", reason: "not-a-repository" },
        ),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("button", { name: "Initialize Git repository" }));
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Initialize Git repository",
      }),
    );

    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.queryByText("This folder is not a Git repository.")).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Changes" })).toHaveFocus();
  });

  it("offers no initialization for a repository Git refuses to read", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () =>
        makeStatus({ available: false, state: "unavailable", reason: "git-missing" }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByText("This folder is not a Git repository.")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Initialize Git repository" }),
    ).not.toBeInTheDocument();
  });

  it("renders commit history and selected commit diff metadata", async () => {
    const user = userEvent.setup();
    const client = makeClient({ getHistory: vi.fn(async () => makeHistory()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    expect(client.getHistory).not.toHaveBeenCalled();

    await user.click(screen.getByRole("tab", { name: "History" }));
    await waitFor(() =>
      expect(client.getHistory).toHaveBeenCalledWith({ root: REPO_A.path, limit: 50, skip: 0 }),
    );

    expect(screen.getByRole("list", { name: "Commit history" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /feat: add history/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(screen.getByRole("region", { name: "Commit details" })).toHaveTextContent(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );

    await user.click(screen.getByRole("button", { name: /fix: repair sync/ }));

    expect(screen.getByRole("region", { name: "Commit details" })).toHaveTextContent(
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
    expect(screen.getByRole("region", { name: "Commit details" })).toHaveTextContent(
      "Changed files",
    );
  });

  it.each([
    ["timeout", "Git took too long, so Keiko stopped.", "status"],
    ["git-error", "Could not read the sync state.", "alert"],
  ] as const)(
    "keeps the Pull outcome beside a %s summary and retries the read only",
    async (reason, message, role) => {
      const user = userEvent.setup();
      const client = makeClient({
        getSummary: vi
          .fn<GitClientSeam["getSummary"]>()
          .mockResolvedValueOnce(makeSummary({ behind: 2 }))
          .mockResolvedValueOnce(makeSummary({ available: false, state: "unavailable", reason }))
          .mockResolvedValue(makeSummary()),
        syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
          makeSyncPreview(input.operation, { behind: 2 }),
        ),
      });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);
      await user.click(await screen.findByRole("button", { name: "Run sync: Pull" }));
      await user.click(screen.getByRole("button", { name: "Pull changes" }));
      expect(await screen.findByText(message)).toHaveRole(role);
      expect(screen.getByRole("status", { name: /Pull: succeeded/ })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /^Retry/ }));
      expect(client.getSummary).toHaveBeenCalledTimes(3);
      expect(client.syncExecute).toHaveBeenCalledOnce();
      await waitFor(() => expect(screen.queryByText(message)).toBeNull());
    },
  );

  const remotesFailure = (reason: "timeout" | "git-error"): GitRemotesResponse => ({
    schemaVersion: "1",
    root: REPO_A.path,
    available: false,
    state: "unavailable",
    reason,
    remotes: [],
    truncated: false,
  });

  it("distinguishes a timed-out remotes read from an empty remote list", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    vi.mocked(client.getRemotes).mockResolvedValueOnce(remotesFailure("timeout"));
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("Git took too long, so Keiko stopped.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry: Load Git remotes" }));
    expect(client.getRemotes).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(screen.queryByText("Git took too long, so Keiko stopped.")).not.toBeInTheDocument(),
    );
  });

  it("keeps a rejected remotes retry visible until a later retry succeeds", async () => {
    const settlements = captureRetrySettlements();
    const user = userEvent.setup();
    const client = makeClient();
    vi.mocked(client.getRemotes)
      .mockResolvedValueOnce(remotesFailure("timeout"))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("Git took too long, so Keiko stopped.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^Retry/ }));

    expect(
      (await screen.findByText("Could not load the Git remotes.")).closest('[role="alert"]'),
    ).toBeNull();
    expect(screen.getByText(/GitHub detection is unavailable/u)).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByText("Git took too long, so Keiko stopped.")).not.toBeInTheDocument(),
    );
    expect(settlements()).toEqual([
      expect.objectContaining({
        correlationId: expect.any(String),
        errorKind: "unavailable",
        gitClientOperation: { operation: "remotes-read", outcome: "retry-failed" },
      }),
    ]);

    await user.click(screen.getByRole("button", { name: /^Retry/ }));

    await waitFor(() =>
      expect(screen.queryByText("Could not load the Git remotes.")).not.toBeInTheDocument(),
    );
    expect(client.getRemotes).toHaveBeenCalledTimes(3);
    expect(settlements()).toHaveLength(2);
    expect(settlements()[1]).toMatchObject({
      gitClientOperation: { operation: "remotes-read", outcome: "retry-recovered" },
    });
  });

  it("drops a failed remotes read that settles after the repository is gone", async () => {
    let fail: (error: Error) => void = () => undefined;
    let projects = [REPO_A];
    const client = makeClient({
      listRepositories: vi.fn(() => Promise.resolve({ projects })),
      getRemotes: vi.fn<GitClientSeam["getRemotes"]>(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getRemotes).toHaveBeenCalled());
    const signal = vi.mocked(client.getRemotes).mock.calls[0]?.[1]?.signal;

    projects = [];
    act(() => {
      notifyProjectRemoved(REPO_A.path);
    });
    await waitFor(() => expect(signal?.aborted).toBe(true));
    await act(async () => {
      fail(new TypeError("Failed to fetch"));
      await Promise.resolve();
    });

    expect(screen.queryByText("Could not load the Git remotes.")).not.toBeInTheDocument();
  });

  it.each(["listBranches", "getSummary"] as const)(
    "drops a failed %s read that settles after the repository is gone",
    async (read) => {
      let fail: (error: Error) => void = () => undefined;
      let projects = [REPO_A];
      const client = makeClient({
        listRepositories: vi.fn(() => Promise.resolve({ projects })),
        [read]: vi.fn(
          () =>
            new Promise((_resolve, reject) => {
              fail = reject;
            }),
        ),
      });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);
      await waitFor(() => expect(client[read]).toHaveBeenCalled());
      const signal = vi.mocked(client[read]).mock.calls.at(-1)?.[1]?.signal;

      projects = [];
      act(() => {
        notifyProjectRemoved(REPO_A.path);
      });
      await waitFor(() => expect(signal?.aborted).toBe(true));
      await act(async () => {
        fail(new TypeError("Failed to fetch"));
        await Promise.resolve();
      });

      expect(screen.getByRole("alert")).toHaveTextContent("This local repository is unavailable.");
      // The notice about the repository keeps its own Retry; the dropped read adds none.
      expect(screen.getAllByRole("button", { name: /^Retry/u })).toHaveLength(1);
    },
  );

  it("reports a retry that the removal of its repository ended as superseded", async () => {
    const settlements = captureRetrySettlements();
    let projects = [REPO_A];
    const client = makeClient({
      listRepositories: vi.fn(() => Promise.resolve({ projects })),
      getRemotes: vi
        .fn<GitClientSeam["getRemotes"]>()
        .mockResolvedValueOnce(remotesFailure("timeout"))
        .mockImplementation(
          (_path, options) =>
            new Promise((_resolve, reject) => {
              options?.signal?.addEventListener("abort", () =>
                reject(new DOMException("Cancelled", "AbortError")),
              );
            }),
        ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await userEvent.click(await screen.findByRole("button", { name: /^Retry/ }));

    projects = [];
    act(() => notifyProjectRemoved(REPO_A.path));

    await waitFor(() =>
      expect(settlements()).toEqual([
        expect.objectContaining({
          gitClientOperation: { operation: "remotes-read", outcome: "retry-superseded" },
        }),
      ]),
    );
  });

  it("removes a failed remotes read together with its repository, not one render later", async () => {
    const notice = "Could not load the Git remotes.";
    let projects = [REPO_A];
    const client = makeClient({
      listRepositories: vi.fn(() => Promise.resolve({ projects })),
      getRemotes: vi.fn(async () => remotesFailure("git-error")),
    });
    // Every commit counts, also the one before the read is reset.
    const commits: { readonly removed: boolean; readonly notice: boolean }[] = [];
    render(
      <Profiler
        id="git"
        onRender={() => {
          commits.push({
            removed: document.querySelector('[role="tab"]') === null,
            notice: document.body.textContent.includes(notice),
          });
        }}
      >
        <GitClientWindow projectId={REPO_A.path} client={client} />
      </Profiler>,
    );
    await screen.findByText(notice);

    commits.length = 0;
    projects = [];
    act(() => notifyProjectRemoved(REPO_A.path));
    await waitFor(() => expect(commits.some((commit) => commit.removed)).toBe(true));
    expect(commits).not.toContainEqual({ removed: true, notice: true });
  });

  it("shows no remotes failure for a folder the status calls no Git repository", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () =>
        makeStatus({ available: false, state: "unavailable", reason: "not-a-repository" }),
      ),
      getRemotes: vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await screen.findByRole("button", { name: "Initialize Git repository" });
    expect(client.getRemotes).toHaveBeenCalled();
    expect(screen.queryByText("Could not load the Git remotes.")).not.toBeInTheDocument();
  });

  it("clears a failed remotes notice when refreshing the repository recovers it", async () => {
    const client = makeClient();
    vi.mocked(client.getRemotes).mockResolvedValueOnce(remotesFailure("timeout"));
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    const notice = await screen.findByText("Git took too long, so Keiko stopped.");
    await act(async () => notifyGitRepositoryStateInvalidated(REPO_A.path));
    await waitFor(() => expect(notice).not.toBeInTheDocument());
    expect(client.getRemotes).toHaveBeenCalledTimes(2);
  });

  it("does not read the remotes again when only the repository state changed", async () => {
    const client = makeClient();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getRemotes).toHaveBeenCalledTimes(1));
    const before = vi.mocked(client.getStatus).mock.calls.length;
    await act(async () => notifyGitRepositoryStateInvalidated(REPO_A.path));
    await waitFor(() =>
      expect(vi.mocked(client.getStatus).mock.calls.length).toBeGreaterThan(before),
    );
    expect(client.getRemotes).toHaveBeenCalledTimes(1);
  });

  it.each(["getStatus", "listBranches", "getSummary", "getRemotes"] as const)(
    "reports a deadline reached in the browser calmly (%s)",
    async (read) => {
      const client = makeClient();
      vi.mocked(client[read]).mockRejectedValueOnce(
        new DOMException("The operation timed out.", "TimeoutError"),
      );
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);
      expect(await screen.findByText("Git took too long, so Keiko stopped.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Retry/ })).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("reports a history deadline reached in the browser calmly and retries it", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const deadline = new DOMException("The operation timed out.", "TimeoutError");
    vi.mocked(client.getHistory)
      .mockRejectedValueOnce(deadline)
      .mockResolvedValueOnce(makeHistory({ truncated: true }))
      .mockRejectedValueOnce(deadline);
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("tab", { name: "History" }));
    expect(await screen.findByText("Git took too long, so Keiko stopped.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await user.click(await screen.findByRole("button", { name: /Load more/u }));

    expect(await screen.findByText("Git took too long, so Keiko stopped.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("leaves a folder that is not a Git repository to the changes pane", async () => {
    const client = makeClient();
    vi.mocked(client.getRemotes).mockResolvedValueOnce({
      ...remotesFailure("git-error"),
      reason: "not-a-repository",
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getRemotes).toHaveBeenCalled());
    expect(await screen.findByText("No changes")).toBeInTheDocument();
    expect(screen.queryByText("Could not load the Git remotes.")).not.toBeInTheDocument();
  });

  it("explains the unavailable GitHub detection in German", async () => {
    const client = makeClient();
    vi.mocked(client.getRemotes).mockResolvedValueOnce(remotesFailure("git-error"));
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      render(
        <I18nProvider>
          <GitClientWindow projectId={REPO_A.path} client={client} />
        </I18nProvider>,
      );
      expect(await screen.findByText(/GitHub-Erkennung/u)).toBeVisible();
      expect(screen.getByRole("button", { name: /Git-Remotes laden/u })).toBeVisible();
    } finally {
      localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("shows a failed Git answer for the remotes instead of an empty list", async () => {
    const client = makeClient();
    vi.mocked(client.getRemotes).mockResolvedValueOnce(remotesFailure("git-error"));
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(
      (await screen.findByText("Could not load the Git remotes.")).closest('[role="alert"]'),
    ).toBeNull();
    expect(screen.getByText(/GitHub detection is unavailable/u)).toBeVisible();
  });

  it("pulls a behind branch through sync preview before execute", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ behind: 2 })),
      syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
        makeSyncPreview(input.operation, { behind: 2 }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    const button = await screen.findByRole("button", { name: "Run sync: Pull" });
    await user.click(button);
    await user.click(screen.getByRole("button", { name: "Pull changes" }));

    await waitFor(() =>
      expect(client.syncPreview).toHaveBeenCalledWith({
        operation: "pull",
        projectId: REPO_A.path,
        remote: "origin",
      }),
    );
    expect(client.syncExecute).toHaveBeenCalledWith({
      operation: "pull",
      projectId: REPO_A.path,
      remote: "origin",
      pullTarget: PULL_TARGET,
    });
  });

  it.each([
    ["a branch switch", "feature/peer", "origin/main", false],
    ["an upstream change", "main", "origin/feature/peer", false],
    ["an unchanged target", "main", "origin/main", true],
  ] as const)(
    "keeps Pull bound to its confirmation after %s",
    async (_case, branch, ref, execute) => {
      const user = userEvent.setup();
      const pullTarget = "b".repeat(64);
      const client = makeClient({
        getSummary: vi.fn(async () => makeSummary({ behind: 1 })),
        syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
          makeSyncPreview(input.operation, { branch, upstream: { ref }, pullTarget }),
        ),
      });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);

      const button = await screen.findByRole("button", { name: "Run sync: Pull" });
      expect(button).toHaveAccessibleDescription(/origin\/main/u);
      await user.click(button);
      const dialog = screen.getByRole("alertdialog", { name: "Confirm pull" });
      expect(dialog).toHaveAccessibleDescription(/from origin\/main into main/u);
      expect(client.syncPreview).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole("button", { name: "Pull changes" }));

      await waitFor(() => expect(client.syncPreview).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(button).toBeEnabled());
      if (execute) {
        expect(client.syncExecute).toHaveBeenCalledExactlyOnceWith({
          operation: "pull",
          projectId: REPO_A.path,
          remote: "origin",
          pullTarget,
        });
      } else {
        expect(client.syncExecute).not.toHaveBeenCalled();
        expect(screen.getByRole("alert")).toHaveTextContent("just changed it");
      }
    },
  );

  it("keeps the original Pull question when a peer refreshes the repository summary", async () => {
    const user = userEvent.setup();
    const peerTarget = {
      branch: "feature/peer",
      upstream: { ref: "origin/feature/peer", remote: "origin", branch: "feature/peer" },
    };
    const getSummary = vi
      .fn<GitClientSeam["getSummary"]>()
      .mockResolvedValue(makeSummary({ behind: 1 }));
    const client = makeClient({
      getStatus: vi
        .fn(async () => makeStatus({ branch: peerTarget.branch }))
        .mockResolvedValueOnce(makeStatus()),
      getSummary,
      syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
        makeSyncPreview(input.operation, peerTarget),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    const button = await screen.findByRole("button", { name: "Run sync: Pull" });
    await user.click(button);
    const dialog = screen.getByRole("alertdialog", { name: "Confirm pull" });
    await act(async () => {
      getSummary.mockResolvedValue(makeSummary({ ...peerTarget, behind: 2 }));
      notifyGitRepositoryStateInvalidated(REPO_A.path);
    });
    await waitFor(() => expect(button).toHaveAccessibleDescription(/origin\/feature\/peer/u));
    expect(dialog).toHaveAccessibleDescription(/from origin\/main into main/u);
    expect(client.syncPreview).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Pull changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("just changed it");
    expect(client.syncExecute).not.toHaveBeenCalled();
  });

  it("does not execute a Pull when the preview cannot name its target", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ behind: 1 })),
      syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
        makeSyncPreview(input.operation, { pullTarget: undefined }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("button", { name: "Run sync: Pull" }));
    await user.click(screen.getByRole("button", { name: "Pull changes" }));

    expect(await screen.findByRole("status", { name: /blocked/i })).toBeVisible();
    expect(client.syncExecute).not.toHaveBeenCalled();
  });

  it("confirms pull and reconciles editor buffers once after successful execution", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ behind: 1 })),
      syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
        makeSyncPreview(input.operation, { behind: 1 }),
      ),
    });
    const reconcileEditorBuffers = vi.fn(async () => undefined);
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        client={client}
        reconcileEditorBuffers={reconcileEditorBuffers}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Run sync: Pull" }));
    const dialog = screen.getByRole("alertdialog", { name: "Confirm pull" });
    expect(client.syncPreview).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Pull changes" }));

    await waitFor(() => expect(client.syncExecute).toHaveBeenCalledTimes(1));
    expect(reconcileEditorBuffers).toHaveBeenCalledTimes(1);
  });

  it("cancels a pull without previewing or mutating the working tree", async () => {
    const user = userEvent.setup();
    const client = makeClient({ getSummary: vi.fn(async () => makeSummary({ behind: 1 })) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("button", { name: "Run sync: Pull" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(client.syncPreview).not.toHaveBeenCalled();
    expect(client.syncExecute).not.toHaveBeenCalled();
  });

  it("reports pull reconciliation recovery without claiming success", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ behind: 1 })),
      syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
        makeSyncPreview(input.operation, { behind: 1 }),
      ),
    });
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        client={client}
        reconcileEditorBuffers={async () => Promise.reject(new Error("raw path"))}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Run sync: Pull" }));
    await user.click(screen.getByRole("button", { name: "Pull changes" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Pull completed, but editor buffers need recovery");
    expect(alert).not.toHaveTextContent("succeeded");
    expect(alert).not.toHaveTextContent("raw path");
  });

  // GEN-PERF-WIDGET-006: duration and state must describe the settled operation (#4414).
  it("surfaces sync duration and post-pull counts in the outcome", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ behind: 2 })),
      syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
        makeSyncPreview(input.operation, { behind: 2 }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("button", { name: "Run sync: Pull" }));
    await user.click(screen.getByRole("button", { name: "Pull changes" }));

    await waitFor(() => expect(client.syncExecute).toHaveBeenCalled());
    const pill = await screen.findByRole("status", { name: /Pull: succeeded/ });
    // GEN-UI-A11Y-017: the outcome now lives in the region's visible text content (announced via
    // aria-live) rather than a duplicating aria-label, so assert against textContent.
    const label = pill.textContent ?? "";
    // Duration segment "in <n>s" and the ahead/behind delta must both be present.
    expect(label).toMatch(/in \d+(\.\d+)?s/);
    expect(label).toMatch(/behind 0/);
    expect(label).not.toMatch(/behind 2/);
  });

  it.each([
    [{ ahead: 0, behind: 1 }, ["ahead 0", "behind 1"], []],
    [{ ahead: 2, behind: 3 }, ["ahead 2", "behind 3"], []],
    [{ ahead: 0 }, ["ahead 0"], ["behind"]],
    [{ behind: 0 }, ["behind 0"], ["ahead"]],
    [{}, [], ["ahead", "behind"]],
    [{ ahead: -1, behind: Number.NaN }, [], ["ahead", "behind"]],
    [{ ahead: 1.5, behind: Number.POSITIVE_INFINITY }, [], ["ahead", "behind"]],
  ])("presents only returned post-fetch counts: %j", async (counts, present, absent) => {
    const user = userEvent.setup();
    const diagnostics: ClientDiagnosticMeta[] = [];
    setClientDiagnosticWriter((_message, meta) => {
      if (meta !== undefined) diagnostics.push(meta);
    });
    const client = makeClient({
      syncExecute: vi.fn<GitClientSeam["syncExecute"]>(async (input) => ({
        schemaVersion: "1",
        operation: input.operation,
        status: "succeeded",
        available: true,
        truncated: false,
        ...counts,
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("button", { name: "Run sync: Fetch" }));
    const pill = await screen.findByRole("status", { name: /Fetch: succeeded/ });
    expect(pill).toHaveTextContent(/in \d+(\.\d+)?s/);
    for (const text of present) expect(pill).toHaveTextContent(text);
    for (const text of absent) expect(pill).not.toHaveTextContent(text);
    expect(client.syncExecute).toHaveBeenCalledTimes(1);
    const stages = diagnostics.filter((meta) => meta.stageReport?.stage === "git sync outcome");
    expect(stages.map((meta) => meta.stageReport?.phase)).toEqual(["started", "settled"]);
    expect(stages[0]?.correlationId).toBe(stages[1]?.correlationId);
    expect(JSON.stringify(stages)).not.toContain(REPO_A.path);
  });

  it.each(["open confirmation", "refresh current tracking"] as const)(
    "explains a deleted upstream after Fetch and reacts to %s",
    async (step) => {
      const user = userEvent.setup();
      const upstream = { ref: "origin/main", remote: "origin", branch: "main" };
      let remoteGone = false;
      const client = makeClient({
        getSummary: vi.fn(async () =>
          makeSummary({
            upstream: remoteGone ? { ...upstream, gone: true } : upstream,
            ahead: 0,
            behind: 0,
          }),
        ),
        syncExecute: vi.fn<GitClientSeam["syncExecute"]>(async () => {
          remoteGone = true;
          return {
            schemaVersion: "1",
            operation: "fetch",
            branch: "main",
            status: "succeeded",
            available: true,
            truncated: false,
            upstream: { ...upstream, gone: true },
            ahead: 0,
            behind: 0,
          };
        }),
        pushPreview: vi.fn(async () =>
          makePushPreview({
            wouldCreateRemoteBranch: true,
            review: makePushReview({ targetState: "new" }),
          }),
        ),
      });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);

      await user.click(await screen.findByRole("button", { name: "Run sync: Fetch" }));
      const settled = await screen.findByRole("status", { name: /Fetch: succeeded/ });
      const push = await screen.findByRole("button", { name: "Run sync: Push" });
      await waitFor(() =>
        expect(settled).toHaveTextContent(
          "origin/main is no longer on the server. You can push this branch again.",
        ),
      );
      expect(settled).not.toHaveTextContent(/ahead|behind/);
      if (step === "refresh current tracking") {
        remoteGone = false;
        await act(async () => notifyGitRepositoryStateInvalidated(REPO_A.path));
        const fetch = await screen.findByRole("button", { name: "Run sync: Fetch" });
        const description = document.getElementById(fetch.getAttribute("aria-describedby") ?? "");
        expect(description).toHaveTextContent("Fetch: succeeded");
        expect(description).not.toHaveTextContent("You can push this branch again");
        return;
      }
      await user.click(push);
      expect(await screen.findByRole("alertdialog", { name: "Push 2 commits?" })).toHaveTextContent(
        "main (new on the server)",
      );
      expect(client.pushPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceBranchName: "main",
          remoteBranchName: "main",
          remoteAlias: "origin",
          forcePush: false,
          setUpstreamTracking: false,
        }),
      );
    },
  );

  it("does not present pre-push counts as post-push state", async () => {
    const user = userEvent.setup();
    const client = makeClient({ getSummary: vi.fn(async () => makeSummary({ ahead: 2 })) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("button", { name: "Run sync: Push" }));
    await confirmPush(user);
    const pill = await screen.findByRole("status", { name: /Push: succeeded/ });
    expect(pill).toHaveTextContent(/in \d+(\.\d+)?s/);
    expect(pill).not.toHaveTextContent(/ahead|behind/);
  });

  it("does not present an old sync result after switching repositories", async () => {
    let resolveSync!: (value: Awaited<ReturnType<GitClientSeam["syncExecute"]>>) => void;
    const pending = new Promise<Awaited<ReturnType<GitClientSeam["syncExecute"]>>>((resolve) => {
      resolveSync = resolve;
    });
    const diagnostics: ClientDiagnosticMeta[] = [];
    setClientDiagnosticWriter((_message, meta) => {
      if (meta !== undefined) diagnostics.push(meta);
    });
    const client = makeClient({ syncExecute: vi.fn(() => pending) });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("button", { name: "Run sync: Fetch" }));
    await waitFor(() => expect(client.syncExecute).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: /^beta/ }));
    await waitFor(() => expect(client.getStatus).toHaveBeenCalledWith(REPO_B.path, SIGNAL_OPTIONS));
    await act(async () => {
      resolveSync({
        schemaVersion: "1",
        operation: "fetch",
        status: "succeeded",
        available: true,
        truncated: false,
        ahead: 0,
        behind: 7,
      });
    });
    expect(screen.queryByRole("status", { name: /Fetch: succeeded/ })).not.toBeInTheDocument();
    expect(diagnostics.some((meta) => meta.stageReport?.stage === "git sync outcome")).toBe(false);
  });

  it("does not execute network sync when preview blocks", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ behind: 1 })),
      syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
        makeSyncPreview(input.operation, {
          executable: false,
          blockReason: "no-upstream",
          hasUpstream: false,
        }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("button", { name: "Run sync: Pull" }));
    await user.click(screen.getByRole("button", { name: "Pull changes" }));

    await waitFor(() => expect(client.syncPreview).toHaveBeenCalled());
    expect(client.syncExecute).not.toHaveBeenCalled();
    expect(await screen.findByRole("status", { name: /Blocked: no-upstream/ })).toBeInTheDocument();
  });

  it.each([true, false])(
    "publishes through review with a separate remotes read failure: %s",
    async (failed) => {
      const user = userEvent.setup();
      const client = makeClient({
        ...(failed
          ? {
              getRemotes: vi.fn<GitClientSeam["getRemotes"]>(() =>
                Promise.resolve(remotesFailure("git-error")),
              ),
            }
          : {}),
        getStatus: vi.fn(async () => makeStatus({ branch: "feature/local" })),
        getSummary: vi.fn(async () =>
          makeSummary({
            upstream: undefined,
            ahead: 1,
            branch: "feature/local",
          }),
        ),
        pushPreview: vi.fn<GitClientSeam["pushPreview"]>(async () =>
          makePushPreview({
            remoteBranchName: "feature/local",
            sourceBranchName: "feature/local",
            wouldCreateRemoteBranch: true,
          }),
        ),
      });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);

      await user.click(await screen.findByRole("button", { name: "Run sync: Publish upstream" }));
      await confirmPush(user);
      expect(
        await screen.findByRole("status", { name: /Publish upstream: succeeded/u }),
      ).toBeVisible();
      if (failed) {
        expect(await screen.findByText(/GitHub detection is unavailable/u)).toBeVisible();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("button", { name: "Retry: Load Git remotes" })).toBeVisible();
      }

      await waitFor(() =>
        expect(client.pushPreview).toHaveBeenCalledWith({
          projectId: REPO_A.path,
          remoteAlias: "origin",
          remoteBranchName: "feature/local",
          sourceBranchName: "feature/local",
          forcePush: false,
          setUpstreamTracking: true,
          userInitiated: true,
        }),
      );
      // #3394 review: `verifiedCommitSha` is captured from the preview's own `headCommitSha` and
      // threaded through to the execute call — never independently re-derived at click time.
      expect(client.pushPropose).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        remoteAlias: "origin",
        remoteBranchName: "feature/local",
        sourceBranchName: "feature/local",
        forcePush: false,
        setUpstreamTracking: true,
        verifiedCommitSha: "a".repeat(40),
        reviewDigest: PUSH_DIGEST,
      });
    },
  );

  function pushClient(overrides: Partial<GitClientSeam> = {}): GitClientSeam {
    return makeClient({ getSummary: vi.fn(async () => makeSummary({ ahead: 2 })), ...overrides });
  }

  function reviewedAs(review: Partial<GitPersonPushReview>): Partial<GitClientSeam> {
    return {
      pushPreview: vi.fn<GitClientSeam["pushPreview"]>(async () =>
        makePushPreview({ review: makePushReview(review) }),
      ),
    };
  }

  async function pressPush(client: GitClientSeam): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("button", { name: "Run sync: Push" }));
    return user;
  }

  it("asks once with the server's facts before anything leaves, and Cancel sends nothing", async () => {
    const client = pushClient(reviewedAs({ uncommittedCount: 2, localPushStepsSkipped: true }));
    const user = await pressPush(client);
    const question = await screen.findByRole("alertdialog", { name: "Push 2 commits?" });
    const ask = within(question);
    expect(ask.getByText("acme/app")).toBeInTheDocument();
    expect(ask.getByText("git.example.com")).toBeInTheDocument();
    expect(ask.getByText("Show the 2 commits").closest("details")).not.toHaveAttribute("open");
    expect(ask.getByText("Share text equality checks")).toBeInTheDocument();
    expect(ask.getByText("2 uncommitted changes stay on this computer.")).toBeInTheDocument();
    expect(ask.getByText(/files in Git LFS are not uploaded/)).toBeInTheDocument();
    await waitFor(() => expect(ask.getByRole("button", { name: "Cancel" })).toHaveFocus());
    expect(await axe(question)).toHaveNoViolations();
    await user.click(ask.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(client.pushPropose).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Run sync: Push" })).toHaveFocus(),
    );
  });

  it("shows the address of another Git server, both branch names and no made-up number", async () => {
    await pressPush(
      pushClient(
        reviewedAs({
          repository: undefined,
          server: undefined,
          targetBranch: "review/main",
          targetState: "unknown",
          commitCount: undefined,
          commits: [],
        }),
      ),
    );
    const question = await screen.findByRole("alertdialog", { name: "Push this branch?" });
    expect(question).toHaveTextContent("git.example.com/acme/app");
    expect(question).toHaveTextContent("main, named review/main on the server");
    expect(question).toHaveTextContent("it can't count the new ones");
    expect(question).not.toHaveTextContent("Repository");
  });

  it.each([
    [undefined, "Push this branch?", "it can't count the new ones"],
    [0, "Push this branch?", "The review found no new commits to send."],
    [1, "Push 1 commit?", "Push 1 commit?"],
  ] as const)(
    "uses the push review count %s in the toolbar and the question",
    async (count, title, words) => {
      const client = pushClient(reviewedAs({ commitCount: count, commits: [] }));
      const user = userEvent.setup();
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);

      const sync = await screen.findByRole("button", { name: "Run sync: Push" });
      const status = document.getElementById(sync.getAttribute("aria-describedby") ?? "");
      expect(status).toHaveTextContent(
        "Your branch is ahead of origin/main. Review the push before sending it.",
      );
      expect(status).not.toHaveTextContent("2 ahead of");

      await user.click(sync);
      const question = await screen.findByRole("alertdialog", { name: title });
      expect(question).toHaveTextContent(words);
      expect(status).toHaveTextContent(words);
      await user.click(within(question).getByRole("button", { name: "Cancel" }));
      expect(status).toHaveTextContent(
        "Your branch is ahead of origin/main. Review the push before sending it.",
      );
    },
  );

  it("keeps a pull request push review for another target out of the toolbar", async () => {
    const user = userEvent.setup();
    const client = pushClient({
      ...reviewedAs({
        commitCount: 1,
        commits: [],
        sourceBranch: "feature",
        targetBranch: "feature",
      }),
      getStatus: vi.fn(async () => makeStatus({ branch: "feature" })),
      getRemotes: vi.fn<GitClientSeam["getRemotes"]>(async () => ({
        schemaVersion: "1",
        root: REPO_A.path,
        state: "available",
        available: true,
        remotes: [
          {
            name: "origin",
            fetchUrl: "https://github.com/acme/app.git",
            github: { webUrl: "https://github.com", ownerAndRepo: "acme/app" },
          },
        ],
        truncated: false,
      })),
      getSummary: vi.fn(async () =>
        makeSummary({
          branch: "feature",
          ahead: 2,
          upstream: {
            ref: "origin/integration",
            remote: "origin",
            branch: "integration",
          },
        }),
      ),
      prPreview: vi.fn(async () =>
        makePrPreview({
          review: {
            digest: PUSH_DIGEST,
            title: "Test change",
            headBranch: "feature",
            baseBranch: "main",
            refusal: "branch-not-sent",
          },
        }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    const sync = await screen.findByRole("button", { name: "Run sync: Push" });
    const status = document.getElementById(sync.getAttribute("aria-describedby") ?? "");
    await user.click(await readyAction("Create pull request"));
    const panel = await screen.findByRole("region", { name: "Pull Request" });
    await waitFor(() =>
      expect(within(panel).getByTestId("gpr-facts")).toHaveTextContent("acme/app"),
    );
    const title = within(panel).getByLabelText("Pull Request title");
    fireEvent.change(title, { target: { value: "Test change" } });
    const create = within(panel).getByRole("button", { name: "Create pull request" });
    expect(create).toBeEnabled();
    await user.click(create);
    const notice = await within(panel).findByTestId("git-send-notice");
    await user.click(within(notice).getByRole("button", { name: "Push" }));

    expect(await screen.findByRole("alertdialog", { name: "Push 1 commit?" })).toBeVisible();
    expect(client.pushPreview).toHaveBeenCalledWith(
      expect.objectContaining({ sourceBranchName: "feature", remoteBranchName: "feature" }),
    );
    expect(status).toHaveTextContent(
      "Your branch is ahead of origin/integration. Review the push before sending it.",
    );
  });

  it("counts the commits it does not list", async () => {
    await pressPush(pushClient(reviewedAs({ commitCount: 62, targetState: "new" })));
    const question = await screen.findByRole("alertdialog", { name: "Push 62 commits?" });
    expect(question).toHaveTextContent("and 60 more");
    expect(question).toHaveTextContent("main (new on the server)");
  });

  it("offers a branch of their own when the person works on a protected one", async () => {
    const client = pushClient(reviewedAs({ refusal: "protected-branch" }));
    const user = await pressPush(client);
    const notice = await findResultText("git-send-notice", "main is protected");
    expect(await axe(notice)).toHaveNoViolations();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await user.click(within(notice).getByRole("button", { name: "Create a branch" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(client.pushPropose).not.toHaveBeenCalled();
  });

  it("asks without a number when the server already has every commit", async () => {
    await pressPush(pushClient(reviewedAs({ commitCount: 0, commits: [], targetState: "new" })));
    const question = await screen.findByRole("alertdialog", { name: "Push this branch?" });
    expect(question).toHaveTextContent("The review found no new commits to send.");
    expect(within(question).queryByRole("group")).not.toBeInTheDocument();
  });

  it("reaches the folded commits with the keyboard", async () => {
    const user = await pressPush(pushClient());
    const question = await screen.findByRole("alertdialog", { name: "Push 2 commits?" });
    const cancel = within(question).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(cancel).toHaveFocus());
    await user.tab({ shift: true });
    expect(within(question).getByText("Show the 2 commits")).toHaveFocus();
  });

  it("keeps the refusal of the server itself in the same words", async () => {
    const client = pushClient({
      pushPropose: vi.fn<GitClientSeam["pushPropose"]>(async () => ({
        schemaVersion: "1",
        status: "failed",
        actionKind: "push",
        publishRejectionReason: "protected-ref",
      })),
    });
    await confirmPush(await pressPush(client));
    await findResultText("git-send-notice", "The server refused this push");
  });

  it("does not call a push refused whose answer never arrived", async () => {
    const client = pushClient({
      pushPropose: vi.fn<GitClientSeam["pushPropose"]>(async () => ({
        schemaVersion: "1",
        status: "failed",
        actionKind: "push",
        publishRejectionReason: "no-answer",
      })),
    });
    await confirmPush(await pressPush(client));
    await findResultText("git-send-notice", "Your commits may already be there.");
  });

  it("gives the focus back after a push that takes longer than the dialog waits", async () => {
    let settle: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => (settle = resolve));
    const client = pushClient({
      pushPropose: vi.fn<GitClientSeam["pushPropose"]>(async () => {
        await answered;
        return { schemaVersion: "1", status: "refused", refusal: "changed" };
      }),
    });
    const user = await pressPush(client);
    // The dialog's own frames never find the button enabled while the push still runs.
    const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    try {
      await confirmPush(user);
      await waitFor(() => expect(client.pushPropose).toHaveBeenCalledTimes(1));
      expect(document.body).toHaveFocus();
    } finally {
      frames.mockRestore();
    }
    await act(async () => settle());
    expect(screen.getByTestId("git-send-notice")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run sync: Push" })).toHaveFocus();
  });

  it("asks anew after Check again when something changed in between", async () => {
    const client = pushClient({
      pushPropose: vi.fn<GitClientSeam["pushPropose"]>(async () => ({
        schemaVersion: "1",
        status: "refused",
        refusal: "changed",
      })),
    });
    const user = await pressPush(client);
    await confirmPush(user);
    const notice = await screen.findByTestId("git-send-notice");
    await user.click(within(notice).getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(screen.queryByTestId("git-send-notice")).not.toBeInTheDocument();
    expect(client.pushPropose).toHaveBeenCalledTimes(1);
  });

  it("calmly says that the repository could not be read, and Try again asks anew", async () => {
    const client = pushClient({
      pushPreview: vi
        .fn<GitClientSeam["pushPreview"]>()
        .mockRejectedValue(
          new ApiError("GIT_DELIVERY_PUSH_REPOSITORY_READ_FAILED", "refused", 409),
        ),
    });
    const user = await pressPush(client);
    const notice = await findResultText("git-send-notice", "couldn't read the repository");
    expect(notice).toHaveAttribute("data-reason", "repository-unread");
    await user.click(within(notice).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(client.pushPreview).toHaveBeenCalledTimes(2));
    expect(client.pushPropose).not.toHaveBeenCalled();
  });

  it("never pushes again by itself when the answer is missing, and Fetch looks", async () => {
    const client = pushClient({
      pushPropose: vi.fn<GitClientSeam["pushPropose"]>(() =>
        Promise.reject(new UnansweredSendError(new TypeError("Failed to fetch"))),
      ),
    });
    const user = await pressPush(client);
    await confirmPush(user);
    const notice = await findResultText("git-send-notice", "Your commits may already be there.");
    await user.click(within(notice).getByRole("button", { name: "Fetch" }));
    await waitFor(() =>
      expect(client.syncExecute).toHaveBeenCalledWith(
        expect.objectContaining({ operation: "fetch", remote: "origin" }),
      ),
    );
    expect(client.pushPropose).toHaveBeenCalledTimes(1);
  });

  it("says that the browser connection is gone, and never that something was sent", async () => {
    const lost = (): Promise<never> =>
      Promise.reject(new ApiError("BROWSER_SESSION_REQUIRED", "refused", 401));
    await pressPush(pushClient({ pushPreview: vi.fn<GitClientSeam["pushPreview"]>(lost) }));
    expect(
      await screen.findByText(OPTIONAL_WIDGET_EN_MESSAGES["browserApproval.connectToContinue"]),
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("BROWSER_SESSION_REQUIRED");
    expect(document.body).not.toHaveTextContent("may already be there");
  });

  it("sends what was confirmed although a refresh shows another state meanwhile", async () => {
    let summary = makeSummary({ ahead: 2 });
    const client = pushClient({ getSummary: vi.fn(async () => summary) });
    const user = await pressPush(client);
    await screen.findByRole("alertdialog", { name: "Push 2 commits?" });
    summary = makeSummary({ remotes: [], upstream: undefined });
    act(() => notifyGitRepositoryStateInvalidated(REPO_A.path, REPO_A.path));
    await waitFor(() => expect(vi.mocked(client.getSummary).mock.calls.length).toBeGreaterThan(1));
    await confirmPush(user);
    await waitFor(() => expect(client.pushPropose).toHaveBeenCalledTimes(1));
  });

  it("keeps the notice of a push when the branch changed while it ran, until the next change", async () => {
    let summary = makeSummary({ ahead: 2 });
    let refuse: () => void = () => undefined;
    const client = pushClient({
      getStatus: vi.fn(async () => makeStatus({ branch: summary.branch })),
      getSummary: vi.fn(async () => summary),
      pushPropose: vi.fn<GitClientSeam["pushPropose"]>(
        () =>
          new Promise((resolve) => {
            refuse = (): void =>
              resolve({ schemaVersion: "1", status: "refused", refusal: "protected-branch" });
          }),
      ),
    });
    const switchTo = async (branch: string): Promise<void> => {
      const reads = vi.mocked(client.getSummary).mock.calls.length;
      summary = makeSummary({ ahead: 2, branch });
      const refresh = deferred<typeof summary>();
      vi.mocked(client.getSummary).mockReturnValueOnce(refresh.promise);
      act(() => notifyGitRepositoryStateInvalidated(REPO_A.path, REPO_A.path));
      await waitFor(() =>
        expect(vi.mocked(client.getSummary).mock.calls.length).toBeGreaterThan(reads),
      );
      // The branch effect must see the new summary before the pending push settles.
      await act(async () => {
        refresh.resolve(summary);
        await refresh.promise;
      });
    };
    await confirmPush(await pressPush(client));
    await waitFor(() => expect(client.pushPropose).toHaveBeenCalled());
    await switchTo("topic");
    await act(async () => refuse());
    await findResultText("git-send-notice", "main is protected");
    // The step would act on the branch now in use.
    expect(screen.queryByRole("button", { name: "Create a branch" })).not.toBeInTheDocument();
    await switchTo("other");
    await waitFor(() => expect(screen.queryByTestId("git-send-notice")).not.toBeInTheDocument());
  });

  it("keeps an error Keiko itself answered in the sync line", async () => {
    const client = pushClient({
      pushPropose: vi.fn<GitClientSeam["pushPropose"]>(() =>
        Promise.reject(new ApiError("INTERNAL", "Keiko had a problem.", 500)),
      ),
    });
    await confirmPush(await pressPush(client));
    expect(await screen.findByRole("alert")).toHaveTextContent("Keiko had a problem.");
    expect(screen.queryByTestId("git-send-notice")).not.toBeInTheDocument();
  });

  // A settled-but-FAILED sync used to render in the neutral success pill (role=status,
  // --fg-muted) as the untranslated machine token, e.g. "Pull: auth-failed".
  it("renders a failed fetch/pull outcome as an alert in human language", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ behind: 2 })),
      syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
        makeSyncPreview(input.operation, { behind: 2 }),
      ),
      syncExecute: vi.fn<GitClientSeam["syncExecute"]>(async (input) => ({
        schemaVersion: "1",
        operation: input.operation,
        status: "remote-unavailable",
        available: true,
        truncated: false,
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("button", { name: "Run sync: Pull" }));
    await user.click(screen.getByRole("button", { name: "Pull changes" }));
    await waitFor(() => expect(client.syncExecute).toHaveBeenCalled());

    const pill = await screen.findByRole("alert");
    expect(pill).toHaveTextContent(/remote/i);
    expect(pill).not.toHaveTextContent("remote-unavailable");
    expect(screen.queryByRole("status", { name: /Pull:/ })).not.toBeInTheDocument();
  });

  it("keeps a successful sync outcome in the neutral status pill", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ behind: 2 })),
      syncPreview: vi.fn<GitClientSeam["syncPreview"]>(async (input) =>
        makeSyncPreview(input.operation, { behind: 2 }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("button", { name: "Run sync: Pull" }));
    await user.click(screen.getByRole("button", { name: "Pull changes" }));
    await waitFor(() => expect(client.syncExecute).toHaveBeenCalled());

    expect(await screen.findByRole("status", { name: /Pull: succeeded/ })).toBeInTheDocument();
  });

  // The server computes publishRejectionReason / recoveryActionHint for a rejected push; the Git
  // window's sync path never rendered either, so a rejected push read as a neutral "Push: failed".
  it("surfaces the push rejection reason and the recovery hint", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ ahead: 2 })),
      pushPropose: vi.fn<GitClientSeam["pushPropose"]>(async () => ({
        schemaVersion: "1",
        status: "failed",
        actionKind: "push",
        executionErrorCode: "precondition-failed",
        publishRejectionReason: "auth-failed",
        recoveryDisposition: "user-fixable",
        recoveryActionHint: "resolve-conflicts",
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("button", { name: "Run sync: Push" }));
    await confirmPush(user);
    await waitFor(() => expect(client.pushPropose).toHaveBeenCalled());

    const pill = await screen.findByRole("alert");
    expect(pill).toHaveTextContent(/credentials were rejected/i);
    expect(pill).toHaveTextContent(/resolve/i);
    expect(pill).not.toHaveTextContent("auth-failed");
    expect(pill).not.toHaveTextContent("resolve-conflicts");
  });

  // F3 (epic #3384 final audit): before proposePush existed, runPushSync called pushExecute
  // directly with no mint step at all — an accepted run's push could never satisfy the epic's
  // unconditional approval requirement. When the mint itself is denied, proposePush resolves to
  // the same static "approval-required" outcome the pack-driven approval-gated path already
  // renders, so the existing pushOutcomePresentation catalog surfaces it without a new code path.
  it("shows the approval-required label when the push mint is denied (F3)", async () => {
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ ahead: 2 })),
      pushPropose: vi.fn<GitClientSeam["pushPropose"]>(async () => ({
        schemaVersion: "1",
        status: "approval-required",
        actionKind: "push",
      })),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("button", { name: "Run sync: Push" }));
    await confirmPush(user);
    await waitFor(() => expect(client.pushPropose).toHaveBeenCalled());

    const pill = await screen.findByRole("alert");
    expect(pill).toHaveTextContent(/approval/i);
  });

  it("shows diverged branches as an explicit safe fetch state with merge guidance", async () => {
    const client = makeClient({
      getSummary: vi.fn(async () => makeSummary({ ahead: 2, behind: 3 })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByRole("button", { name: "Run sync: Fetch" })).toBeInTheDocument();
    expect(await screen.findByText(/Diverged: 2 ahead, 3 behind/)).toBeInTheDocument();
    expect(screen.getByText(/Use the Merge entry point/)).toBeInTheDocument();
  });

  it("blocks detached and conflicted sync states with visible safe next actions", async () => {
    const detachedClient = makeClient({
      getStatus: vi.fn(async () => makeStatus({ detached: true, branch: undefined })),
      getSummary: vi.fn(async () => makeSummary({ detached: true, branch: undefined })),
    });
    const { rerender } = render(
      <GitClientWindow projectId={REPO_A.path} client={detachedClient} />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Detached HEAD");
    expect(await screen.findByRole("button", { name: "Run sync: Detached HEAD" })).toBeDisabled();

    const conflictedClient = makeClient({
      getStatus: vi.fn(async () => makeStatusRich(true)),
      getSummary: vi.fn(async () => makeSummary({ conflictedCount: 1, clean: false })),
    });
    rerender(<GitClientWindow projectId={REPO_A.path} client={conflictedClient} />);

    await waitFor(() => expect(conflictedClient.getSummary).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Resolve conflicted files"),
    );
    expect(screen.getByRole("button", { name: "Run sync: Resolve conflicts" })).toBeDisabled();
  });

  it("keeps the conflicted files listed while the person's merge is in progress", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () =>
        makeStatus({ ...makeStatusRich(true), operationInProgress: "merge" }),
      ),
      getSummary: vi.fn(async () =>
        makeSummary({ conflictedCount: 1, clean: false, operationInProgress: "merge" }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    const files = await screen.findByRole("navigation", { name: "Changed files" });
    expect(within(files).getByText("merge.ts")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("A merge is in progress");
  });

  it.each(["merge", "rebase"] as const)(
    "offers no commit, no new branch and no branch switch while a %s is in progress",
    async (operation) => {
      const client = makeClient({
        getStatus: vi.fn(async () =>
          makeStatus({ ...makeStatusRich(true), branch: "main", operationInProgress: operation }),
        ),
        getSummary: vi.fn(async () =>
          makeSummary({ conflictedCount: 0, clean: false, operationInProgress: operation }),
        ),
      });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);

      await screen.findByRole("navigation", { name: "Changed files" });
      expect(await screen.findByRole("button", { name: "New branch" })).toBeDisabled();
      expect(screen.getByRole("button", { name: /^Branch:/ })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Create branch first" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Commit/ })).toBeDisabled();
      expect(screen.getByRole("alert")).toHaveTextContent(/Finish it or abort it in a terminal/u);
      expect(client.branchSwitch).not.toHaveBeenCalled();
    },
  );

  it("passes no detached commit to the branch dialog while an operation is in progress", async () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const detached = { detached: true, branch: undefined, headCommit: commit } as const;
    const client = makeClient({
      getStatus: vi.fn(async () =>
        makeStatus({ ...makeStatusWithChanges(), ...detached, operationInProgress: "rebase" }),
      ),
      getSummary: vi.fn(async () => makeSummary({ ...detached, operationInProgress: "rebase" })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("A rebase is in progress");
    expect(screen.queryByText(/Create a branch here/u)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New branch" })).toBeDisabled();
  });

  it("lists the work on a detached HEAD so a branch can keep it", async () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const detached = { detached: true, branch: undefined, headCommit: commit } as const;
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatus({ ...makeStatusWithChanges(), ...detached })),
      getSummary: vi.fn(async () => makeSummary(detached)),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    const files = await screen.findByRole("navigation", { name: "Changed files" });
    expect(within(files).getByText("README.md")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Detached HEAD at 0123456");
  });
});

describe("GitClientWindow — Changes/History tabs", () => {
  it("renders a tablist with Changes and History tabs, Changes aria-selected initially", async () => {
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    const tablist = await screen.findByRole("tablist");
    expect(tablist).toBeInTheDocument();

    const changesTab = within(tablist).getByRole("tab", { name: "Changes" });
    const historyTab = within(tablist).getByRole("tab", { name: "History" });

    expect(changesTab).toHaveAttribute("aria-selected", "true");
    expect(historyTab).toHaveAttribute("aria-selected", "false");
  });

  it("clicking History tab makes it aria-selected and deselects Changes", async () => {
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    const tablist = await screen.findByRole("tablist");

    await user.click(within(tablist).getByRole("tab", { name: "History" }));

    expect(within(tablist).getByRole("tab", { name: "History" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(within(tablist).getByRole("tab", { name: "Changes" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
  });

  // The server already reports `truncated` for a capped history read (and the Changes and Diff panes
  // both label their own truncation); History dropped the label, so the list silently claimed to be
  // the whole history.
  it("labels a truncated commit history instead of presenting it as complete", async () => {
    const user = userEvent.setup();
    const client = makeClient({ getHistory: vi.fn(async () => makeHistory({ truncated: true })) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("tab", { name: "History" }));
    await waitFor(() => expect(client.getHistory).toHaveBeenCalled());

    expect(await screen.findByText(/truncated/i)).toBeInTheDocument();
  });

  it("does not label an untruncated commit history", async () => {
    const user = userEvent.setup();
    const client = makeClient({ getHistory: vi.fn(async () => makeHistory()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("tab", { name: "History" }));
    await waitFor(() => expect(client.getHistory).toHaveBeenCalled());

    expect(screen.queryByText(/truncated/i)).not.toBeInTheDocument();
  });

  it("loads the 51st commit with a deterministic 50-entry cursor and exposes the end state", async () => {
    const user = userEvent.setup();
    const getHistory = vi.fn<GitClientSeam["getHistory"]>(async ({ skip = 0 }) =>
      skip === 0 ? makeHistoryPage(0, 50) : makeHistoryPage(50, 1, { truncated: false }),
    );
    const client = makeClient({ getHistory });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("tab", { name: "History" }));
    await user.click(await screen.findByRole("button", { name: "Load more commits" }));

    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Commit history" })).getAllByRole("button"),
      ).toHaveLength(51),
    );
    expect(getHistory).toHaveBeenNthCalledWith(1, { root: REPO_A.path, limit: 50, skip: 0 });
    expect(getHistory).toHaveBeenNthCalledWith(2, { root: REPO_A.path, limit: 50, skip: 50 });
    expect(screen.getByRole("status", { name: "History pagination status" })).toHaveTextContent(
      "End of history. Commits loaded: 51.",
    );
    expect(screen.queryByRole("button", { name: "Load more commits" })).not.toBeInTheDocument();
  });

  it("appends multiple pages in order, deduplicates overlap, and advances by the raw page size", async () => {
    const user = userEvent.setup();
    const getHistory = vi.fn<GitClientSeam["getHistory"]>(async ({ skip = 0 }) => {
      if (skip === 0) return makeHistoryPage(0, 50);
      if (skip === 50) {
        return makeHistory({
          entries: [makeHistoryEntry(49), makeHistoryEntry(50)],
          skip: 50,
          truncated: true,
        });
      }
      return makeHistoryPage(51, 1, { skip: 52, truncated: false });
    });
    const client = makeClient({ getHistory });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("tab", { name: "History" }));
    await user.click(await screen.findByRole("button", { name: "Load more commits" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Commit history" })).getAllByRole("button"),
      ).toHaveLength(51),
    );
    await user.click(screen.getByRole("button", { name: "Load more commits" }));

    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Commit history" })).getAllByRole("button"),
      ).toHaveLength(52),
    );
    expect(getHistory).toHaveBeenNthCalledWith(3, { root: REPO_A.path, limit: 50, skip: 52 });
    expect(
      within(screen.getByRole("list", { name: "Commit history" }))
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(
      Array.from({ length: 52 }, (_entry, index) =>
        expect.stringContaining(`commit ${index.toString()}`),
      ),
    );
  });

  it("discards an in-flight page when the repository changes", async (): Promise<void> => {
    const user = userEvent.setup();
    let resolveStalePage!: (value: GitHistoryResponse) => void;
    const stalePage = new Promise<GitHistoryResponse>((resolve): void => {
      resolveStalePage = resolve;
    });
    const getHistory = vi.fn<GitClientSeam["getHistory"]>(({ root, skip = 0 }) => {
      if (root === REPO_A.path && skip === 0) return Promise.resolve(makeHistoryPage(0, 50));
      if (root === REPO_A.path) return stalePage;
      return Promise.resolve(
        makeHistoryPage(500, 1, { root: REPO_B.path, skip: 0, truncated: false }),
      );
    });
    const client = makeClient({ getHistory });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("tab", { name: "History" }));
    await user.click(await screen.findByRole("button", { name: "Load more commits" }));
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(await screen.findByRole("option", { name: /^beta/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /commit 500/ })).toBeInTheDocument(),
    );

    await act(async () => {
      resolveStalePage(makeHistoryPage(100, 1, { skip: 50, truncated: false }));
      await stalePage;
    });
    await waitFor(() =>
      expect(getHistory).toHaveBeenCalledWith({ root: REPO_B.path, limit: 50, skip: 0 }),
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Commit history" })).getAllByRole("button"),
      ).toHaveLength(1),
    );
    expect(screen.queryByText("commit 100")).not.toBeInTheDocument();
  });

  it("keeps loaded commits and retries the same cursor without exposing the failure body", async () => {
    const user = userEvent.setup();
    let loadMoreAttempts = 0;
    const getHistory = vi.fn<GitClientSeam["getHistory"]>(async ({ skip = 0 }) => {
      if (skip === 0) return makeHistoryPage(0, 50);
      loadMoreAttempts += 1;
      if (loadMoreAttempts === 1) throw new Error("private provider response body");
      return makeHistoryPage(50, 1, { truncated: false });
    });
    const client = makeClient({ getHistory });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("tab", { name: "History" }));
    await user.click(await screen.findByRole("button", { name: "Load more commits" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load more commits.");
    expect(screen.queryByText(/private provider response body/i)).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("list", { name: "Commit history" })).getAllByRole("button"),
    ).toHaveLength(50);
    await user.click(screen.getByRole("button", { name: "Retry loading commits" }));

    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "Commit history" })).getAllByRole("button"),
      ).toHaveLength(51),
    );
    // The third call is a retry: the same page, with the retry's own id.
    expect(getHistory).toHaveBeenNthCalledWith(
      3,
      { root: REPO_A.path, limit: 50, skip: 50 },
      { correlationId: expect.any(String) },
    );
    expect(screen.getByRole("status", { name: "History pagination status" })).toHaveTextContent(
      "End of history. Commits loaded: 51.",
    );
  });

  // #3650: the server clamps `skip` to a bounded ceiling (gitRepositoryReads.ts HISTORY_SKIP_MAX)
  // but still reports `truncated: true` for a full page — a clamped response's OWN `skip` is less
  // than what was requested, and that mismatch is the only signal that this is the same bounded
  // final page rather than genuinely new one. Load more must stop instead of repeating the
  // identical request forever.
  it("stops Load more once the server reports it clamped the requested skip to its bounded ceiling", async () => {
    const user = userEvent.setup();
    const getHistory = vi.fn<GitClientSeam["getHistory"]>(async ({ skip = 0 }) => {
      if (skip === 0) return makeHistoryPage(0, 50);
      return makeHistoryPage(10, 50);
    });
    const client = makeClient({ getHistory });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("tab", { name: "History" }));
    await user.click(await screen.findByRole("button", { name: "Load more commits" }));

    await waitFor(() => expect(getHistory).toHaveBeenCalledTimes(2));
    expect(getHistory).toHaveBeenNthCalledWith(2, { root: REPO_A.path, limit: 50, skip: 50 });
    expect(
      await screen.findByText(
        "Reached the bounded history limit. Earlier commits are not available here.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Load more commits|Retry loading commits/ }),
    ).not.toBeInTheDocument();

    // Nothing left can trigger a third, identical request merely from time passing.
    expect(getHistory).toHaveBeenCalledTimes(2);
  });

  it("ArrowRight on Changes tab moves focus and selection to History", async () => {
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    const changesTab = await screen.findByRole("tab", { name: "Changes" });
    changesTab.focus();
    fireEvent.keyDown(changesTab, { key: "ArrowRight" });

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "History" })).toHaveAttribute("aria-selected", "true"),
    );
  });

  it("ArrowLeft on History tab wraps back to Changes", async () => {
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);

    // Navigate to History first
    await user.click(await screen.findByRole("tab", { name: "History" }));
    const historyTab = screen.getByRole("tab", { name: "History" });
    historyTab.focus();
    fireEvent.keyDown(historyTab, { key: "ArrowLeft" });

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "true"),
    );
  });

  it("Home key on History tab moves to Changes", async () => {
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);

    await user.click(await screen.findByRole("tab", { name: "History" }));
    const historyTab = screen.getByRole("tab", { name: "History" });
    historyTab.focus();
    fireEvent.keyDown(historyTab, { key: "Home" });

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "true"),
    );
  });

  it("End key on Changes tab moves to History", async () => {
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    const changesTab = await screen.findByRole("tab", { name: "Changes" });
    changesTab.focus();
    fireEvent.keyDown(changesTab, { key: "End" });

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "History" })).toHaveAttribute("aria-selected", "true"),
    );
  });
});

describe("GitClientWindow — empty / loading / error states", () => {
  it("shows the connect panel when no repo is selected (no status, no changes)", () => {
    render(<GitClientWindow client={makeClient()} />);
    // Before any selection the body shows the Connect panel rather than the two-column view.
    expect(screen.getByText("No repository connected")).toBeInTheDocument();
    expect(screen.getByText(/Connect a folder or repository/i)).toBeInTheDocument();
  });

  it("shows a loading state while status is pending after repo selection", async () => {
    let resolveStatus!: (v: GitRepositoryStatusResponse) => void;
    const pendingStatus = new Promise<GitRepositoryStatusResponse>((res) => {
      resolveStatus = res;
    });
    const client = makeClient({ getStatus: vi.fn(() => pendingStatus) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    // listBranches resolves quickly; status is still pending
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    expect(await screen.findByText(/Loading changes/i)).toBeInTheDocument();

    act(() => resolveStatus(makeStatus()));
  });

  it("shows an error state when getStatus rejects", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => {
        throw new Error("Status fetch failed");
      }),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Status fetch failed");
  });

  // #3653: a transient status-read failure disabled Changes/Commit with no way back — the read
  // was rescheduled only by an unrelated mutation or repository change, never by the user simply
  // retrying once the outage ended.
  it("retries a failed status read from its error state", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    const getStatus = vi.fn<GitClientSeam["getStatus"]>(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("Status fetch failed");
      return makeStatus({ clean: true });
    });
    const client = makeClient({ getStatus });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Status fetch failed");

    await user.click(screen.getByRole("button", { name: /^Retry/ }));

    expect(await screen.findByText("No changes")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // PR #3625 review: a manual Retry records how it settled — failed again, with the rejection's
  // closed error kind, or recovered — so the log tells a manual attempt from a background refresh.
  it("records a status retry that fails again and one that recovers", async () => {
    const settlements = captureRetrySettlements();
    const user = userEvent.setup();
    let attempt = 0;
    const getStatus = vi.fn<GitClientSeam["getStatus"]>(async () => {
      attempt += 1;
      if (attempt <= 2) throw new Error("Status fetch failed");
      return makeStatus({ clean: true });
    });
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Status fetch failed");
    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await waitFor(() => expect(settlements()).toHaveLength(1));
    await user.click(await screen.findByRole("button", { name: /^Retry/ }));

    expect(await screen.findByText("No changes")).toBeInTheDocument();
    // PR #3625 review: each settlement now carries the correlation id its own attempt line minted
    // (proven joinable directly in the "joins a retry attempt..." test below), and a rejected retry
    // additionally carries body-free error evidence — never the rejection's message.
    expect(settlements()).toEqual([
      {
        kind: "other",
        correlationId: expect.any(String),
        gitClientOperation: { operation: "status-read", outcome: "retry-failed" },
        errorKind: "unknown",
        errorEvidence: { errorClass: "Error", frames: [], causeChain: [] },
      },
      {
        kind: "other",
        correlationId: expect.any(String),
        gitClientOperation: { operation: "status-read", outcome: "retry-recovered" },
      },
    ]);
  });

  // PR #3625 review: a manual retry mints its own correlation id and reports an attempt line before
  // the request even starts; its settlement (recovered here) reuses the SAME id, so the pair is
  // reconstructable as one timeline regardless of which server request the retry itself carried.
  it.each(["rejected", "unavailable"] as const)(
    "records one automatic read failure (%s)",
    async (kind) => {
      const reports: ClientDiagnosticMeta[] = [];
      setClientDiagnosticWriter((message, meta) => {
        if (message === "git-client: automatic status-read failed" && meta !== undefined)
          reports.push(meta);
      });
      const getStatus = vi.fn<GitClientSeam["getStatus"]>(async () => {
        if (kind === "rejected") throw new Error("private-repository");
        return makeStatus({ available: false, state: "unavailable", reason: "git-error" });
      });
      render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);
      await screen.findByRole("alert");
      expect(reports).toEqual([
        expect.objectContaining({
          errorKind: expect.any(String),
          correlationId: expect.any(String),
        }),
      ]);
      expect(reports[0]?.correlationId).toBe(getStatus.mock.calls[0]?.[1]?.correlationId);
      expect(JSON.stringify(reports)).not.toContain("private-repository");
      expect(reports[0]?.gitRetryAttemptReport).toBeUndefined();
    },
  );

  it("joins a retry attempt to its recovered settlement under one correlation id", async () => {
    const attempts: { operation: string; correlationId: string }[] = [];
    const settlements: { correlationId?: string | undefined; gitClientOperation?: unknown }[] = [];
    setClientDiagnosticWriter((_message, meta) => {
      if (meta?.gitRetryAttemptReport !== undefined) attempts.push(meta.gitRetryAttemptReport);
      if (meta?.gitClientOperation !== undefined) {
        settlements.push({
          correlationId: meta.correlationId,
          gitClientOperation: meta.gitClientOperation,
        });
      }
    });
    const user = userEvent.setup();
    let attempt = 0;
    const listBranches = vi.fn<GitClientSeam["listBranches"]>(async () => {
      attempt += 1;
      return attempt === 1
        ? makeBranchList({
            available: false,
            state: "unavailable",
            reason: "git-error",
            branches: [],
          })
        : makeBranchList();
    });
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ listBranches })} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load branches.");
    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await screen.findByRole("button", { name: "Branch: main" });

    expect(attempts).toEqual([{ operation: "branches-read", correlationId: expect.any(String) }]);
    expect(settlements).toEqual([
      {
        correlationId: attempts[0]?.correlationId,
        gitClientOperation: { operation: "branches-read", outcome: "retry-recovered" },
      },
    ]);
    // The retried request itself carries the attempt's id, joining the server's lines for it.
    expect(listBranches).toHaveBeenLastCalledWith(REPO_A.path, {
      correlationId: attempts[0]?.correlationId,
      signal: expect.any(AbortSignal),
    });
  });

  // PR #3625 review: if a session redemption or a mutation's revision bump starts a NEWER read
  // before a manual retry's own response arrives, both settlement callbacks used to return before
  // `reportReadRetry` — this call had no attempt line at all, so the log could not reconstruct that
  // the operator retried or why its result was discarded. The newer read's own settlement must not
  // itself report anything: only the superseded retry does.
  it("reports a superseded retry when a newer read lands before the retry settles", async () => {
    const settlements = captureRetrySettlements();
    let resolveRetry!: (value: GitRepositoryStatusResponse) => void;
    let call = 0;
    const getStatus = vi.fn<GitClientSeam["getStatus"]>(async () => {
      call += 1;
      if (call === 1) throw new Error("Status fetch failed");
      if (call === 2) {
        return new Promise<GitRepositoryStatusResponse>((resolve) => {
          resolveRetry = resolve;
        });
      }
      return makeStatus({ clean: true });
    });
    const client = makeClient({ getStatus });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Status fetch failed");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));

    // A newer automatic read (a repository-state invalidation) supersedes the still-pending retry.
    await act(async () => {
      notifyGitRepositoryStateInvalidated(REPO_A.path);
    });
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(3));
    expect(await screen.findByText("No changes")).toBeInTheDocument();
    expect(settlements()).toHaveLength(0);

    // The stale retry finally settles — reported as superseded, never silently dropped.
    await act(async () => {
      resolveRetry(makeStatus({ clean: true }));
    });

    expect(settlements()).toEqual([
      {
        kind: "other",
        correlationId: expect.any(String),
        gitClientOperation: { operation: "status-read", outcome: "retry-superseded" },
      },
    ]);
  });

  // A newer read aborts the older read's request, so a superseded manual retry rejects with an
  // AbortError: that is the supersession itself, reported as such and never as a failed retry.
  it("reports a retry that a newer read aborted as superseded, not as a failed retry", async () => {
    const settlements = captureRetrySettlements();
    let call = 0;
    const getStatus = vi.fn<GitClientSeam["getStatus"]>(async (_path, options) => {
      call += 1;
      if (call === 1) throw new Error("Status fetch failed");
      if (call === 2) {
        return new Promise<GitRepositoryStatusResponse>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Cancelled", "AbortError"));
          });
        });
      }
      return makeStatus({ clean: true });
    });
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Status fetch failed");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
    await act(async () => {
      notifyGitRepositoryStateInvalidated(REPO_A.path);
    });
    expect(await screen.findByText("No changes")).toBeInTheDocument();

    expect(settlements()).toEqual([
      {
        kind: "other",
        correlationId: expect.any(String),
        gitClientOperation: { operation: "status-read", outcome: "retry-superseded" },
      },
    ]);
  });

  // PR #3625 review: a superseded retry whose request rejects keeps its failure evidence. The newer
  // read still owns the window; the rejected request reports as a failed retry under the attempt's
  // own id, with its closed kind and body-free evidence, because it reached no server line.
  it("reports a superseded retry whose request rejected as a failed retry with its evidence", async () => {
    const metas: (ClientDiagnosticMeta | undefined)[] = [];
    setClientDiagnosticWriter((_message, meta) => metas.push(meta));
    let rejectRetry!: (reason: unknown) => void;
    let call = 0;
    const getStatus = vi.fn<GitClientSeam["getStatus"]>(async () => {
      call += 1;
      if (call === 1) throw new Error("Status fetch failed");
      if (call === 2) {
        return new Promise<GitRepositoryStatusResponse>((_resolve, reject) => {
          rejectRetry = reject;
        });
      }
      return makeStatus({ clean: true });
    });
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus })} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Status fetch failed");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
    await act(async () => {
      notifyGitRepositoryStateInvalidated(REPO_A.path);
    });
    expect(await screen.findByText("No changes")).toBeInTheDocument();

    await act(async () => {
      rejectRetry(new TypeError("Failed to fetch"));
    });

    const attempt = metas.find((meta) => meta?.gitRetryAttemptReport !== undefined);
    const settlements = metas.filter((meta) => meta?.gitClientOperation !== undefined);
    expect(settlements).toEqual([
      expect.objectContaining({
        correlationId: attempt?.gitRetryAttemptReport?.correlationId,
        errorKind: expect.any(String),
        errorEvidence: expect.objectContaining({ errorClass: expect.any(String) }),
        gitClientOperation: { operation: "status-read", outcome: "retry-failed" },
      }),
    ]);
    expect(screen.getByText("No changes")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows no-changes empty state when status is clean", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatus({ clean: true })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByText("No changes")).toBeInTheDocument();
  });

  // AC (Issue #1576): "Empty repository and no-repository states guide users to clone or
  // open a local repository." The no-repository state must surface guidance plus the
  // add-repository affordance rather than an empty void.
  it("shows the no-repository empty state guiding users to add a repository", async () => {
    const client = makeClient({
      listRepositories: vi.fn(async () => ({ projects: [] })),
    });
    render(<GitClientWindow client={client} />);

    await waitFor(() => expect(client.listRepositories).toHaveBeenCalled());
    expect(
      await screen.findByText("No repositories yet. Connect or clone one to get started."),
    ).toBeInTheDocument();
    // The connect affordances stay reachable from the empty list.
    expect(screen.getByRole("button", { name: "Connect repository" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clone from URL" })).toBeInTheDocument();
  });

  // AC (Issue #1576): the empty repository state (initialized repo with zero commits) must
  // explain how to start history instead of rendering an empty commit listbox.
  it("shows the no-commits history empty state for an initialized repository", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getHistory: vi.fn(async () => makeHistory({ entries: [] })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());

    await user.click(screen.getByRole("tab", { name: "History" }));
    await waitFor(() => expect(client.getHistory).toHaveBeenCalled());

    expect(
      await screen.findByText("No commits yet. Make a commit to start history."),
    ).toBeInTheDocument();
    // An empty history must not render the commit list.
    expect(screen.queryByRole("list", { name: "Commit history" })).not.toBeInTheDocument();
  });
});

describe("GitClientWindow — changed-files list and diff selection", () => {
  it("renders changed files with single-char glyphs from status", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusWithChanges()),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    // "M" glyph for staged file, "M" for worktree-only file
    expect(await screen.findByText("index.ts")).toBeInTheDocument();
    expect(screen.getByText("README.md")).toBeInTheDocument();
  });

  it("selecting a changed file triggers the structured diff read with root and path", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusWithChanges()),
      getStructuredDiff: vi.fn(async () => makeStructuredDiffResponse("", "staged")),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByText("index.ts")).toBeInTheDocument();
    fireEvent.click(screen.getByText("index.ts").closest("button")!);

    // src/index.ts is staged-only, so the pane defaults its scope to "staged".
    await waitFor(() =>
      expect(client.getStructuredDiff).toHaveBeenCalledWith({
        root: REPO_A.path,
        path: "src/index.ts",
        scope: "staged",
      }),
    );
  });

  it("renders every file section of a multi-file diff (no silent truncation)", async () => {
    // A single diff payload can describe more than one file. The pane must render all of
    // them, not just the first — otherwise additional files are silently dropped.
    const multiFileDiff = [
      "diff --git a/src/first.ts b/src/first.ts",
      "--- a/src/first.ts",
      "+++ b/src/first.ts",
      "@@ -1,1 +1,1 @@",
      "-const a = 1;",
      "+const a = 2;",
      "diff --git a/src/second.ts b/src/second.ts",
      "--- a/src/second.ts",
      "+++ b/src/second.ts",
      "@@ -1,1 +1,1 @@",
      "-const b = 1;",
      "+const b = 2;",
      "",
    ].join("\n");
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusWithChanges()),
      getStructuredDiff: vi.fn(async () => makeStructuredDiffResponse(multiFileDiff, "staged")),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByText("index.ts")).toBeInTheDocument();
    fireEvent.click(screen.getByText("index.ts").closest("button")!);

    // Both file headings from the diff must be present — the second file is the regression guard.
    expect(await screen.findByText("src/first.ts")).toBeInTheDocument();
    expect(screen.getByText("src/second.ts")).toBeInTheDocument();
  });

  it("shows a clicked change in the diff", async () => {
    const structured = [
      "diff --git a/src/index.ts b/src/index.ts",
      "--- a/src/index.ts",
      "+++ b/src/index.ts",
      "@@ -12,1 +12,1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusWithChanges()),
      getStructuredDiff: vi.fn(async () => makeStructuredDiffResponse(structured, "staged")),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    fireEvent.click((await screen.findByText("index.ts")).closest("button")!);

    await waitFor(() =>
      expect(client.getStructuredDiff).toHaveBeenCalledWith({
        root: REPO_A.path,
        path: "src/index.ts",
        scope: "staged",
      }),
    );
  });

  it("opens a clicked change in the editor at its first changed line", async () => {
    const onOpenEditorFile = vi.fn();
    const structured = [
      "diff --git a/src/index.ts b/src/index.ts",
      "--- a/src/index.ts",
      "+++ b/src/index.ts",
      "@@ -12,1 +12,1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusWithChanges()),
      getStructuredDiff: vi.fn(async () => makeStructuredDiffResponse(structured, "staged")),
    });
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        client={client}
        onOpenEditorFile={onOpenEditorFile}
      />,
    );

    fireEvent.click((await screen.findByText("index.ts")).closest("button")!);

    await waitFor(() =>
      expect(onOpenEditorFile).toHaveBeenCalledWith({
        root: REPO_A.path,
        path: "src/index.ts",
        lineStart: 12,
        lineEnd: 12,
      }),
    );
  });

  it("focuses an editor-originated path without bouncing back to the editor", async () => {
    const onOpenEditorFile = vi.fn();
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusWithChanges()),
    });
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        initialPath="README.md"
        client={client}
        onOpenEditorFile={onOpenEditorFile}
      />,
    );

    await waitFor(() =>
      expect(client.getStructuredDiff).toHaveBeenCalledWith({
        root: REPO_A.path,
        path: "README.md",
        scope: "unstaged",
      }),
    );
    expect(onOpenEditorFile).not.toHaveBeenCalled();
  });
});

describe("GitClientWindow — internal commit landing", () => {
  it("preserves the requested commit and page cursor across Git history timeouts", async () => {
    const user = userEvent.setup();
    const timeout = makeHistory({
      available: false,
      state: "unavailable",
      reason: "timeout",
      entries: [],
    });
    const getHistory = vi
      .fn<GitClientSeam["getHistory"]>()
      .mockResolvedValueOnce(timeout)
      .mockResolvedValueOnce(makeHistory({ truncated: true }))
      .mockResolvedValueOnce(timeout)
      .mockResolvedValueOnce(makeHistoryPage(2, 1, { skip: 2, truncated: false }));
    render(
      <GitClientWindow
        projectId={REPO_A.path}
        initialCommit={"b".repeat(40)}
        client={makeClient({ getHistory })}
      />,
    );
    const message = "Git took too long, so Keiko stopped.";
    expect((await screen.findByText(message)).closest('output, [role="status"]')).not.toBeNull();
    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    expect(await screen.findByRole("heading", { name: "fix: repair sync" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Load more commits" }));
    expect((await screen.findByText(message)).closest('output, [role="status"]')).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Retry loading commits" }));
    expect(getHistory.mock.calls[3]).toEqual([
      ...(getHistory.mock.calls[2] ?? []),
      { correlationId: expect.any(String) },
    ]);
    expect(screen.getByRole("heading", { name: "fix: repair sync" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /commit 2/ })).toBeInTheDocument();
  });

  it("selects a validated blame commit in bounded history", async () => {
    const client = makeClient({ getHistory: vi.fn(async () => makeHistory()) });
    render(
      <GitClientWindow projectId={REPO_A.path} initialCommit={"b".repeat(40)} client={client} />,
    );

    expect(await screen.findByRole("heading", { name: "fix: repair sync" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "History" })).toHaveAttribute("aria-selected", "true");
  });

  it("fails closed when a validated commit is outside bounded history", async () => {
    const client = makeClient({ getHistory: vi.fn(async () => makeHistory()) });
    render(
      <GitClientWindow projectId={REPO_A.path} initialCommit={"c".repeat(40)} client={client} />,
    );

    expect(
      await screen.findByText("The requested commit is not available in bounded history."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "feat: add history" })).not.toBeInTheDocument();
  });
});

describe("GitClientWindow — required visible / absent words", () => {
  // The contract (§7 / EV2/EV4) requires each of these words to appear in visible rendered text
  // or accessible names. We assert them via the most reliable queries available for each word:
  // getByText (exact substring match in rendered node text) or getByRole/getByLabelText where
  // textContent concatenation makes word-boundary regexes unreliable.

  it("renders 'Git' as the card's accessible heading", () => {
    render(<GitClientWindow client={makeClient()} />);
    // The Git window labels itself "Git" (the visible "Git" title is workspace chrome).
    expect(screen.getByRole("heading", { name: "Git" })).toBeInTheDocument();
  });

  it("renders 'Repository' as the combobox label in the toolbar", async () => {
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    // KeikoSelect renders with aria-label="Repository"
    expect(await screen.findByRole("combobox", { name: "Repository" })).toBeInTheDocument();
  });

  it("renders 'Changes' as a visible tab label", async () => {
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    expect(await screen.findByRole("tab", { name: "Changes" })).toBeInTheDocument();
  });

  it("renders 'History' as a visible tab label", async () => {
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    expect(await screen.findByRole("tab", { name: "History" })).toBeInTheDocument();
  });

  it("renders 'Branch' as the branch combobox label in the toolbar", async () => {
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    expect(await screen.findByRole("button", { name: "Branch: main" })).toBeInTheDocument();
  });

  it("renders 'Sync' in the status pill", async () => {
    const client = makeClient();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.getStatus).toHaveBeenCalled());
    // Sync status pill text always starts with "Sync"
    expect(screen.getByLabelText(/^Sync/)).toBeInTheDocument();
  });

  it("renders 'Pull Request' as a visible button", async () => {
    render(
      <GitClientWindow projectId={REPO_A.path} client={makeClient()} onOpenEditor={vi.fn()} />,
    );
    expect(await screen.findByRole("button", { name: /Create pull request/i })).toBeInTheDocument();
  });

  it("renders 'Merge' as a visible button", async () => {
    render(
      <GitClientWindow projectId={REPO_A.path} client={makeClient()} onOpenEditor={vi.fn()} />,
    );
    expect(await screen.findByRole("button", { name: /Merge/ })).toBeInTheDocument();
  });

  it("renders 'Commit' as visible text in the composer", async () => {
    // "Commit" is required visible vocabulary per contract §7. The commit button reads
    // "Commit to <branch>" — asserting it directly keeps the requirement mutation-robust.
    render(<GitClientWindow projectId={REPO_A.path} client={makeClient()} />);
    expect(await screen.findByRole("button", { name: /^Commit/ })).toBeInTheDocument();
  });

  it("never renders forbidden governance / delivery vocabulary in visible text", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusWithChanges()),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} onOpenEditor={vi.fn()} />);
    await waitFor(() => expect(client.listRepositories).toHaveBeenCalled());

    const body = document.body.textContent ?? "";

    expect(body).not.toMatch(/\bGovernance\b/);
    expect(body).not.toMatch(/Governed Git/);
    expect(body).not.toMatch(/Delivery path/);
  });
});

function makeUnmergedStatus(mixed = false): GitRepositoryStatusResponse {
  const ordinaryChanges = mixed
    ? [
        change("ready.txt", { indexStatus: "M", staged: true }),
        change("unstaged.txt", { worktreeStatus: "M", unstaged: true }),
      ]
    : [];
  return makeStatus({
    clean: false,
    stagedCount: mixed ? 2 : 1,
    unstagedCount: mixed ? 2 : 1,
    conflictedCount: 1,
    changes: [
      change("conflicted.txt", {
        indexStatus: "U",
        worktreeStatus: "U",
        staged: true,
        unstaged: true,
        conflicted: true,
      }),
      ...ordinaryChanges,
    ],
  });
}

describe("GitClientWindow — unresolved conflict controls (#4445)", () => {
  it.each([
    ["git-error", "Could not read the sync state.", "alert"],
    ["timeout", "Git took too long, so Keiko stopped.", "status"],
  ] as const)(
    "keeps conflict guidance separate from a %s summary",
    async (reason, message, role) => {
      const client = makeClient({
        getStatus: vi.fn(async () => makeUnmergedStatus(true)),
        getSummary: vi.fn(async () =>
          makeSummary({ available: false, state: "unavailable", reason }),
        ),
      });
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);
      const sync = await screen.findByRole("button", { name: "Run sync: Resolve conflicts" });
      expect(sync).toBeDisabled();
      expect(await screen.findByText(message)).toHaveRole(role);
      const guidance = document.getElementById(sync.getAttribute("aria-describedby") ?? "");
      expect(guidance).toHaveRole("status");
      await userEvent.click(screen.getByRole("button", { name: /^Retry: /u }));
      await waitFor(() => expect(client.getSummary).toHaveBeenCalledTimes(2));
      expect(client.syncPreview).not.toHaveBeenCalled();
      expect(client.syncExecute).not.toHaveBeenCalled();
    },
  );

  it("blocks sync when the current status conflicts with an older clean summary", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeUnmergedStatus(true)),
      getSummary: vi.fn(async () => makeSummary({ behind: 2 })),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await screen.findByRole("button", { name: "conflicted.txt, conflicted" });
    const sync = await screen.findByRole("button", { name: "Run sync: Resolve conflicts" });
    expect(sync).toBeDisabled();
    await user.click(sync);
    expect(client.syncPreview).not.toHaveBeenCalled();
    expect(client.syncExecute).not.toHaveBeenCalled();
  });

  it("keeps the human draft when generation settles after a conflicted re-pair", async () => {
    let status = makeStatusRich();
    let resolveDraft!: (response: GitDeliveryCommitDraftResponse) => void;
    const pending = new Promise<GitDeliveryCommitDraftResponse>((resolve) => {
      resolveDraft = resolve;
    });
    const commitDraft = vi.fn<GitClientSeam["commitDraft"]>(() => pending);
    const client = makeClient({
      getStatus: vi.fn(async () => status),
      commitDraft,
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await screen.findByText("index.ts");
    await user.type(screen.getByLabelText("Summary"), "fix: keep the human draft");
    await user.click(screen.getByRole("button", { name: "Generate with Keiko" }));
    expect(client.commitDraft).toHaveBeenCalledTimes(1);

    status = makeUnmergedStatus(true);
    await act(async () => {
      await redeemCodingAppSessionPairingNavigation(REPAIR_SEAMS);
    });
    await screen.findByRole("button", { name: "conflicted.txt, conflicted" });
    await act(async () => resolveDraft(makeCommitDraft("fix: obsolete generated draft")));
    expect(screen.getByLabelText("Summary")).toHaveValue("fix: keep the human draft");
    expect(commitDraft.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(
      screen.getByText("The staged changes changed. Generate a draft for the current selection."),
    ).toBeVisible();
  });

  it("requires a fresh preview after the conflict clears across two re-pairs", async () => {
    const summary = "fix: retain the prepared draft";
    let status = makeStatusRich();
    let resolvePreview!: (response: GitDeliveryCommitPreviewResponse) => void;
    const pending = new Promise<GitDeliveryCommitPreviewResponse>((resolve) => {
      resolvePreview = resolve;
    });
    const client = makeClient({
      getStatus: vi.fn(async () => status),
      commitPreview: vi.fn(async ({ messageDraft }) =>
        messageDraft === summary ? pending : makeCommitPreview(),
      ),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await screen.findByText("index.ts");
    await user.type(screen.getByLabelText("Summary"), summary);
    await waitFor(() =>
      expect(client.commitPreview).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        messageDraft: summary,
      }),
    );
    status = makeUnmergedStatus(true);
    await act(async () => {
      await redeemCodingAppSessionPairingNavigation(REPAIR_SEAMS);
    });
    await screen.findByRole("button", { name: "conflicted.txt, conflicted" });

    // Only the preview debounce belongs to this clock. jsdom may already have
    // pending animation frames for focus restoration from another dialog.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      status = makeStatusRich();
      await act(async () => {
        await redeemCodingAppSessionPairingNavigation(REPAIR_SEAMS);
      });
      expect(screen.queryByRole("button", { name: "conflicted.txt, conflicted" })).toBeNull();
      await act(async () => resolvePreview(makeCommitPreview()));
      expect(screen.getByLabelText("Summary")).toHaveValue(summary);
      expect(screen.getByRole("button", { name: /^Commit to/u })).toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "blocks all staging while preserving inspection (mixed: %s)",
    async (mixed) => {
      const client = makeClient({ getStatus: vi.fn(async () => makeUnmergedStatus(mixed)) });
      const user = userEvent.setup();
      render(<GitClientWindow projectId={REPO_A.path} client={client} />);
      const conflict = await screen.findByRole("button", { name: "conflicted.txt, conflicted" });
      const conflictToggle = screen.getByRole("checkbox", { name: /conflicted.txt/u });
      expect(conflictToggle).not.toBeChecked();
      expect(conflictToggle).toBeDisabled();
      for (const toggle of screen.getAllByRole("checkbox")) expect(toggle).toBeDisabled();
      expect(screen.getByRole("button", { name: "Stage all" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Unstage all" })).toBeDisabled();
      expect(screen.queryByText("2 staged")).toBeNull();
      if (mixed) {
        expect(screen.getByText("1 staged")).toBeVisible();
        expect(screen.getByRole("checkbox", { name: "Unstage ready.txt" })).toBeChecked();
      } else expect(screen.queryByText("1 staged")).toBeNull();
      await user.click(conflictToggle);
      await user.click(screen.getByRole("button", { name: "Stage all" }));
      await user.click(screen.getByRole("button", { name: "Unstage all" }));
      await user.click(conflict);
      expect(client.stage).not.toHaveBeenCalled();
      expect(client.unstage).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(client.getStructuredDiff).toHaveBeenCalledWith({
          root: REPO_A.path,
          path: "conflicted.txt",
          scope: "unstaged",
        }),
      );
    },
  );

  it("keeps the controlled draft and resumes preview and staging only after resolution", async () => {
    let status = makeUnmergedStatus(true);
    const client = makeClient({ getStatus: vi.fn(async () => status) });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await screen.findByRole("button", { name: "conflicted.txt, conflicted" });
    await user.type(screen.getByLabelText("Summary"), "fix: keep conflict recovery draft");
    await user.type(screen.getByLabelText("Description"), "Keep this explanation.");
    expect(screen.getByRole("button", { name: "Generate with Keiko" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^Commit to/u })).toBeDisabled();
    expect(client.commitPreview).not.toHaveBeenCalled();
    expect(client.commitDraft).not.toHaveBeenCalled();
    expect(client.commitPropose).not.toHaveBeenCalled();
    status = makeStatus({
      clean: false,
      stagedCount: 1,
      unstagedCount: 1,
      changes: [
        change("ready.txt", { indexStatus: "M", staged: true }),
        change("unstaged.txt", { worktreeStatus: "M", unstaged: true }),
      ],
    });
    act(() => notifyWorkspaceFileMutated(REPO_A.path));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "conflicted.txt, conflicted" })).toBeNull(),
    );
    expect(screen.getByLabelText("Summary")).toHaveValue("fix: keep conflict recovery draft");
    expect(screen.getByLabelText("Description")).toHaveValue("Keep this explanation.");
    expect(screen.getByRole("button", { name: "Generate with Keiko" })).toBeEnabled();
    await waitFor(() => expect(screen.getByRole("button", { name: /^Commit to/u })).toBeEnabled());
    expect(client.commitPreview).toHaveBeenCalledWith({
      projectId: REPO_A.path,
      messageDraft: "fix: keep conflict recovery draft\n\nKeep this explanation.",
    });
    await user.click(screen.getByRole("checkbox", { name: "Stage unstaged.txt" }));
    await waitFor(() =>
      expect(client.stage).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        pathspecs: ["unstaged.txt"],
        includeUntracked: false,
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Unstage ready.txt" })).toBeEnabled(),
    );
    await user.click(screen.getByRole("checkbox", { name: "Unstage ready.txt" }));
    await waitFor(() =>
      expect(client.unstage).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        pathspecs: ["ready.txt"],
      }),
    );
    expect(client.commitPropose).not.toHaveBeenCalled();
  });
});

describe("GitClientWindow — staging controls (Issue #1575)", () => {
  it("renders staged / unstaged / untracked / conflicted indicators with checkboxes", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich(true)) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    expect(await screen.findByText("index.ts")).toBeInTheDocument();
    // A staged file's checkbox is checked and reads "Unstage <path>".
    expect(screen.getByLabelText("Unstage src/index.ts")).toBeChecked();
    // An unstaged file's checkbox is unchecked and reads "Stage <path>".
    expect(screen.getByLabelText("Stage README.md")).not.toBeChecked();
    // Each row's accessible name conveys its state as words (never colour alone).
    expect(screen.getByRole("button", { name: /notes\.txt, untracked/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /merge\.ts, conflicted/ })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /partial\.ts, staged modified; worktree modified/ }),
    ).toBeInTheDocument();
  });

  it("checking an unstaged file stages it through the stage route", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Stage README.md"));

    await waitFor(() =>
      expect(client.stage).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        pathspecs: ["README.md"],
        includeUntracked: false,
      }),
    );
  });

  it("staging an untracked file passes includeUntracked: true", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("notes.txt")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Stage notes.txt"));

    await waitFor(() =>
      expect(client.stage).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        pathspecs: ["notes.txt"],
        includeUntracked: true,
      }),
    );
  });

  it("unchecking a staged file unstages it through the unstage route", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Unstage src/index.ts"));

    await waitFor(() =>
      expect(client.unstage).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        pathspecs: ["src/index.ts"],
      }),
    );
  });

  it("counts hidden Keiko files and stages only the listed project files (#5050)", async () => {
    const project = ["logs/app.log", "node_modules/project/index.js", "evidence/run.json"];
    const getStatus = vi.fn<GitClientSeam["getStatus"]>(async (_root, options) => {
      const shown = options?.hideKeikoFiles === false;
      const files = shown
        ? [...project, "node_modules/@oscharko-dev/keiko/dist/index.js"]
        : project;
      return makeStatus({
        clean: false,
        untrackedCount: files.length,
        hiddenKeikoCount: shown ? undefined : 501,
        totalChanges: files.length,
        changes: files.map((path) => change(path, { untracked: true })),
      });
    });
    const client = makeClient({ getStatus });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("Hidden Keiko files: 501")).toBeVisible();
    expect(screen.getByText("3 changes")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Stage all" }));
    await waitFor(() =>
      expect(client.stage).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        pathspecs: project,
        includeUntracked: true,
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Show Keiko files" }));
    expect(await screen.findByText("4 changes")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Stage all" }));
    await waitFor(() =>
      expect(client.stage).toHaveBeenLastCalledWith({
        projectId: REPO_A.path,
        pathspecs: [...project, "node_modules/@oscharko-dev/keiko/dist/index.js"],
        includeUntracked: true,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Hide Keiko files" }));
    expect(await screen.findByText("3 changes")).toBeVisible();
  });

  it("blocks bulk staging until the hidden view has replaced a revealed list (#5050)", async () => {
    const next = deferred<GitRepositoryStatusResponse>();
    const hidden = makeStatus({ clean: false, hiddenKeikoCount: 1, totalChanges: 0 });
    const revealed = makeStatus({
      clean: false,
      untrackedCount: 1,
      changes: [change("node_modules/@oscharko-dev/keiko/cli.js", { untracked: true })],
    });
    const client = makeClient({
      getStatus: vi
        .fn()
        .mockResolvedValueOnce(hidden)
        .mockResolvedValueOnce(revealed)
        .mockReturnValue(next.promise),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("Hidden Keiko files: 1")).toBeVisible();
    expect(screen.getByText("No other changes to show.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Stage all" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show Keiko files" }));
    fireEvent.click(await screen.findByRole("button", { name: "Hide Keiko files" }));
    const stage = screen.getByRole("button", { name: "Stage all" });
    expect(stage).toBeDisabled();
    fireEvent.click(stage);
    expect(client.stage).not.toHaveBeenCalled();
    next.resolve(hidden);
    expect(await screen.findByText("Hidden Keiko files: 1")).toBeVisible();
  });

  it("blocks a recursive Stage all pathspec while it would reach hidden files (#5050)", async () => {
    const status = makeStatus({
      clean: false,
      unstagedCount: 1,
      hiddenKeikoCount: 1,
      totalChanges: 1,
      changes: [
        change("node_modules", {
          unstaged: true,
          worktreeStatus: "D",
          containsHiddenKeikoFiles: true,
        }),
      ],
    });
    const client = makeClient({ getStatus: vi.fn(async () => status) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    const button = await screen.findByRole("button", { name: "Stage all" });
    expect(button).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "Stage node_modules" })).toBeDisabled();
    fireEvent.click(button);
    expect(client.stage).not.toHaveBeenCalled();
  });

  it("Stage all stages every unstaged and untracked path with includeUntracked", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Stage all" }));

    await waitFor(() => expect(client.stage).toHaveBeenCalled());
    expect(client.stage).toHaveBeenCalledWith({
      projectId: REPO_A.path,
      pathspecs: ["README.md", "notes.txt", "partial.ts"],
      includeUntracked: true,
    });
  });

  it("Unstage all unstages every staged path", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Unstage all" }));

    await waitFor(() => expect(client.unstage).toHaveBeenCalled());
    expect(client.unstage).toHaveBeenCalledWith({
      projectId: REPO_A.path,
      pathspecs: ["src/index.ts", "partial.ts"],
    });
  });

  it("disables bulk staging when the status response is truncated", async () => {
    const truncatedStatus = { ...makeStatusRich(), truncated: true, maxChanges: 2 };
    const client = makeClient({ getStatus: vi.fn(async () => truncatedStatus) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    expect(screen.getByRole("button", { name: "Stage all" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Unstage all" })).toBeDisabled();
  });

  it("refreshes the changed-file list after a successful stage", async () => {
    const getStatus = vi.fn(async () => makeStatusRich());
    const client = makeClient({ getStatus });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();
    const callsBefore = getStatus.mock.calls.length;

    fireEvent.click(screen.getByLabelText("Stage README.md"));

    await waitFor(() => expect(getStatus.mock.calls.length).toBeGreaterThan(callsBefore));
    // The live region is the banner's concise headline — an <output>, the element that owns
    // role=status (S6819) — rather than the whole banner, which wraps block-level structure
    // an <output> may not contain. The role is implicit, so assert the computed role and the
    // element rather than a literal role attribute.
    const outcome = await findResultText("git-staging-outcome-headline", "Succeeded");
    expect(outcome).toHaveRole("status");
    expect(outcome.tagName).toBe("OUTPUT");
  });

  it("keeps an unedited generated draft when a stage click is refused", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitDraft: vi.fn<GitClientSeam["commitDraft"]>(async () => makeCommitDraft()),
      stage: vi.fn<GitClientSeam["stage"]>(async () => ({
        schemaVersion: "1",
        status: "blocked",
        actionKind: "stage",
        blockReason: "policy-denied",
      })),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("button", { name: "Generate with Keiko" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes"),
    );

    await user.click(screen.getByLabelText("Stage README.md"));
    await screen.findByTestId("git-staging-outcome");

    expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes");
    expect(screen.getByLabelText("Description")).toHaveValue("Body.");
  });

  it("surfaces a blocked staging outcome without refreshing", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      stage: vi.fn<GitClientSeam["stage"]>(async () => ({
        schemaVersion: "1",
        status: "blocked",
        actionKind: "stage",
        blockReason: "policy-denied",
      })),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Stage README.md"));

    const outcome = await findResultText("git-staging-outcome", "policy-denied");
    expect(outcome).toHaveTextContent("Blocked");
  });

  it("does not surface an in-flight staging outcome after switching repositories", async () => {
    // A staging response for repo A that lands after the user has switched to repo B must not
    // write repo A's outcome into the flow now displayed under repo B (stale-flow invalidation).
    let resolveStage!: (v: {
      readonly schemaVersion: "1";
      readonly status: "blocked";
      readonly actionKind: string;
      readonly blockReason: string;
    }) => void;
    const stagePending = new Promise<{
      readonly schemaVersion: "1";
      readonly status: "blocked";
      readonly actionKind: string;
      readonly blockReason: string;
    }>((res) => {
      resolveStage = res;
    });
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      stage: vi.fn<GitClientSeam["stage"]>(() => stagePending),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    // Begin staging in repo A (in flight), then switch to repo B before it resolves.
    fireEvent.click(screen.getByLabelText("Stage README.md"));
    fireEvent.click(screen.getByRole("combobox", { name: "Repository" }));
    fireEvent.click(await screen.findByRole("option", { name: /^beta/ }));
    await waitFor(() => expect(client.getStatus).toHaveBeenCalledWith(REPO_B.path, SIGNAL_OPTIONS));

    await act(async () => {
      resolveStage({
        schemaVersion: "1",
        status: "blocked",
        actionKind: "stage",
        blockReason: "policy-denied",
      });
    });

    // The repo-A outcome was invalidated on switch — no banner appears under repo B.
    expect(screen.queryByTestId("git-staging-outcome")).not.toBeInTheDocument();
  });

  it("keeps repository B's generated draft when repository A's stage settles later", async () => {
    let resolveStage!: (v: Awaited<ReturnType<GitClientSeam["stage"]>>) => void;
    const stagePending = new Promise<Awaited<ReturnType<GitClientSeam["stage"]>>>((res) => {
      resolveStage = res;
    });
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitDraft: vi.fn<GitClientSeam["commitDraft"]>(async () => makeCommitDraft()),
      stage: vi.fn<GitClientSeam["stage"]>(() => stagePending),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Stage README.md"));
    fireEvent.click(screen.getByRole("combobox", { name: "Repository" }));
    fireEvent.click(await screen.findByRole("option", { name: /^beta/ }));
    await waitFor(() => expect(client.getStatus).toHaveBeenCalledWith(REPO_B.path, SIGNAL_OPTIONS));
    await user.click(await screen.findByRole("button", { name: "Generate with Keiko" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes"),
    );

    await act(async () => {
      resolveStage({ schemaVersion: "1", status: "succeeded", actionKind: "stage" });
    });

    expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes");
  });

  it("clears an unedited generated draft when staging succeeds in the active repository", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitDraft: vi.fn<GitClientSeam["commitDraft"]>(async () => makeCommitDraft()),
      stage: vi.fn<GitClientSeam["stage"]>(async () => ({
        schemaVersion: "1",
        status: "succeeded",
        actionKind: "stage",
      })),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("button", { name: "Generate with Keiko" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes"),
    );

    await user.click(screen.getByText("README.md"));
    await waitFor(() => expect(client.getStructuredDiff).toHaveBeenCalled());
    await user.click(screen.getByLabelText("Stage README.md"));

    await waitFor(() => expect(screen.getByLabelText("Summary")).toHaveValue(""));
  });

  it("pauses draft generation and commit while a stage operation is pending", async () => {
    let resolveStage!: (outcome: Awaited<ReturnType<GitClientSeam["stage"]>>) => void;
    const stage = new Promise<Awaited<ReturnType<GitClientSeam["stage"]>>>((resolve) => {
      resolveStage = resolve;
    });
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitDraft: vi.fn(async () => makeCommitDraft()),
      stage: vi.fn(() => stage),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    const generate = await screen.findByRole("button", { name: "Generate with Keiko" });
    await user.click(generate);
    const commit = screen.getByRole("button", { name: "Commit to main" });
    await waitFor(() => expect(commit).toBeEnabled());

    await user.click(screen.getByRole("checkbox", { name: "Stage README.md" }));
    expect(client.stage).toHaveBeenCalledTimes(1);
    expect(generate).toBeDisabled();
    expect(commit).toBeDisabled();

    await act(async () => {
      resolveStage({
        schemaVersion: "1",
        status: "blocked",
        actionKind: "stage",
        blockReason: "policy-denied",
      });
    });
    expect(generate).toBeEnabled();
    expect(commit).toBeEnabled();
    expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes");
  });

  it("refreshes the index and commit preview after an uncertain stage failure", async () => {
    const getStatus = vi.fn(async () => makeStatusRich());
    const client = makeClient({
      getStatus,
      stage: vi.fn(async () => {
        throw new Error("Staging response lost");
      }),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    const summary = await screen.findByLabelText("Summary");
    await waitFor(() => expect(summary).toBeEnabled());
    await user.type(summary, "fix: keep manual summary");
    const commit = screen.getByRole("button", { name: "Commit to main" });
    await waitFor(() => expect(commit).toBeEnabled());

    const priorReadCount = getStatus.mock.calls.length;
    vi.mocked(client.commitPreview).mockImplementation(() => new Promise(() => undefined));
    await user.click(screen.getByRole("checkbox", { name: "Stage README.md" }));

    await waitFor(() => expect(getStatus.mock.calls.length).toBeGreaterThan(priorReadCount));
    expect(commit).toBeDisabled();
    expect(summary).toHaveValue("fix: keep manual summary");
  });

  it("keeps a pending draft when branch metadata arrives for the same staged patch", async () => {
    let resolveBranches!: (response: GitBranchListResponse) => void;
    const branches = new Promise<GitBranchListResponse>((resolve) => {
      resolveBranches = resolve;
    });
    let resolveDraft!: (response: GitDeliveryCommitDraftResponse) => void;
    const draft = new Promise<GitDeliveryCommitDraftResponse>((resolve) => {
      resolveDraft = resolve;
    });
    const commitDraft = vi.fn<GitClientSeam["commitDraft"]>(() => draft);
    const client = makeClient({
      getStatus: vi.fn(async () => ({ ...makeStatusRich(), stagedDigest: "a".repeat(64) })),
      listBranches: vi.fn(() => branches),
      commitDraft,
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("button", { name: "Generate with Keiko" }));
    expect(commitDraft).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveBranches(makeBranchList());
    });
    expect(commitDraft.mock.calls[0]?.[1]?.aborted).toBe(false);

    await act(async () => {
      resolveDraft(makeCommitDraft());
    });
    expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes");
  });

  it("preserves a human edit made after moving the composer while generation is pending", async () => {
    let resolveDraft!: (response: GitDeliveryCommitDraftResponse) => void;
    const pending = new Promise<GitDeliveryCommitDraftResponse>((resolve) => {
      resolveDraft = resolve;
    });
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitDraft: vi.fn(() => pending),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("button", { name: "Generate with Keiko" }));
    await user.click(screen.getByText("README.md"));
    await waitFor(() => expect(client.getStructuredDiff).toHaveBeenCalled());
    await user.type(screen.getByLabelText("Summary"), "fix: keep my draft");
    await act(async () => resolveDraft(makeCommitDraft("fix: out of date")));
    expect(screen.getByLabelText("Summary")).toHaveValue("fix: keep my draft");
    expect(
      screen.getByText("Your edits were kept. The generated draft was discarded."),
    ).toBeVisible();
  });

  it("clears an unedited generated draft when the staging request rejects in the active repository", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitDraft: vi.fn<GitClientSeam["commitDraft"]>(async () => makeCommitDraft()),
      stage: vi.fn<GitClientSeam["stage"]>(async () => {
        throw new Error("network timeout after the server changed the index");
      }),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await user.click(await screen.findByRole("button", { name: "Generate with Keiko" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes"),
    );

    await user.click(screen.getByLabelText("Stage README.md"));

    await waitFor(() => expect(screen.getByLabelText("Summary")).toHaveValue(""));
  });
});

describe("GitClientWindow — commit composer (Issue #1575)", () => {
  it("does not request a Keiko commit draft while loading or selecting changed files", async () => {
    const commitDraft = vi.fn<GitClientSeam["commitDraft"]>(async () => makeCommitDraft());
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitDraft,
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    await user.click(screen.getByText("README.md"));

    await waitFor(() =>
      expect(client.getStructuredDiff).toHaveBeenCalledWith({
        root: REPO_A.path,
        path: "README.md",
        scope: "unstaged",
      }),
    );
    expect(commitDraft).not.toHaveBeenCalled();
  });

  it("removes stale commit evidence after all selected files are unstaged", async () => {
    const getStatus = vi
      .fn<GitClientSeam["getStatus"]>()
      .mockResolvedValueOnce(makeStatusRich())
      .mockResolvedValue(makeStatus());
    const client = makeClient({
      getStatus,
      commitDraft: vi.fn<GitClientSeam["commitDraft"]>(async () => makeCommitDraft()),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    await user.click(await screen.findByRole("button", { name: "Generate with Keiko" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes"),
    );
    expect(screen.getByLabelText("Description")).toHaveValue("Body.");
    await user.click(screen.getByRole("button", { name: "Unstage all" }));

    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Stage changes to prepare a commit draft.")).toBeInTheDocument();
    expect(screen.queryByTestId("git-commit-draft")).not.toBeInTheDocument();
    expect(screen.queryByText("Meets commit policy")).not.toBeInTheDocument();
  });

  it("commits the composed summary through the commit-execute route", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Summary"), "feat: wire commit composer");
    const button = screen.getByRole("button", { name: /^Commit/ });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);

    await waitFor(() =>
      expect(client.commitPropose).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        message: "feat: wire commit composer",
      }),
    );
  });

  it("uses the empty diff area as the commit workspace until a file is selected", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    expect(screen.getByRole("region", { name: "Commit draft" })).toBeInTheDocument();
    expect(screen.queryByText("Select a change to view its diff.")).not.toBeInTheDocument();

    await user.click(screen.getByText("index.ts"));

    expect(screen.getByRole("region", { name: "Diff" })).toBeInTheDocument();
    await waitFor(() => expect(client.getStructuredDiff).toHaveBeenCalled());
  });

  it("prefers an available development branch as the pull-request base", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatus({ branch: "feat/audit" })),
      listBranches: vi.fn(async () =>
        makeBranchList({
          branches: [
            { name: "feat/audit", headRefHash: "aaa", current: true },
            { name: "dev", headRefHash: "bbb", current: false },
            { name: "main", headRefHash: "ccc", current: false },
          ],
        }),
      ),
      getSummary: vi.fn(async () =>
        makeSummary({
          branch: "feat/audit",
          upstream: { ref: "origin/feat/audit", remote: "origin", branch: "feat/audit" },
        }),
      ),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("No changes")).toBeInTheDocument();

    await user.click(await readyAction("Create pull request"));

    expect(screen.getByLabelText("Into")).toHaveValue("dev");
  });

  it("uses another available integration branch instead of the current branch as PR base", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatus({ branch: "dev" })),
      listBranches: vi.fn(async () =>
        makeBranchList({
          branches: [
            { name: "dev", headRefHash: "aaa", current: true },
            { name: "main", headRefHash: "bbb", current: false },
          ],
        }),
      ),
      getSummary: vi.fn(async () =>
        makeSummary({
          branch: "dev",
          upstream: { ref: "origin/dev", remote: "origin", branch: "dev" },
        }),
      ),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("No changes")).toBeInTheDocument();

    await user.click(await readyAction("Create pull request"));

    expect(screen.getByLabelText("Into")).toHaveValue("main");
    expect(screen.getByLabelText("Into")).not.toHaveValue("dev");
  });

  it("leaves the PR base empty when no distinct branch is known yet", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatus({ branch: "feat/audit" })),
      listBranches: vi.fn(async () => makeBranchList({ branches: [] })),
      getSummary: vi.fn(async () =>
        makeSummary({
          branch: "feat/audit",
          upstream: { ref: "origin/feat/audit", remote: "origin", branch: "feat/audit" },
        }),
      ),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("No changes")).toBeInTheDocument();

    await user.click(await readyAction("Create pull request"));

    expect(screen.getByLabelText("Into")).toHaveValue("");
    expect(screen.getByTestId("gpr-facts")).toHaveTextContent("Fromfeat/audit");
  });

  it("keeps the commit draft while moving between workspace and sidebar layouts", async () => {
    let finish!: (value: { text: string; revision: number }) => void;
    const pending = new Promise<{ text: string; revision: number }>((resolve) => {
      finish = resolve;
    });
    vi.mocked(readGitCommitDraft).mockReturnValueOnce(pending);
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitDraft: vi.fn<GitClientSeam["commitDraft"]>(async () => makeCommitDraft()),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    // The change list comes from status. Generation also needs the saved message revision.
    await waitFor(() => expect(readGitCommitDraft).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Generate with Keiko" })).not.toBeInTheDocument();
    expect(client.commitDraft).not.toHaveBeenCalled();
    await act(async () => {
      finish({ text: "", revision: 0 });
      await pending;
    });
    const generate = await screen.findByRole("button", { name: "Generate with Keiko" });
    expect(generate).toBeEnabled();
    await user.click(generate);
    await waitFor(() => expect(screen.getByLabelText("Description")).toHaveValue("Body."));
    await user.click(screen.getByText("README.md"));

    expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes");
    expect(screen.getByLabelText("Description")).toHaveValue("Body.");
  });

  it("lets the user resize the changes column from the keyboard", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();
    const separator = screen.getByRole("slider", { name: "Resize changes column" });

    expect(separator).toHaveValue("330");
    fireEvent.keyDown(separator, { key: "ArrowRight" });

    expect(separator).toHaveValue("354");
  });

  it("supports the complete keyboard resize range", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();
    const separator = screen.getByRole("slider", { name: "Resize changes column" });

    fireEvent.keyDown(separator, { key: "ArrowLeft" });
    expect(separator).toHaveValue("306");
    fireEvent.keyDown(separator, { key: "Home" });
    expect(separator).toHaveValue("280");
    fireEvent.keyDown(separator, { key: "End" });
    expect(separator).toHaveValue("620");
    fireEvent.keyDown(separator, { key: "Escape" });
    expect(separator).toHaveValue("620");
    fireEvent.change(separator, { target: { value: "410" } });
    expect(separator).toHaveValue("410");
  });

  it("resizes the changes column with pointer movement and stops after release", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    const { container } = render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();
    const separator = screen.getByRole("slider", { name: "Resize changes column" });
    const body = separator.parentElement;
    if (body === null) throw new Error("Git body was not rendered");
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue({
      bottom: 700,
      height: 600,
      left: 100,
      right: 1100,
      top: 100,
      width: 1000,
      x: 100,
      y: 100,
      toJSON: vi.fn(),
    });

    fireEvent.pointerDown(separator, { clientX: 430 });
    fireEvent.pointerMove(window, { clientX: 500 });
    expect(separator).toHaveValue("400");
    fireEvent.pointerUp(window);
    fireEvent.pointerMove(window, { clientX: 650 });

    expect(separator).toHaveValue("400");
    expect(container).toContainElement(separator);
  });

  it("joins summary and description into a conventional message body", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()) });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Summary"), "feat: subject");
    await user.type(screen.getByLabelText("Description"), "Body line.");
    const button = screen.getByRole("button", { name: /^Commit/ });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);

    await waitFor(() =>
      expect(client.commitPropose).toHaveBeenCalledWith({
        projectId: REPO_A.path,
        message: "feat: subject\n\nBody line.",
      }),
    );
  });

  // F3 (epic #3384 final audit): before proposeCommit existed, commitChanges called
  // commitExecute directly with no mint step at all — an accepted run's commit could never
  // satisfy the epic's unconditional approval requirement and there was no code path that could
  // ever render "Approval required" for a mint denial (it would either succeed outright with no
  // approval, or throw a raw network error). Failing-before: this test could not even be written
  // against the pre-fix seam, since commitExecute carries no concept of a denied mint.
  it("shows the static Approval required label when the commit mint is denied (F3)", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitPropose: vi.fn<GitClientSeam["commitPropose"]>(async () => ({
        schemaVersion: "1",
        status: "approval-required",
        actionKind: "commit",
      })),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Summary"), "feat: needs approval");
    const button = screen.getByRole("button", { name: /^Commit/ });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);

    await findResultText("git-commit-outcome-headline", "commit: Approval required");
  });

  // F3: proves the existing single-flight guard (useGitActions' seqRef, via the disabled Commit
  // button while `commit.flow.busy`) is reused as-is rather than a second lock being introduced
  // for the mint-then-execute call — a second click while the first commitPropose call is still
  // in flight must not mint (or execute) a second time.
  it("does not call commitPropose a second time while the first mint/execute is in flight (F3)", async () => {
    let resolveCommit!: (v: {
      schemaVersion: "1";
      status: "succeeded";
      actionKind: string;
    }) => void;
    const pending = new Promise<{ schemaVersion: "1"; status: "succeeded"; actionKind: string }>(
      (res) => {
        resolveCommit = res;
      },
    );
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitPropose: vi.fn<GitClientSeam["commitPropose"]>(() => pending),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Summary"), "feat: single flight");
    const button = screen.getByRole("button", { name: /^Commit/ });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    // The button is disabled while busy, so a second click cannot dispatch a second call.
    fireEvent.click(button);
    expect(client.commitPropose).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCommit({ schemaVersion: "1", status: "succeeded", actionKind: "commit" });
    });
    expect(client.commitPropose).toHaveBeenCalledTimes(1);
  });

  it("refreshes status and clears the composer after a successful commit", async () => {
    const getStatus = vi.fn(async () => makeStatusRich());
    const client = makeClient({ getStatus });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();
    const callsBefore = getStatus.mock.calls.length;

    await user.type(screen.getByLabelText("Summary"), "feat: done");
    const button = screen.getByRole("button", { name: /^Commit/ });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);

    await waitFor(() => expect(getStatus.mock.calls.length).toBeGreaterThan(callsBefore));
    await waitFor(() => expect(screen.getByLabelText("Summary")).toHaveValue(""));
  });

  it("disables Commit when nothing is staged", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => makeStatus({ clean: true })) });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("No changes")).toBeInTheDocument();

    expect(screen.getByRole("button", { name: /^Commit/ })).toBeDisabled();
  });

  it("does not execute a commit before a matching policy preview returns", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      commitPreview: vi.fn<GitClientSeam["commitPreview"]>(
        () => new Promise<GitDeliveryCommitPreviewResponse>(() => undefined),
      ),
    });
    const user = userEvent.setup();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Summary"), "feat: wait for preview");
    const button = screen.getByRole("button", { name: /^Commit/ });

    expect(button).toBeDisabled();
    await user.click(button);
    expect(client.commitPropose).not.toHaveBeenCalled();
  });

  it("keeps focus on Retry preview until the repeated preview settles", async () => {
    const user = userEvent.setup();
    let finishRetry!: (result: GitDeliveryCommitPreviewResponse) => void;
    const pending = new Promise<GitDeliveryCommitPreviewResponse>((resolve) => {
      finishRetry = resolve;
    });
    const commitPreview = vi
      .fn<GitClientSeam["commitPreview"]>()
      .mockRejectedValueOnce(new Error("preview route unavailable"))
      .mockReturnValueOnce(pending);
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()), commitPreview });
    const settlements = captureRetrySettlements();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);

    const retry = await screen.findByRole("button", { name: "Retry preview" });
    await user.click(retry);
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(retry).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(retry);
    expect(commitPreview).toHaveBeenCalledTimes(2);

    await act(async () => {
      finishRetry(makeCommitPreview());
    });
    // The repeated request carries the identity its report names, so both sides share a timeline.
    expect(commitPreview.mock.lastCall?.[2]).toBe(settlements()[0]?.correlationId);
    expect(commitPreview.mock.lastCall?.[2]).toEqual(expect.any(String));
    expect(retry).not.toBeInTheDocument();
    expect(settlements()).toEqual([
      {
        kind: "other",
        correlationId: expect.any(String),
        gitClientOperation: { operation: "commit-preview", outcome: "retry-recovered" },
      },
    ]);
  });

  it("keeps Retry preview focused when a newer preview replaces the repeated one", async () => {
    const user = userEvent.setup();
    let finishNewest!: (result: GitDeliveryCommitPreviewResponse) => void;
    const newest = new Promise<GitDeliveryCommitPreviewResponse>((resolve) => {
      finishNewest = resolve;
    });
    const commitPreview = vi
      .fn<GitClientSeam["commitPreview"]>()
      .mockRejectedValueOnce(new Error("preview route unavailable"))
      .mockReturnValueOnce(new Promise(() => undefined))
      .mockReturnValue(newest);
    let staged = 1;
    const getStatus = vi.fn(async () =>
      makeStatus({
        clean: false,
        stagedCount: staged,
        changes: Array.from({ length: staged }, (_, index) =>
          change(`src/file-${String(index)}.ts`, { indexStatus: "M", staged: true }),
        ),
      }),
    );
    const client = makeClient({ getStatus, commitPreview });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    const retry = await screen.findByRole("button", { name: "Retry preview" });
    await user.click(retry);

    staged = 2;
    act(() => {
      notifyGitRepositoryStateInvalidated(REPO_A.path);
    });
    await waitFor(() => expect(commitPreview.mock.calls.length).toBeGreaterThan(2));
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");

    await act(async () => {
      finishNewest(makeCommitPreview());
    });
    expect(retry).not.toBeInTheDocument();
  });

  it("keeps a waiting Retry preview focused while a status read previews the message again", async () => {
    const commitPreview = vi
      .fn<GitClientSeam["commitPreview"]>()
      .mockRejectedValueOnce(new Error("preview route unavailable"))
      .mockReturnValue(new Promise(() => undefined));
    let staged = 1;
    const getStatus = vi.fn(async () =>
      makeStatus({
        clean: false,
        stagedCount: staged,
        changes: Array.from({ length: staged }, (_, index) =>
          change(`src/file-${String(index)}.ts`, { indexStatus: "M", staged: true }),
        ),
      }),
    );
    render(
      <GitClientWindow projectId={REPO_A.path} client={makeClient({ getStatus, commitPreview })} />,
    );
    const retry = await screen.findByRole("button", { name: "Retry preview" });
    retry.focus();

    staged = 2;
    act(() => {
      notifyGitRepositoryStateInvalidated(REPO_A.path);
    });
    await waitFor(() => expect(commitPreview).toHaveBeenCalledTimes(2));

    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-busy", "true");
  });

  it("drops a preview failure once the person changes the message", async () => {
    const user = userEvent.setup();
    const commitPreview = vi
      .fn<GitClientSeam["commitPreview"]>()
      .mockRejectedValueOnce(new Error("preview route unavailable"))
      .mockReturnValue(new Promise(() => undefined));
    const client = makeClient({ getStatus: vi.fn(async () => makeStatusRich()), commitPreview });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    const retry = await screen.findByRole("button", { name: "Retry preview" });

    await user.type(screen.getByLabelText("Summary"), "fix: x");
    await waitFor(() => expect(commitPreview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(retry).not.toBeInTheDocument());
  });

  it("opens the new branch dialog when the commit preview blocks the protected branch", async () => {
    const user = userEvent.setup();
    const client = makeClient({
      getStatus: vi.fn(async () =>
        makeStatus({
          branch: "dev",
          clean: false,
          stagedCount: 1,
          changes: [change("src/index.ts", { indexStatus: "M", staged: true })],
        }),
      ),
      commitPreview: vi.fn<GitClientSeam["commitPreview"]>(async () =>
        makeCommitPreview({
          policyOutcome: "blocked",
          policyBlockReason: "protected-branch",
        }),
      ),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Summary"), "feat: x");
    expect(
      await screen.findByText(
        (_, element) =>
          element?.tagName === "P" &&
          element.textContent?.includes("Current branch is protected") === true,
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create branch first" }));

    expect(screen.getByRole("dialog", { name: "New branch" })).toBeInTheDocument();
    expect(client.commitPropose).not.toHaveBeenCalled();
  });

  it("keeps a generated draft when the branch the protected branch asks for is created", async () => {
    const user = userEvent.setup();
    let branch = "dev";
    const stagedChange = change("src/index.ts", { indexStatus: "M", staged: true });
    const getStatus = vi.fn(async () =>
      makeStatus({ branch, clean: false, stagedCount: 1, changes: [stagedChange] }),
    );
    const listBranches = vi.fn(async () =>
      makeBranchList({
        branches: [
          { name: "dev", headRefHash: "aaa", current: branch === "dev" },
          ...(branch === "dev"
            ? []
            : [{ name: "feature/keep-draft", headRefHash: "aaa", current: true }]),
        ],
      }),
    );
    const client = makeClient({
      getStatus,
      listBranches,
      commitDraft: vi.fn<GitClientSeam["commitDraft"]>(async () => makeCommitDraft()),
      commitPreview: vi.fn<GitClientSeam["commitPreview"]>(async () =>
        makeCommitPreview(
          branch === "dev"
            ? { policyOutcome: "blocked", policyBlockReason: "protected-branch" }
            : {},
        ),
      ),
      branchSwitch: vi.fn<GitClientSeam["branchSwitch"]>(async () => {
        branch = "feature/keep-draft";
        return { schemaVersion: "1", status: "succeeded", actionKind: "branch-switch" };
      }),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("index.ts")).toBeInTheDocument();

    await user.click(await screen.findByRole("button", { name: "Generate with Keiko" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes"),
    );
    await user.click(await screen.findByRole("button", { name: "Create branch first" }));
    const dialog = screen.getByRole("dialog", { name: "New branch" });
    await user.type(within(dialog).getByLabelText("Branch name"), "feature/keep-draft");
    const reads = getStatus.mock.calls.length;
    await user.click(within(dialog).getByRole("button", { name: "Create branch" }));

    await waitFor(() => expect(getStatus.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(listBranches).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(client.commitPreview).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText("Summary")).toHaveValue("chore: update staged changes");
    expect(screen.getByLabelText("Description")).toHaveValue("Body.");
  });
});

describe("GitClientWindow — diff scope (Issue #1575)", () => {
  it("toggling to the Staged scope refetches the diff with scope: staged", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => makeStatusRich()),
      getStructuredDiff: vi.fn(async (input) => makeStructuredDiffResponse("", input.scope)),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    // README.md is unstaged-only, so the pane opens in the Worktree scope.
    fireEvent.click(screen.getByText("README.md").closest("button")!);
    await waitFor(() =>
      expect(client.getStructuredDiff).toHaveBeenCalledWith({
        root: REPO_A.path,
        path: "README.md",
        scope: "unstaged",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Staged" }));

    await waitFor(() =>
      expect(client.getStructuredDiff).toHaveBeenCalledWith({
        root: REPO_A.path,
        path: "README.md",
        scope: "staged",
      }),
    );
  });

  it("normalizes the selected diff scope after staging changes the file state", async () => {
    const before = makeStatus({
      clean: false,
      stagedCount: 0,
      unstagedCount: 1,
      changes: [change("README.md", { worktreeStatus: "M", unstaged: true })],
    });
    const after = makeStatus({
      clean: false,
      stagedCount: 1,
      unstagedCount: 0,
      changes: [change("README.md", { indexStatus: "M", staged: true })],
    });
    const getStatus = vi
      .fn<GitClientSeam["getStatus"]>()
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce(after);
    const client = makeClient({
      getStatus,
      getStructuredDiff: vi.fn(async (input) => makeStructuredDiffResponse("", input.scope)),
    });
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    expect(await screen.findByText("README.md")).toBeInTheDocument();

    fireEvent.click(screen.getByText("README.md").closest("button")!);
    await waitFor(() =>
      expect(client.getStructuredDiff).toHaveBeenCalledWith({
        root: REPO_A.path,
        path: "README.md",
        scope: "unstaged",
      }),
    );

    fireEvent.click(screen.getByLabelText("Stage README.md"));

    await waitFor(() =>
      expect(client.getStructuredDiff).toHaveBeenCalledWith({
        root: REPO_A.path,
        path: "README.md",
        scope: "staged",
      }),
    );
  });
});

// Issue #3400 (epic #3384) — the dialog itself is unit-tested in ConnectToChatDialog.test.tsx;
// this pins only that the toolbar's trigger regains focus once the dialog closes (WCAG 2.4.3),
// which needs the real GitClientWindow tree (ConnectToChatDialog.test.tsx renders the dialog
// standalone, with no trigger to return focus to).
describe("GitClientWindow — Connect to Chat", () => {
  it("closes on Escape and returns focus to the toolbar trigger", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    await waitFor(() => expect(client.listBranches).toHaveBeenCalled());
    const trigger = screen.getByRole("button", { name: "Connect to Chat" });
    await user.click(trigger);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

describe("desktop-locked active root (#3390, rehearsal run-21)", () => {
  // The Coding Workbench's task worktree: registered server-side, deliberately absent from the
  // user-facing repository list, and the root the desktop locks Git to while that workspace is
  // active. Judging it against the list stranded the operator on "unavailable" instead of the
  // merge pane.
  const MANAGED_ROOT = "/state/task-workspaces/repo_alpha/ws_1";

  it("binds a root the desktop locked to the active task workspace although the list omits it", async () => {
    const updateCfg = vi.fn();
    const client = makeClient();
    render(
      <GitClientWindow
        client={client}
        updateCfg={updateCfg}
        projectId={MANAGED_ROOT}
        lockedToActiveRoot
        lockedRepositoryLabel="Keiko"
      />,
    );
    await waitFor(() => {
      expect(client.getStatus).toHaveBeenCalledWith(MANAGED_ROOT, SIGNAL_OPTIONS);
    });
    expect(
      screen.queryByText("This local repository is unavailable. Choose another repository."),
    ).toBeNull();
    const repositorySelector = screen.getByRole("combobox", { name: "Repository" });
    expect(repositorySelector).toHaveTextContent("Keiko");
    expect(repositorySelector).toBeDisabled();
    expect(screen.queryByText("Select a repository")).not.toBeInTheDocument();
    expect(updateCfg).not.toHaveBeenCalledWith({ projectPath: "" });
    expect(client.reconnectRepository).not.toHaveBeenCalled();
  });

  it("does not block a locked active task workspace on the recent repository list", async () => {
    const client = makeClient({
      listRepositories: vi.fn(async () => {
        throw new Error("recent list unavailable");
      }),
    });
    render(
      <GitClientWindow
        client={client}
        projectId={MANAGED_ROOT}
        lockedToActiveRoot
        lockedRepositoryLabel="Keiko"
      />,
    );

    await waitFor(() =>
      expect(client.getStatus).toHaveBeenCalledWith(MANAGED_ROOT, SIGNAL_OPTIONS),
    );
    expect(screen.getByRole("combobox", { name: "Repository" })).toHaveTextContent("Keiko");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("recent list unavailable")).not.toBeInTheDocument();
  });

  it("still treats an unlisted configured root as unavailable when the desktop did not lock it", async () => {
    const updateCfg = vi.fn();
    const client = makeClient();
    render(<GitClientWindow client={client} updateCfg={updateCfg} projectId={MANAGED_ROOT} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This local repository is unavailable. Choose another repository.",
    );
    expectConfiguredFolderKept(updateCfg);
    expect(client.getStatus).not.toHaveBeenCalled();
  });
});

// A launcher re-pair that arrives without a page load (F65): a fragment, and a pair endpoint that
// acknowledges it.
const REPAIR_SEAMS: CodingAppSessionPairingSeams = {
  readFragment: (): string =>
    encodeCodingAppSessionPairingFragment({
      requestId: "req_git-re-pair",
      issuedAtMs: 1,
      claim: "f".repeat(64),
    }),
  stripFragment: (): void => undefined,
  postPairing: (): Promise<unknown> => Promise.resolve({ schemaVersion: "1" }),
};

// PR #3452 review: the reads of a managed task workspace are answered only for a paired browser,
// and the window stayed on the unpaired answer after a re-pair until the page was reloaded.
describe("GitClientWindow after a re-pair without a page load (F65)", () => {
  it("reads every repository view again", async () => {
    const client = makeClient();
    render(<GitClientWindow projectId={REPO_A.path} client={client} />);
    const reads = [
      client.listRepositories,
      client.listBranches,
      client.getSummary,
      client.getRemotes,
      client.getStatus,
    ];
    await waitFor(() => {
      for (const read of reads) expect(read).toHaveBeenCalled();
    });
    const before = reads.map((read) => vi.mocked(read).mock.calls.length);

    await act(async () => {
      await redeemCodingAppSessionPairingNavigation(REPAIR_SEAMS);
    });

    await waitFor(() => {
      reads.forEach((read, index) => {
        expect(vi.mocked(read).mock.calls.length).toBeGreaterThan(before[index] ?? 0);
      });
    });
  });
});
