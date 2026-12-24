"use client";

// Task-workspace setup for the Coding Workbench. The repository is selected inside this card
// from Git's registered checkouts. This card provisions a managed workspace,
// runs the #447
// reconciliation pass that stamps the verified head the runtime launch authority requires (#2476:
// provisioning alone leaves `lastVerifiedHead` unstamped, so a hand-bound repo was previously
// unstartable without an out-of-band API call), and only then set it as the active binding (#446) and
// refresh the shared active-workspace context so the task-start flow unlocks. Reconciliation progress
// and failure surface as bounded, content-free states with an in-place retry; a workspace that
// reconciliation cannot verify is NEVER activated, so the run stays unstartable (#2476 AC3).
//
// A refused bind names its actual cause. The server's structured failure codes map to distinct
// operator sentences (a base branch that does not resolve, an unavailable repository, a held lock,
// an installation without managed workspaces), and a refusal of the EXISTING managed workspace for
// this repository and branch (POINTER_DRIFT) surfaces the persisted finding together with the one
// executable exit: an operator-approved repair through the #447 route, followed by the same
// verify-then-activate sequence a fresh bind runs. Before that, every one of these read "review the
// repository path and target branch" — a sentence about the wrong thing — and the refused row had no
// exit in the product (2026-09-03 dev log). The target branch comes from the same setup form.

import {
  useRepositoryBranchState,
  type RepositoryBranchState,
} from "../../hooks/useRepositoryBranchState";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import type {
  CodingWorkbenchIssueBindingFailure,
  WorkspaceRecoveryStrategy,
} from "@oscharko-dev/keiko-contracts";
import {
  VERIFIED_TASK_WORKSPACE_BIND_RETIRED,
  bindVerifiedTaskWorkspace,
  repairAndBindVerifiedTaskWorkspace,
  selectFolderWorkspace,
  type VerifiedTaskWorkspaceBindFailure,
  type VerifiedTaskWorkspaceBindInput,
  type VerifiedTaskWorkspaceBindResult,
  type VerifiedTaskWorkspaceRepairOffer,
} from "@/lib/verified-task-workspace-binding";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import {
  reconcileSlotAfterRetiredWorkspaceWrite,
  reconcileSlotFolderSelection,
} from "../../hooks/useActiveWorkspaceState";
import { TASK_WORKSPACE_MARKER_MESSAGE_KEYS } from "@/lib/task-workspace-marker-labels";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { folderSelectable, repositorySelectable } from "./codingWorkbenchRepositories";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import { secureRandomId } from "@/lib/secure-random";
import { useTranslate, type I18nTranslate } from "@/lib/i18n";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import type { CodingWorkbenchMessageKey } from "./coding-workbench-i18n.en";
import { PanelTitle } from "./CodingWorkbenchPanelTitle";
import {
  issueIntakeNoticeTones,
  workbenchNoticeMarks,
  type WorkbenchNoticeTone,
} from "./codingWorkbenchNotice";
import { cx, runtimeUnavailableMessageKey, runtimeUnavailableTone } from "./codingWorkbenchLabels";
import styles from "./CodingWorkbenchWindow.module.css";
import { PRIMARY_WORKBENCH_SLOT, useWorkbenchDomId, useWorkbenchSlot } from "@/lib/workbench-slot";
// The opaque single-operator actor identity, mirroring useActiveWorkspaceState. The server treats
// it as an opaque id only — never a credential.
const STUDIO_OPERATOR = "studio-operator";

type SetupPhase = "binding" | "repairing" | "verifying";
type SetupErrorReason =
  | CodingWorkbenchIssueBindingFailure
  | "bind"
  | "refresh"
  | "verify"
  | "branch-conflict"
  | "invalid-base-branch"
  | "invalid-request"
  | "missing-repository"
  | "repository-not-connected"
  | "repository-catalog-unavailable"
  | "unsafe-path"
  | "lock-contention"
  | "provisioning-failed"
  | "folder-failed"
  | "unavailable"
  | "repair-required"
  | "operator-required"
  | "repair-failed";
type SetupError = {
  readonly kind: "error";
  readonly reason: SetupErrorReason;
  // The refused workspace and what the server can do about it, when the failure named one.
  readonly repair?: VerifiedTaskWorkspaceRepairOffer | undefined;
};
type SetupStatus =
  { readonly kind: "idle" } | { readonly kind: "pending"; readonly phase: SetupPhase } | SetupError;

export interface CodingWorkbenchSetupProps {
  // The repository and branch controls, rendered locked while a bind is in flight: a selection made
  // then could start an overlapping bind whose late completion re-selects the older repository over
  // the newer choice (PR #3625 review).
  readonly renderRepositoryControls?: (bindPending: boolean) => ReactNode;
  // Selected from Git's registered local repositories. It becomes execution authority only after
  // the existing provision → verify → activate flow succeeds.
  readonly selectedRoot: string | undefined;
  // The branch chosen in the adjacent control, or the bound task workspace's base branch.
  readonly selectedBaseBranch?: string | undefined;
  // ActiveWorkspaceApi.refresh from the shared context — re-reads the active binding after the
  // workbench-initiated bind so every bound surface flips to the new workspace atomically.
  readonly refreshWorkspace: () => Promise<boolean>;
  readonly onBoundRepository?: ((root: string) => void) | undefined;
  // The honest pre-activation posture. "unavailable" only once readiness has RESOLVED as
  // unavailable, "evaluation" once it has resolved as available over an unverified evaluation
  // runtime, "verified" once it has resolved as a platform-qualified runtime, and "pending" while
  // nothing has resolved yet — this card shows no note for "pending", so neither note flashes
  // during the initial load. The bootstrap section is the FIRST screen a fresh evaluation install
  // shows, so a clean form here would imply a verified runtime (ADR-0163 D9).
  readonly runtimePosture: CodingWorkbenchSetupRuntimePosture;
  readonly runtimeUnavailableReason?: string | undefined;
}

// "pending" is a real state, not a stand-in for "verified": before the first readiness read
// resolves, nothing has been verified, and a placeholder of "verified" made the header chip claim
// "Platform-verified — signed and notarized runtime" on every open and every remount, indefinitely
// on a hanging read (#3381 review).
export type CodingWorkbenchSetupRuntimePosture =
  "pending" | "unavailable" | "evaluation" | "verified";

// Strips a run of leading and/or trailing "-" characters. Plain index scanning instead of a
// regex (SonarCloud S8786 flagged /^-+|-+$/gu, an alternation of two unbounded quantifiers) —
// this can't backtrack at all and is the clearest way to express "trim this one character".
// Exported only so the ReDoS regression test below can exercise it directly with a raw
// dash-only input; codingWorkbenchSetupTaskId's own pipeline never hands it more than one
// leading/trailing "-" (the preceding replaceAll already collapses any non-alnum run to one).
export function stripLeadingAndTrailingDashes(value: string): string {
  let start = 0;
  while (start < value.length && value.charAt(start) === "-") start += 1;
  let end = value.length;
  while (end > start && value.charAt(end - 1) === "-") end -= 1;
  return value.slice(start, end);
}

// Content-free, deterministic task id for a workbench-initiated binding. Derived from the target
// branch so re-binding the same branch idempotently resumes the same managed workspace (#445).
export function codingWorkbenchSetupTaskId(targetBranch: string, workbenchSlot?: number): string {
  const slug = stripLeadingAndTrailingDashes(
    targetBranch.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "-"),
  );
  const branch = slug.length === 0 ? "coding-workbench" : `coding-workbench-${slug}`;
  // The task id names the worktree. Every Workbench window has its own, by the window's slot, so it
  // is the same after a reload and a restart. The first window keeps the id it always had, and with
  // it the worktree people already work in. No slug holds an underscore, so no branch reads as one.
  return workbenchSlot === undefined || workbenchSlot === PRIMARY_WORKBENCH_SLOT
    ? branch
    : `${branch}_w${String(workbenchSlot + 1)}`;
}

// The server's structured codes that have a distinct operator remedy on this surface. Anything
// else stays the bounded generic sentence, which is honest for an unclassified failure.
const REASON_BY_CODE: Readonly<Partial<Record<string, SetupErrorReason>>> = {
  "invalid-reference": "invalid-reference",
  "repository-mismatch": "repository-mismatch",
  "auth-required": "auth-required",
  "issue-unavailable": "issue-unavailable",
  "clone-failed": "clone-failed",
  "authority-denied": "authority-denied",
  cancelled: "cancelled",
  INVALID_BASE_BRANCH: "invalid-base-branch",
  // The server refused the request's own shape before touching git, in practice a branch name
  // outside its supported characters. The generic sentence sent the operator to "review" a branch
  // that exists and is spelled correctly (field defect 1.1.1: `feat(GDZ-917)/...`).
  INVALID_REQUEST: "invalid-request",
  MISSING_REPOSITORY: "missing-repository",
  UNSAFE_PATH: "unsafe-path",
  LOCK_CONTENTION: "lock-contention",
  // The server accepted the repository path and target branch and then could not create the managed
  // worktree (or its identity) itself — the generic "review the repository path and target branch"
  // sentence sent the operator after two inputs that were fine (2026-09-10, a trusted repository's
  // bind that failed inside script-trust derivation). The cause lives in the activity log.
  PROVISIONING_FAILED: "provisioning-failed",
  WORKSPACE_PROVISIONING_UNAVAILABLE: "unavailable",
};

// A refused EXISTING workspace: repairable in place when reconciliation recommended an automatic
// strategy, otherwise an operator has to look first. A repair that itself errored (a held lock, a
// state that moved underneath it) is neither.
function repairReason(failure: VerifiedTaskWorkspaceBindFailure): SetupErrorReason {
  if ((failure.repair?.strategy ?? null) !== null) return "repair-required";
  if (failure.repair !== undefined) return "operator-required";
  if (failure.code === "LOCK_CONTENTION") return "lock-contention";
  return failure.stage === "repair" ? "repair-failed" : "operator-required";
}

function setupErrorReason(failure: VerifiedTaskWorkspaceBindFailure): SetupErrorReason {
  if (failure.issueBindingFailure !== undefined) return failure.issueBindingFailure;
  if (failure.stage === "verify") return "verify";
  if (failure.reason === "branch-conflict" && failure.failureClass === "blocked") {
    return "branch-conflict";
  }
  if (failure.code === "POINTER_DRIFT" || failure.stage === "repair") return repairReason(failure);
  const mapped = failure.code === undefined ? undefined : REASON_BY_CODE[failure.code];
  return mapped ?? "bind";
}

function failureStatus(failure: VerifiedTaskWorkspaceBindFailure): SetupError {
  return { kind: "error", reason: setupErrorReason(failure), repair: failure.repair };
}

// The bound workspace becomes the surfaces' truth only through the shared context refresh; a
// refresh that does not settle (a newer operation superseded it) or fails leaves the setup surface
// in place with a bounded retry, diagnosable in the console.
//
// Its own reason, never `bind`: everything the server owns — provision, repair, reconcile, activate
// — has COMPLETED by the time this runs, so "The workspace could not be bound. Review the
// repository path and target branch." is the exact sentence this change exists to stop showing
// (#3381 review). A rapid folder switch or an overlapping bind is how an operator reaches it.
async function settleBoundWorkspace(input: SetupCheckout): Promise<SetupStatus> {
  const { refreshWorkspace, root, onBoundRepository, isCurrent, workbenchSlot } = input;
  if (!isCurrent()) return reconcileRetiredSetupWrite(workbenchSlot);
  try {
    const refreshed = await refreshWorkspace();
    if (!isCurrent())
      return refreshed ? { kind: "idle" } : reconcileRetiredSetupWrite(workbenchSlot);
    if (refreshed) {
      onBoundRepository?.(root);
      return { kind: "idle" };
    }
    reportClientDiagnostic("[keiko] coding workbench workspace refresh did not settle");
  } catch (error) {
    reportClientDiagnostic(
      `[keiko] coding workbench workspace refresh failed: ${clientErrorSummary(error)}`,
      { correlationId: correlationIdOf(error) },
    );
    if (!isCurrent()) return reconcileRetiredSetupWrite(workbenchSlot);
  }
  return { kind: "error", reason: "refresh" };
}

function reconcileRetiredSetupWrite(slot: number | undefined): SetupStatus {
  reconcileSlotAfterRetiredWorkspaceWrite(slot ?? PRIMARY_WORKBENCH_SLOT, { ok: true });
  return { kind: "idle" };
}

interface SetupCheckout {
  readonly root: string;
  readonly refreshWorkspace: () => Promise<boolean>;
  readonly onBoundRepository?: ((root: string) => void) | undefined;
  /** The Workbench this window owns: the bind moves only that slot's active pointer. */
  readonly workbenchSlot: number | undefined;
  readonly isCurrent: () => boolean;
}

function finishSetupBind(
  result: VerifiedTaskWorkspaceBindResult,
  input: SetupCheckout,
): Promise<SetupStatus> {
  if (result.ok) return settleBoundWorkspace(input);
  if (result.code === VERIFIED_TASK_WORKSPACE_BIND_RETIRED) {
    // At verification or activation an earlier request already applied. Refresh the slot's
    // inventory or binding through its current owner, never this retired setup card.
    const earlierWriteApplied = result.stage === "verify" || result.stage === "activate";
    return Promise.resolve(
      earlierWriteApplied ? reconcileRetiredSetupWrite(input.workbenchSlot) : { kind: "idle" },
    );
  }
  if (result.stage === "activate" && !input.isCurrent())
    return Promise.resolve(reconcileRetiredSetupWrite(input.workbenchSlot));
  return Promise.resolve(failureStatus(result));
}

interface BindInput extends SetupCheckout {
  readonly baseBranch: string;
  // The root is an ordinary folder: bound in place, with no branch (owner decision 2026-10-30).
  readonly folderMode: boolean;
  readonly onPhase: (phase: SetupPhase) => void;
  readonly collisionSuffix: string;
}

// Drive provision → reconcile → activate as one operator action. `onPhase` advances the surfaced
// pending phase from binding to verifying; every server error maps to a bounded outcome.
async function executeBind(input: BindInput): Promise<SetupStatus> {
  if (input.folderMode) return executeFolderBind(input);
  try {
    if (!(await repositorySelectable(input.root))) {
      return { kind: "error", reason: "repository-not-connected" };
    }
  } catch (error) {
    reportClientDiagnostic(
      `[keiko] coding workbench repository validation failed: ${clientErrorSummary(error)}`,
      { correlationId: correlationIdOf(error) },
    );
    return { kind: "error", reason: "repository-catalog-unavailable" };
  }
  const request = setupBindRequest(input);
  let result = await bindVerifiedTaskWorkspace(request);
  if (!result.ok && result.stage === "provision" && result.code === "BRANCH_CONFLICT") {
    reportClientDiagnostic(
      "[keiko] coding workbench task branch collision; creating separate task",
    );
    result = await bindVerifiedTaskWorkspace({
      ...request,
      taskId: `${request.taskId.slice(0, 80)}-${input.collisionSuffix}`,
    });
  }
  return finishSetupBind(result, input);
}

// An ordinary folder is bound in place: no provision, no reconcile, no branch. The same bounded
// outcomes apply: a root that is no longer selectable, a refusal, or a refresh that did not settle.
async function executeFolderBind(input: BindInput): Promise<SetupStatus> {
  try {
    if (!(await folderSelectable(input.root))) {
      return { kind: "error", reason: "repository-not-connected" };
    }
    if (!input.isCurrent()) return { kind: "idle" };
    const selected = await selectFolderWorkspace(
      {
        root: input.root,
        requestedBy: STUDIO_OPERATOR,
        workbenchSlot: input.workbenchSlot,
        // The person pressed the button that works in this folder.
        placeChosen: true,
      },
      {
        isCurrent: input.isCurrent,
        onUnsettled: (settle) => reconcileSlotFolderSelection(input.workbenchSlot, settle),
      },
    );
    if (selected === null) return { kind: "idle" };
  } catch (error) {
    reportClientDiagnostic(
      `[keiko] coding workbench folder binding failed: ${clientErrorSummary(error)}`,
      { correlationId: correlationIdOf(error) },
    );
    return input.isCurrent() ? { kind: "error", reason: "folder-failed" } : { kind: "idle" };
  }
  return settleBoundWorkspace(input);
}

function setupBindRequest(input: BindInput): VerifiedTaskWorkspaceBindInput {
  return {
    root: input.root,
    taskId: codingWorkbenchSetupTaskId(input.baseBranch, input.workbenchSlot),
    baseBranch: input.baseBranch,
    requestedBy: STUDIO_OPERATOR,
    workbenchSlot: input.workbenchSlot,
    isCurrent: input.isCurrent,
    onProvisioned: (): void => {
      input.onPhase("verifying");
    },
  };
}

interface RepairInput extends Omit<BindInput, "baseBranch" | "collisionSuffix" | "folderMode"> {
  readonly workspaceId: string;
  readonly strategy: NonNullable<VerifiedTaskWorkspaceRepairOffer["strategy"]>;
}

// The operator's click on the named repair IS the approval the #447 route requires; the sequence
// then verifies and activates exactly as a fresh bind does.
async function executeRepairAndBind(input: RepairInput): Promise<SetupStatus> {
  const result = await repairAndBindVerifiedTaskWorkspace({
    root: input.root,
    workspaceId: input.workspaceId,
    strategy: input.strategy,
    requestedBy: STUDIO_OPERATOR,
    workbenchSlot: input.workbenchSlot,
    isCurrent: input.isCurrent,
    onRepaired: () => {
      input.onPhase("verifying");
    },
  });
  return finishSetupBind(result, input);
}

// A sequence that rejects outside its own bounded outcomes is a defect, not an operator state; it
// still settles the surface (never a stuck "Binding…") and leaves a diagnosable line.
function settleOutcome(
  outcome: Promise<SetupStatus>,
  setStatus: (status: SetupStatus) => void,
): void {
  outcome.then(setStatus, (error: unknown) => {
    reportClientDiagnostic(
      `[keiko] coding workbench bind sequence rejected: ${clientErrorSummary(error)}`,
      { correlationId: correlationIdOf(error) },
    );
    setStatus({ kind: "error", reason: "bind" });
  });
}

interface SetupActions {
  readonly onSubmit: (event: { preventDefault: () => void }) => void;
  readonly onRepair: () => void;
}

type SetupPublish = (status: SetupStatus) => void;

interface SetupAttempt {
  readonly isCurrent: () => boolean;
  readonly publish: SetupPublish;
}

// A setup action owns its slot, app session and exact repository selection. Replacing the
// owner returns the card to idle and stops any further writes from its retired attempt.
function useSetupAttempt(params: {
  readonly repositoryPath: string;
  readonly targetBranch: string;
  readonly folderMode: boolean;
  readonly slot: number;
  readonly setStatus: Dispatch<SetStateAction<SetupStatus>>;
}): () => SetupAttempt {
  const { repositoryPath, targetBranch, folderMode, slot, setStatus } = params;
  const redemptions = useCodingAppSessionRedemptions();
  const owner = useMemo(
    () => ({ repositoryPath, targetBranch, folderMode, slot, redemptions }),
    [repositoryPath, targetBranch, folderMode, slot, redemptions],
  );
  const currentOwner = useRef<typeof owner | null>(null);
  const attemptRef = useRef<{ readonly owner: typeof owner } | null>(null);
  useLayoutEffect(() => {
    currentOwner.current = owner;
    if (attemptRef.current !== null && attemptRef.current.owner !== owner) {
      attemptRef.current = null;
      setStatus((current) => (current.kind === "idle" ? current : { kind: "idle" }));
    }
    return (): void => {
      currentOwner.current = null;
    };
  }, [owner, setStatus]);
  return useCallback((): SetupAttempt => {
    const attempt = { owner };
    if (currentOwner.current === owner) attemptRef.current = attempt;
    const isCurrent = (): boolean =>
      currentOwner.current === owner && attemptRef.current === attempt;
    return {
      isCurrent,
      publish: (status): void => {
        if (isCurrent()) setStatus(status);
      },
    };
  }, [owner, setStatus]);
}

interface SetupActionsInput {
  readonly repositoryPath: string;
  readonly targetBranch: string;
  readonly refreshWorkspace: () => Promise<boolean>;
  readonly onBoundRepository?: ((root: string) => void) | undefined;
  readonly status: SetupStatus;
  readonly setStatus: Dispatch<SetStateAction<SetupStatus>>;
  readonly branchAvailable: boolean;
  readonly folderMode: boolean;
}

function useSetupActions(params: SetupActionsInput): SetupActions {
  const { repositoryPath, targetBranch, refreshWorkspace, onBoundRepository, status, setStatus } =
    params;
  const root = repositoryPath.trim();
  const pending = status.kind === "pending";
  const [collisionSuffix] = useState(() => secureRandomId("task"));
  const slot = useWorkbenchSlot();
  // The primary Workbench sends its requests exactly as before: no slot named.
  const workbenchSlot = slot === PRIMARY_WORKBENCH_SLOT ? undefined : slot;
  const start = useSetupAttempt({
    repositoryPath,
    targetBranch,
    folderMode: params.folderMode,
    slot,
    setStatus,
  });
  const onSubmit = setupSubmitAction(params, start, { collisionSuffix, workbenchSlot });
  const onRepair = (): void => {
    const offer = status.kind === "error" ? status.repair : undefined;
    const strategy = offer?.strategy ?? null;
    if (pending || root === "" || offer === undefined || strategy === null) return;
    const { publish, isCurrent } = start();
    publish({ kind: "pending", phase: "repairing" });
    settleOutcome(
      executeRepairAndBind({
        root,
        workspaceId: offer.workspaceId,
        strategy,
        refreshWorkspace,
        onBoundRepository,
        workbenchSlot,
        onPhase: phaseReporter(publish),
        isCurrent,
      }),
      publish,
    );
  };
  return { onSubmit, onRepair };
}

function setupSubmitAction(
  params: SetupActionsInput,
  start: () => SetupAttempt,
  attempt: { readonly collisionSuffix: string; readonly workbenchSlot: number | undefined },
): SetupActions["onSubmit"] {
  const { collisionSuffix, workbenchSlot } = attempt;
  const { repositoryPath, targetBranch, refreshWorkspace, onBoundRepository, status } = params;
  const root = repositoryPath.trim();
  const baseBranch = targetBranch.trim();
  const pending = status.kind === "pending";
  return (event): void => {
    event.preventDefault();
    if (pending || root === "") return;
    // The same branch inventory drives the visible selector and this bind gate; a folder has no
    // branch to choose.
    if (!params.folderMode && (baseBranch === "" || !params.branchAvailable)) return;
    const { publish, isCurrent } = start();
    publish({ kind: "pending", phase: "binding" });
    settleOutcome(
      executeBind({
        root,
        baseBranch,
        folderMode: params.folderMode,
        refreshWorkspace,
        onBoundRepository,
        collisionSuffix,
        workbenchSlot,
        onPhase: phaseReporter(publish),
        isCurrent,
      }),
      publish,
    );
  };
}

// The phase of an abandoned attempt is as stale as its outcome: it would re-disable the fields and
// claim "Verifying…" for inputs the card has already moved off.
function phaseReporter(publish: SetupPublish): (phase: SetupPhase) => void {
  return (phase: SetupPhase): void => {
    publish({ kind: "pending", phase });
  };
}

// The failure reasons whose sentence needs no interpolation.
const PLAIN_ALERT_KEYS: Readonly<Partial<Record<SetupErrorReason, CodingWorkbenchMessageKey>>> = {
  "invalid-reference": "codingWorkbench.issue.error.invalid-reference",
  "repository-mismatch": "codingWorkbench.issue.error.repository-mismatch",
  "auth-required": "codingWorkbench.issue.error.auth-required",
  "issue-unavailable": "codingWorkbench.issue.error.issue-unavailable",
  "clone-failed": "codingWorkbench.issue.error.clone-failed",
  "authority-denied": "codingWorkbench.issue.error.authority-denied",
  cancelled: "codingWorkbench.issue.error.cancelled",
  refresh: "codingWorkbench.setup.boundRefreshFailed",
  verify: "codingWorkbench.setup.reconcileFailed",
  "branch-conflict": "codingWorkbench.setup.branchConflict",
  "invalid-base-branch": "codingWorkbench.setup.invalidBaseBranch",
  "invalid-request": "codingWorkbench.setup.invalidRequest",
  "missing-repository": "codingWorkbench.setup.missingRepository",
  "repository-not-connected": "codingWorkbench.setup.repositoryNotConnected",
  "repository-catalog-unavailable": "codingWorkbench.setup.repositoryCatalogUnavailable",
  "unsafe-path": "codingWorkbench.setup.unsafePath",
  "lock-contention": "codingWorkbench.setup.lockContention",
  "provisioning-failed": "codingWorkbench.setup.provisioningFailed",
  "folder-failed": "codingWorkbench.setup.folderBindFailed",
  unavailable: "codingWorkbench.setup.provisioningUnavailable",
  "repair-failed": "codingWorkbench.setup.repairFailed",
};

const SETUP_NOTICE_TONES: Readonly<Record<SetupErrorReason, WorkbenchNoticeTone>> = {
  ...issueIntakeNoticeTones,
  bind: "error",
  refresh: "error",
  verify: "error",
  "branch-conflict": "warning",
  "invalid-base-branch": "warning",
  "invalid-request": "warning",
  "missing-repository": "hint",
  "repository-not-connected": "hint",
  "repository-catalog-unavailable": "error",
  "unsafe-path": "info",
  "lock-contention": "warning",
  "provisioning-failed": "error",
  "folder-failed": "error",
  unavailable: "hint",
  "repair-required": "warning",
  "operator-required": "warning",
  "repair-failed": "error",
};

// The primary persisted finding of a refused workspace, in the same words the Task Workspace
// manager uses for the same marker.
function findingLabel(
  repair: VerifiedTaskWorkspaceRepairOffer | undefined,
  t: CodingWorkbenchTranslate,
  tGlobal: I18nTranslate,
): string {
  const marker = repair?.driftMarkers[0];
  return marker === undefined
    ? t("codingWorkbench.setup.findingUnknown")
    : tGlobal(TASK_WORKSPACE_MARKER_MESSAGE_KEYS[marker]);
}

const GENERIC_REPAIR_EFFECT_KEY = "codingWorkbench.setup.repairEffect.generic";

// What Repair will actually DO, keyed on the strategy the server recommended. A single sentence
// could not be honest here: `automaticStrategyOf` returns `recreate-worktree` first for a missing
// worktree, and the server's repair then prunes the stale registration and rebuilds it, so the
// original "nothing is deleted" promise was true only on the `reconcile-pointer` path (#3381
// review). TOTAL over the contract union, not partial with a fallback: a new recovery strategy then
// fails typecheck here instead of silently rendering the neutral sentence. The four strategies a
// repair offer never carries (they all require an operator first, so `repairReason` classifies them
// as `operator-required` and this table is never consulted for them) map to that neutral sentence.
const REPAIR_EFFECT_KEYS: Readonly<Record<WorkspaceRecoveryStrategy, CodingWorkbenchMessageKey>> = {
  "reconcile-pointer": "codingWorkbench.setup.repairEffect.reconcilePointer",
  "recreate-worktree": "codingWorkbench.setup.repairEffect.recreateWorktree",
  "release-stale-lock": "codingWorkbench.setup.repairEffect.releaseStaleLock",
  "accept-moved-head": "codingWorkbench.setup.repairEffect.acceptMovedHead",
  "reattach-branch": GENERIC_REPAIR_EFFECT_KEY,
  "commit-or-stash-required": GENERIC_REPAIR_EFFECT_KEY,
  "operator-repair": GENERIC_REPAIR_EFFECT_KEY,
  "abandon-and-cleanup": GENERIC_REPAIR_EFFECT_KEY,
};

function repairEffectLabel(
  repair: VerifiedTaskWorkspaceRepairOffer | undefined,
  t: CodingWorkbenchTranslate,
): string {
  const strategy = repair?.strategy ?? null;
  return t(strategy === null ? GENERIC_REPAIR_EFFECT_KEY : REPAIR_EFFECT_KEYS[strategy]);
}

function alertMessage(
  status: SetupError,
  t: CodingWorkbenchTranslate,
  tGlobal: I18nTranslate,
): string {
  const plain = PLAIN_ALERT_KEYS[status.reason];
  if (plain !== undefined) return t(plain);
  const finding = findingLabel(status.repair, t, tGlobal);
  if (status.reason === "repair-required") {
    return t("codingWorkbench.setup.repairRequired", {
      finding,
      effect: repairEffectLabel(status.repair, t),
    });
  }
  if (status.reason === "operator-required") {
    return t("codingWorkbench.setup.operatorRequired", { finding });
  }
  return t("codingWorkbench.alert.workspaceBindFailed");
}

const PHASE_LABEL_KEYS: Readonly<Record<SetupPhase, CodingWorkbenchMessageKey>> = {
  binding: "codingWorkbench.setup.binding",
  repairing: "codingWorkbench.setup.repairing",
  verifying: "codingWorkbench.setup.verifying",
};

function submitLabel(status: SetupStatus, t: CodingWorkbenchTranslate): string {
  return status.kind === "pending"
    ? t(PHASE_LABEL_KEYS[status.phase])
    : t("codingWorkbench.setup.submit");
}

function SetupNotices({
  runtimePosture,
  status,
  t,
  runtimeUnavailableReason,
}: {
  readonly runtimePosture: CodingWorkbenchSetupRuntimePosture;
  readonly runtimeUnavailableReason?: string | undefined;
  readonly status: SetupStatus;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const wid = useWorkbenchDomId();
  const tGlobal = useTranslate();
  const Mark = workbenchNoticeMarks.hint;
  return (
    <>
      {runtimePosture === "unavailable" ? (
        <SetupStatusNotice
          tone={runtimeUnavailableTone(runtimeUnavailableReason)}
          testId="coding-workbench-setup-runtime-note"
        >
          {t(
            runtimeUnavailableMessageKey(runtimeUnavailableReason) ??
              "codingWorkbench.setup.runtimeUnavailable",
          )}
        </SetupStatusNotice>
      ) : null}
      {runtimePosture === "evaluation" ? (
        <p
          className={styles.alert}
          data-tone="hint"
          data-testid="coding-workbench-setup-runtime-evaluation-note"
        >
          <Mark size={16} aria-hidden="true" />
          {t("codingWorkbench.setup.runtimeEvaluation")}
        </p>
      ) : null}
      {status.kind === "error" ? (
        <SetupStatusNotice
          id={wid("coding-workbench-setup-alert")}
          tone={SETUP_NOTICE_TONES[status.reason]}
        >
          {alertMessage(status, t, tGlobal)}
        </SetupStatusNotice>
      ) : null}
    </>
  );
}

function SetupStatusNotice({
  id,
  tone,
  children,
  testId,
}: {
  readonly id?: string;
  readonly tone: WorkbenchNoticeTone;
  readonly children: ReactNode;
  readonly testId?: string;
}): ReactNode {
  const Mark = workbenchNoticeMarks[tone];
  return (
    <output
      className={styles.alert}
      data-testid={testId}
      data-tone={tone}
      role={tone === "error" ? "alert" : undefined}
      id={id}
    >
      <Mark size={16} aria-hidden="true" />
      {children}
    </output>
  );
}

function repairOffered(status: SetupStatus): boolean {
  return status.kind === "error" && (status.repair?.strategy ?? null) !== null;
}

function SetupActionRow({
  status,
  submitDisabled,
  onRepair,
  t,
}: {
  readonly status: SetupStatus;
  readonly submitDisabled: boolean;
  readonly onRepair: () => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const wid = useWorkbenchDomId();
  return (
    <div className={styles.setupActions}>
      <button
        className={cx(styles.button, styles.buttonPrimary)}
        type="submit"
        disabled={submitDisabled}
        aria-describedby={wid("coding-workbench-setup-help")}
      >
        {submitLabel(status, t)}
      </button>
      {repairOffered(status) ? (
        <button
          className={styles.button}
          type="button"
          onClick={onRepair}
          aria-describedby={wid("coding-workbench-setup-alert")}
        >
          {t("codingWorkbench.setup.repairAndBind")}
        </button>
      ) : null}
    </div>
  );
}

function useSetupStatus(): readonly [SetupStatus, Dispatch<SetStateAction<SetupStatus>>, boolean] {
  const [status, setStatus] = useState<SetupStatus>({ kind: "idle" });
  return [status, setStatus, status.kind === "pending"];
}

function targetBranchAvailable(branches: RepositoryBranchState, value: string): boolean {
  return (
    !branches.loading &&
    branches.error === null &&
    branches.branches.some((branch) => branch.name === value)
  );
}

export function CodingWorkbenchSetup({
  renderRepositoryControls,
  selectedRoot,
  selectedBaseBranch,
  refreshWorkspace,
  onBoundRepository,
  runtimePosture,
  runtimeUnavailableReason,
}: CodingWorkbenchSetupProps): ReactNode {
  const repositoryPath = selectedRoot ?? "";
  const branches = useRepositoryBranchState(repositoryPath.trim() || null);
  const targetBranch = selectedBaseBranch ?? branches.currentBranch ?? "";
  const branchAvailable = targetBranchAvailable(branches, targetBranch);
  const folderMode = branches.ordinaryFolder;
  const [status, setStatus, pending] = useSetupStatus();
  const actions = useSetupActions({
    repositoryPath,
    targetBranch,
    refreshWorkspace,
    onBoundRepository,
    status,
    setStatus,
    branchAvailable,
    folderMode,
  });

  return (
    <SetupCard
      repositoryControls={renderRepositoryControls?.(pending)}
      repositoryPath={repositoryPath}
      targetBranch={targetBranch}
      branches={branches}
      folderMode={folderMode}
      pending={pending}
      runtimePosture={runtimePosture}
      runtimeUnavailableReason={runtimeUnavailableReason}
      status={status}
      actions={actions}
    />
  );
}

interface SetupCardProps {
  readonly repositoryControls: ReactNode;
  readonly repositoryPath: string;
  readonly targetBranch: string;
  readonly branches: RepositoryBranchState;
  readonly folderMode: boolean;
  readonly pending: boolean;
  readonly runtimePosture: CodingWorkbenchSetupRuntimePosture;
  readonly runtimeUnavailableReason?: string | undefined;
  readonly status: SetupStatus;
  readonly actions: SetupActions;
}

function SetupCard(props: SetupCardProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const wid = useWorkbenchDomId();
  return (
    <section className={styles.card} aria-label={t("codingWorkbench.setup.title")}>
      <PanelTitle eyebrow={t("codingWorkbench.setup.eyebrow")} id="coding-workbench-setup-title">
        {t("codingWorkbench.setup.title")}
      </PanelTitle>
      <SetupNotices
        runtimePosture={props.runtimePosture}
        runtimeUnavailableReason={props.runtimeUnavailableReason}
        status={props.status}
        t={t}
      />
      <form onSubmit={props.actions.onSubmit}>
        {props.repositoryControls}
        <p id={wid("coding-workbench-setup-help")} className={styles.helpText}>
          {t(props.folderMode ? "codingWorkbench.setup.folderHelp" : "codingWorkbench.setup.help")}
        </p>
        <SetupActionRow
          status={props.status}
          submitDisabled={setupCardSubmitBlocked(props)}
          onRepair={props.actions.onRepair}
          t={t}
        />
      </form>
    </section>
  );
}

function setupCardSubmitBlocked(props: SetupCardProps): boolean {
  return (
    props.pending ||
    props.repositoryPath.trim() === "" ||
    (!props.folderMode && !targetBranchAvailable(props.branches, props.targetBranch))
  );
}
