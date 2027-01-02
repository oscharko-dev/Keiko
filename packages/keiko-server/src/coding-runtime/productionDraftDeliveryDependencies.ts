import { machineTransport } from "../gitMachineTransport.js";
import { GITHUB_COM_WEB_URL } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { realpathSync } from "node:fs";
import { resolvedLinkedIssueNumbers } from "../coding-context/codingRuntimeIssueIntake.js";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { canonicalise } from "@oscharko-dev/keiko-security";
import {
  canonicalGitHubPushUrl,
  createGitHubCiReader,
  createGitHubJourneyReader,
  type GitHubObservationReaderDependencies,
  createNodeGitPublishAdapter,
  GitWorktreeReadError,
  createGitPullRequestAdapter,
  readGitPushRemoteUrls,
  readGitRemoteUrl,
  readGitRemoteAliases,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import {
  resolveGitHubIssue,
  type GitHubIssueResolution,
} from "../coding-context/githubIssueResolution.js";
import {
  githubIssueReaderRepositoryId,
  githubRemoteOriginFor,
  unrecognisedOriginRecorder,
  isGitHubIssueReaderAuthorized,
} from "../coding-context/githubIssueReaderAuthorization.js";
import type { UiHandlerDeps } from "../deps.js";
import { redactEvidenceString } from "../deps.js";
import {
  githubComRepositoryOrigin,
  githubOriginDigest,
  githubRepositoryOrigin,
  remoteNamesGitHubDigest,
  type GitHubRepositoryOrigin,
} from "../github/repositoryOrigin.js";
import {
  DraftDeliveryFailure,
  isIssueBoundContext,
  type DraftBranchTargetResolution,
  type DraftDeliveryDependencies,
  type DraftDeliveryRunContext,
  type DraftDeliveryTargetResolution,
  type IssueBoundDraftDeliveryRunContext,
} from "../gitDelivery/draftDeliveryTypes.js";
import {
  readVerifiedGitHubOrigin,
  readVerifiedRepositoryIdentity,
} from "../gitDelivery/verifiedRepositoryIdentity.js";
import { logDraftRelatedIssues } from "../gitDelivery/draftRelatedIssuesActivity.js";
import {
  gitDeliveryTerminationHandler,
  resolveProjectWorkspace,
} from "../gitDelivery/execution.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import { processServerLogSink } from "../process-log-sink.js";
import {
  createGitHubPullProvider,
  gitHubPullFailureReporter,
} from "../gitDelivery/githubPullProvider.js";
import { createGitHubObservationProvider } from "../gitDelivery/githubObservationProvider.js";
import { createGitHubPushPreparation } from "../gitDelivery/githubPushPreparation.js";
import type { BoundWorkspaceView } from "../task-workspace/types.js";
import type { CodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import {
  createProductionVerifiedCommitDependencies,
  type VerifiedCommitCompositionDeps,
} from "./productionVerifiedCommitDependencies.js";

export type DraftDeliveryCompositionDeps = VerifiedCommitCompositionDeps &
  Partial<Pick<UiHandlerDeps, "diagnostics" | "config" | "gatewayConfig" | "egress">> &
  Pick<
    UiHandlerDeps,
    | "workspaceLifecycle"
    | "codingContextGitHubPort"
    | "codingContextGitHubRemoteResolver"
    | "githubConnections"
    | "githubPods"
    | "serverPrincipal"
  >;

function snapshotIsDeliverable(state: string): boolean {
  return state === "running" || state === "awaiting-approval";
}

type TargetFailure = Extract<DraftDeliveryTargetResolution, { ok: false }>;

const GIT_PUBLISH_PREPARATION_REASONS = [
  "git-publish-metadata-unavailable",
  "git-publish-metadata-read-unavailable",
  "git-publish-common-directory-unsupported",
  "git-publish-common-directory-drift",
  "git-publish-object-directory-invalid",
  "git-publish-shallow-metadata-invalid",
  "git-publish-private-root-overlap",
  "git-publish-directory-invalid",
  "git-publish-commit-invalid",
  "git-publish-metadata-drift",
] as const;
type GitPublishPreparationReason = (typeof GIT_PUBLISH_PREPARATION_REASONS)[number];
const GIT_PUBLISH_PREPARATION_REASON_SET: ReadonlySet<string> = new Set(
  GIT_PUBLISH_PREPARATION_REASONS,
);

const GIT_DRAFT_PUSH_PREPARATION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.draft-push.preparation",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.productionDraftDeliveryDependencies.preparationFailure",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["failed"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...GIT_PUBLISH_PREPARATION_REASONS, "unclassified"],
    },
    // Not `required: true` (matching `GIT_DRAFT_TARGET_RESOLVED_OPERATION` below and
    // `GIT_RUNTIME_IDENTITY_OPERATION` in productionRuntimeGitPreparation.ts): `redactAcceptedField`
    // (log-redaction.ts) drops an empty `frames`/`causeChain` array outright rather than persisting
    // `[]`, and an empty array is the ORDINARY outcome here, not an edge case — most thrown `Error`s
    // carry no `.cause` at all (`causeChain` is then `[]`), and a frame outside every known
    // `packages/*/(dist|src)` anchor is dropped by `keikoStackFrames` itself (`frames` can also be
    // `[]`). Marking either field required made every such failure's persisted line fail its own
    // registration (`validateActivityLogOperationFields` rejects a required field the redaction
    // pass just removed) — the exact silent-evidence-loss this file's own header exists to close.
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-draft-push-preparation"],
  proofIds: ["git.draft-push.preparation.emitted-line"],
  releaseImpact: "patch",
});

const GIT_DRAFT_TARGET_RESOLVED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.draft-target.resolved",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.productionDraftDeliveryDependencies.record",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["ready", "blocked"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "completed",
        "issue-drift",
        "remote-drift",
        "approval-invalid",
        "provider-failed",
        "authority-denied",
        "github-access-required",
        "github-connection-required",
      ],
    },
    // Absent on the line of an issue-free run, whose target is its `origin` and has no issue.
    issueBindingDigest: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["git-draft-target-resolution"],
  proofIds: ["git.draft-target.resolved.emitted-line"],
  releaseImpact: "patch",
});

// The factory sees one folded authority predicate. A target refused because the checkout changed or
// the approval ended names that cause, as the delivery does, and not withdrawn authority.
function loggedTargetReason(
  context: DraftDeliveryRunContext,
  reason: TargetFailure["reason"],
): TargetFailure["reason"] | "approval-invalid" {
  return reason === "authority-denied" ? (context.heldBackBy?.() ?? reason) : reason;
}

function targetResolutionErrorKind(
  reason: ReturnType<typeof loggedTargetReason>,
): ActivityLogErrorKind {
  if (
    reason === "authority-denied" ||
    reason === "github-access-required" ||
    reason === "github-connection-required"
  )
    return "authority-denied";
  if (reason === "provider-failed") return "unavailable";
  return "conflict";
}

// One live-gated provider adapter serves the inspection reads and the Checks refresh's body reads and
// writes (owner review on PR #3452).
function livePullRequestAdapter(
  factory: DraftDeliveryFactory,
  context: Parameters<DraftDeliveryDependencies["inspectionAdapter"]>[0],
): ReturnType<typeof createGitPullRequestAdapter> | undefined {
  return factory.live(context) ? factory.pullRequestAdapter(context) : undefined;
}

/** The server-owned facts the pull request body names beside the authored text. */
function bodyFactResolvers(
  factory: DraftDeliveryFactory,
): Pick<DraftDeliveryDependencies, "resolveRelatedIssues" | "resolveJiraIssueKeys"> {
  return {
    resolveRelatedIssues: (context) => factory.resolveRelatedIssues(context),
    resolveJiraIssueKeys: (context) => factory.resolveJiraIssueKeys(context),
  };
}

/** Reuses the accepted run, managed workspace, checkout grant and existing Git delivery adapters. */
export function createProductionDraftDeliveryDependencies(
  deps: DraftDeliveryCompositionDeps,
  snapshots: CodingRuntimeSnapshotStore | undefined,
): DraftDeliveryDependencies | undefined {
  const verified = createProductionVerifiedCommitDependencies(deps, snapshots);
  if (verified === undefined || snapshots === undefined || deps.workspaceLifecycle === undefined)
    return undefined;
  const factory = new DraftDeliveryFactory(deps, snapshots);
  const pullRequestAdapter = (
    context: Parameters<DraftDeliveryDependencies["inspectionAdapter"]>[0],
  ): ReturnType<typeof createGitPullRequestAdapter> | undefined =>
    livePullRequestAdapter(factory, context);
  return {
    snapshots,
    mutationDeps: verified.mutationDeps,
    ...(verified.execution === undefined ? {} : { execution: verified.execution }),
    resolveTarget: (context) => factory.resolveTarget(context),
    resolveBranchTarget: (context) => factory.resolveBranchTarget(context),
    ...bodyFactResolvers(factory),
    ciReader: (context) => factory.ciReader(context),
    journeyReader: (context) => factory.journeyReader(context),
    inspectionAdapter: pullRequestAdapter,
    bodyAdapter: pullRequestAdapter,
    publishSeams: (context) => ({
      activityLog: factory.log,
      beforeRemoteDispatch: () => factory.live(context),
      publishAdapterFactory: (workspace): ReturnType<typeof createNodeGitPublishAdapter> =>
        factory.publishAdapter(context, workspace),
    }),
    pullRequestSeams: (context) => ({
      activityLog: factory.log,
      beforeRemoteDispatch: () => factory.live(context),
      prAdapterFactory: (workspace): ReturnType<typeof createGitPullRequestAdapter> => {
        factory.assertWorkspace(context, workspace);
        return factory.pullRequestAdapter(context);
      },
    }),
  };
}

export type JourneyReadCompositionDeps = Pick<
  UiHandlerDeps,
  | "store"
  | "env"
  | "managedTaskWorkspaceRoot"
  | "workspaceProvisioning"
  | "workspaceLifecycle"
  | "activityLog"
  | "githubConnections"
  | "githubPods"
  | "serverPrincipal"
>;

export interface ProductionJourneyReadRequest {
  readonly repositoryId: string;
  /** The delivered repository on its server; the checkout may have been pointed elsewhere since. */
  readonly repositoryDigest: string;
  readonly correlationId: string;
  readonly signal?: AbortSignal;
}

function productionObservationReaderDeps(
  deps: JourneyReadCompositionDeps,
  request: ProductionJourneyReadRequest,
): GitHubObservationReaderDependencies | undefined {
  const root = journeyReaderRoot(deps, request.repositoryId);
  if (root === undefined) return undefined;
  const stillAuthorized = (): boolean =>
    journeyReaderRoot(deps, request.repositoryId) === root &&
    isGitHubIssueReaderAuthorized(deps, root, { correlationId: request.correlationId });
  if (!stillAuthorized()) return undefined;
  const workspace = journeyReaderWorkspace(root);
  const correlationId = request.correlationId;
  return {
    signal: request.signal,
    stillAuthorized,
    observe: createGitHubObservationProvider(deps, {
      workspace,
      correlationId,
      current: stillAuthorized,
      repositoryDigest: request.repositoryDigest,
      onTerminated: gitDeliveryTerminationHandler(deps, correlationId),
    }),
  };
}

function journeyReaderWorkspace(root: string): WorkspaceInfo {
  return {
    root,
    selectedRoot: root,
    name: undefined,
    version: undefined,
    testFramework: "unknown",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
}

function journeyReaderRoot(
  deps: JourneyReadCompositionDeps,
  repositoryId: string,
): string | undefined {
  for (const project of deps.store.listProjects()) {
    const resolved = resolveProjectWorkspace(deps, project.path);
    if (resolved !== undefined && githubIssueReaderRepositoryId(resolved.root) === repositoryId) {
      return resolved.root;
    }
  }
  return undefined;
}

/**
 * The registered checkout root for one content-free repository identity, or undefined when no
 * registered project resolves to it. Shared by `createProductionJourneyReader` and the journey
 * observation route's read-only description-status lookup so both resolve the SAME checkout the
 * per-checkout GitHub-reader grant was evaluated for.
 */
export function resolveJourneyCheckoutRoot(
  deps: JourneyReadCompositionDeps,
  repositoryId: string,
): string | undefined {
  return journeyReaderRoot(deps, repositoryId);
}

/**
 * Every LOCAL checkout that could hold this repository's PR-description receipt (#3389 AC9,
 * epic #3384 issue-to-PR).
 *
 * The receipt store scopes its digest to the EXACT local root the apply actually ran in
 * (`scopeFor` in `prDescriptionReceiptStore.ts` hashes `realpathSync(context.workspace.root)`) —
 * deliberately, so a description generated against one checkout's diff can never be read back as
 * "applied" from an unrelated one. For a worktree-isolated coding run that root is the run's own
 * MANAGED WORKTREE, never the repository root `issueBinding.repositoryId` above is keyed to: that
 * id is captured once, from the ORIGINAL repository the issue was accepted against
 * (`githubIssueReaderRepositoryId(instance.repositoryRoot)`), specifically so it survives the
 * worktree's own eventual archival — but that also means `journeyReaderRoot`'s single-root
 * resolution can only ever land back on the ordinary/original project, never on the worktree the
 * description apply actually used. Reading the receipt therefore needs every plausible LOCAL root,
 * not just the one identity-stable anchor:
 *
 *  1. the ordinary registered-project root `resolveJourneyCheckoutRoot` already resolves (kept
 *     first so an ordinary, non-worktree-isolated deployment is unaffected), and
 *  2. every managed worktree `workspaceLifecycle.list` reports for that SAME root
 *     (`ensureManagedTaskWorkspaceIdentity` registers one project per accepted task), each
 *     re-verified through the SAME strong managed-root prover `resolveProjectWorkspace` already
 *     applies to an ordinary project — never the raw persisted path taken on faith.
 *
 * Trying every candidate mints no authority and fabricates nothing: each root is independently
 * admitted through the existing prover, and the receipt store's own scope/binding check
 * (`statusMatchesScope`) refuses any document that is not genuinely and consistently keyed to the
 * candidate actually queried — a wrong candidate can only ever come back "not found." Step 2 needs
 * no repository-wide store pick of its own: `workspaceLifecycle.list` keys by the SAME canonical
 * root step 1 already proved resolves to `repositoryId`, so it is threaded straight through.
 */
function managedWorktreeCandidates(
  deps: JourneyReadCompositionDeps,
  ordinaryRoot: string,
): readonly WorkspaceInfo[] {
  if (deps.workspaceLifecycle === undefined) return [];
  try {
    const instances = deps.workspaceLifecycle.list(realpathSync(ordinaryRoot));
    return instances
      .map((instance) => resolveProjectWorkspace(deps, instance.managedWorktreePath))
      .filter((resolved) => resolved !== undefined);
  } catch {
    // A vanished ordinary root or an unavailable lifecycle store yields no worktree candidates —
    // never a thrown failure that would take the whole journey refresh down with it (fail closed
    // to "no additional candidates", exactly like an unresolved ordinary root already does).
    return [];
  }
}
export function resolveJourneyDescriptionCheckoutRoots(
  deps: JourneyReadCompositionDeps,
  repositoryId: string,
): readonly string[] {
  const roots = new Set<string>();
  const ordinary = resolveJourneyCheckoutRoot(deps, repositoryId);
  if (ordinary !== undefined) {
    roots.add(ordinary);
    for (const candidate of managedWorktreeCandidates(deps, ordinary)) roots.add(candidate.root);
  }
  return [...roots];
}

/**
 * Builds a read-only journey reader admitted by the per-checkout GitHub-reader grant alone — never
 * the run-bound mutation authority `DraftDeliveryFactory.journeyReader` above wires for an active
 * draft-delivery run. The journey observation route (#3389 AC5/AC6) uses this so refresh and
 * reconciliation keep working after the originating run has terminated, been recovered or the
 * process restarted: a live run's active workspace and snapshot state are never resolved or
 * required, only the same persisted per-checkout read grant `isGitHubIssueReaderAuthorized` already
 * consults per read.
 */
export function createProductionJourneyReader(
  deps: JourneyReadCompositionDeps,
  request: ProductionJourneyReadRequest,
): ReturnType<typeof createGitHubJourneyReader> | undefined {
  const options = productionObservationReaderDeps(deps, request);
  return options === undefined ? undefined : createGitHubJourneyReader(options);
}

/**
 * Builds a read-only journey CI reader admitted by the SAME per-checkout GitHub-reader grant as
 * `createProductionJourneyReader` above — never the run-bound mutation/CI-observation authority a
 * terminated run no longer holds. The journey observation route's readiness resolution uses this so
 * a refresh renews CURRENT CI facts for the confirmed PR after the originating coding run has
 * settled to `succeeded`: the `ReadinessSnapshot` persisted on the coding-runtime snapshot row is
 * written only by the live run's own in-run CI tool call (`DraftDeliveryFactory.ciReader` above,
 * gated on `snapshotIsDeliverable` — `running`/`awaiting-approval`), so it necessarily expires
 * (`observedAt + 60s`) long before a human reaches the issue-handoff stage and nothing else ever
 * renews it. This reader closes that gap from the same read-only boundary
 * `createProductionJourneyReader` already uses for lifecycle facts — never widening authority and
 * never fabricating a check result.
 */
export function createProductionJourneyCiReader(
  deps: JourneyReadCompositionDeps,
  request: ProductionJourneyReadRequest,
): ReturnType<typeof createGitHubCiReader> | undefined {
  const options = productionObservationReaderDeps(deps, request);
  return options === undefined ? undefined : createGitHubCiReader(options);
}

function activeMatches(active: BoundWorkspaceView, context: DraftDeliveryRunContext): boolean {
  const { instance, binding } = active;
  return (
    instance.taskId === context.taskId &&
    binding.taskId === context.taskId &&
    instance.workspaceId === context.workspaceId &&
    binding.workspaceId === context.workspaceId &&
    instance.repositoryId === expectedRepositoryId(active, context) &&
    instance.baseBranch === context.baseRef &&
    instance.taskBranch === context.headRef &&
    instance.lifecycleState === "active" &&
    rootsMatch(active, context.workspace.root)
  );
}

// An issue-bound run is keyed to the repository its issue was accepted in. An issue-free run has no
// such record: its checkout must be the registered repository its own managed worktree was cut from.
function expectedRepositoryId(
  active: BoundWorkspaceView,
  context: DraftDeliveryRunContext,
): string | undefined {
  return context.issueBinding === undefined
    ? githubIssueReaderRepositoryId(active.instance.repositoryRoot)
    : context.issueBinding.repositoryId;
}

function rootsMatch(active: BoundWorkspaceView, root: string): boolean {
  return [
    active.instance.managedWorktreePath,
    active.binding.activeRoot,
    active.binding.gitDeliveryRoot,
    active.binding.editorProjectRoot,
  ].every((value) => value === root);
}

function resolutionFailure(result: Extract<GitHubIssueResolution, { ok: false }>): TargetFailure {
  if (result.failureReason === "read-failed" || result.failureReason === "reader-unavailable")
    return { ok: false, reason: "provider-failed" };
  switch (result.failure) {
    case "auth-required":
    case "authority-denied":
    case "cancelled":
      return { ok: false, reason: "authority-denied" };
    case "repository-mismatch":
      return { ok: false, reason: "remote-drift" };
    case "clone-failed":
      return { ok: false, reason: "provider-failed" };
    default:
      return { ok: false, reason: "issue-drift" };
  }
}

// The run's issue facts agree with its stored snapshot. An issue-free run agrees only when its
// snapshot carries no issue either: an issue appearing on one side alone is a drifted run.
function issueFactsMatch(
  snapshot: NonNullable<ReturnType<CodingRuntimeSnapshotStore["get"]>>,
  context: DraftDeliveryRunContext,
): boolean {
  const issue = context.issueBinding;
  if (issue === undefined)
    return snapshot.issueBinding === undefined && context.issueBindingDigest === undefined;
  return (
    context.repositoryDigest === issue.remoteDigest &&
    context.issueBindingDigest === issue.bindingDigest &&
    context.baseRef === issue.defaultBaseRef &&
    canonicalise(snapshot.issueBinding ?? null) === canonicalise(issue)
  );
}

class DraftDeliveryFactory {
  public readonly log: ServerLogSink;
  // One proof per transient controller effect context; no credential, transport or authority is persisted.
  // An issue-free run records `undefined` for a push URL that is not canonical GitHub, which the
  // pinned push dispatches through `origin` itself; a present key is the proof either way.
  private readonly destinations = new WeakMap<DraftDeliveryRunContext, string | undefined>();
  public constructor(
    private readonly deps: DraftDeliveryCompositionDeps,
    private readonly snapshots: CodingRuntimeSnapshotStore,
  ) {
    this.log = deps.activityLog ?? processServerLogSink();
  }

  public ciReader(
    context: DraftDeliveryRunContext,
  ): ReturnType<typeof createGitHubCiReader> | undefined {
    return this.live(context)
      ? createGitHubCiReader({
          signal: context.signal,
          stillAuthorized: () => this.live(context),
          observe: this.observationProvider(context),
          redactText: (text) => redactEvidenceString(this.deps.redactor, text),
        })
      : undefined;
  }

  public journeyReader(
    context: DraftDeliveryRunContext,
  ): ReturnType<typeof createGitHubJourneyReader> | undefined {
    return this.live(context)
      ? createGitHubJourneyReader({
          signal: context.signal,
          stillAuthorized: () => this.live(context),
          observe: this.observationProvider(context),
        })
      : undefined;
  }

  private observationProvider(
    context: DraftDeliveryRunContext,
  ): ReturnType<typeof createGitHubObservationProvider> {
    return createGitHubObservationProvider(this.deps, {
      workspace: context.workspace,
      correlationId: context.correlationId,
      current: () => this.live(context),
      repositoryDigest: this.boundDigest(context),
      onTerminated: gitDeliveryTerminationHandler({ activityLog: this.log }, context.correlationId),
    });
  }

  public live(context: DraftDeliveryRunContext, originalRoot?: string): boolean {
    try {
      const root = this.originalRoot(context);
      return root !== undefined && (originalRoot === undefined || root === originalRoot);
    } catch (error) {
      this.record(context, { ok: false, reason: "authority-denied" }, error);
      return false;
    }
  }

  private originalRoot(context: DraftDeliveryRunContext): string | undefined {
    if (context.signal?.aborted === true || !context.stillAuthorized()) return undefined;
    const active = this.boundWorkspace(context);
    if (active === undefined || !activeMatches(active, context) || !this.snapshotMatches(context))
      return undefined;
    const managed = resolveProjectWorkspace(this.deps, context.workspace.root);
    if (managed === undefined || canonicalise(managed) !== canonicalise(context.workspace))
      return undefined;
    return this.registeredRoot(active.instance.repositoryRoot, context);
  }

  private boundWorkspace(context: DraftDeliveryRunContext): BoundWorkspaceView | undefined {
    return this.deps.workspaceLifecycle?.getBoundWorkspace?.(
      context.workspaceId,
      context.correlationId,
    );
  }

  private registeredRoot(root: string, context: DraftDeliveryRunContext): string | undefined {
    const repositoryId = githubIssueReaderRepositoryId(root);
    const registered = this.deps.store.listProjects().some((project) => {
      const original = resolveProjectWorkspace(this.deps, project.path);
      return (
        original !== undefined &&
        repositoryId !== undefined &&
        githubIssueReaderRepositoryId(original.root) === repositoryId
      );
    });
    if (!registered || repositoryId === undefined) return undefined;
    if (context.issueBinding === undefined) return root;
    if (repositoryId !== context.issueBinding.repositoryId) return undefined;
    return isGitHubIssueReaderAuthorized(this.deps, root, {
      correlationId: context.correlationId,
      activityLog: this.log,
    })
      ? root
      : undefined;
  }

  private snapshotMatches(context: DraftDeliveryRunContext): boolean {
    const snapshot = this.snapshots.get(context.runId);
    return (
      snapshot?.runId === context.runId &&
      snapshotIsDeliverable(snapshot.state) &&
      snapshot.workspaceDigest === context.workspaceDigest &&
      snapshot.authorityDigest === context.runtimeAuthorityDigest &&
      issueFactsMatch(snapshot, context)
    );
  }

  public resolveJiraIssueKeys(context: DraftDeliveryRunContext): readonly string[] {
    return this.deps.store.codingHistory?.jiraIssuesNamedAndRead(context.runId) ?? [];
  }

  // The epic's children for the pull request's related-issue line, read through the same authorized
  // root and reader as the accepted issue itself. The bound issue is re-read and must still be the
  // accepted binding; anything unavailable or drifted answers "no related issues", logged body-free.
  public async resolveRelatedIssues(
    context: IssueBoundDraftDeliveryRunContext,
  ): Promise<readonly number[]> {
    const root = this.originalRoot(context);
    if (root === undefined) return this.relatedIssues(context, "unavailable", []);
    try {
      const bound = await resolveGitHubIssue(this.deps, {
        repositoryRoot: root,
        issueRef: `#${String(context.issueBinding.issueNumber)}`,
        correlationId: context.correlationId,
        signal: context.signal,
      });
      if (!bound.ok || canonicalise(bound.binding) !== canonicalise(context.issueBinding))
        return this.relatedIssues(context, "unavailable", []);
      const related = await resolvedLinkedIssueNumbers(this.deps, {
        repositoryRoot: root,
        body: bound.contextObject.body,
        boundIssue: context.issueBinding.issueNumber,
        correlationId: context.correlationId,
        runId: context.runId,
        signal: context.signal,
      });
      return this.relatedIssues(context, "resolved", related);
    } catch (error) {
      logDraftRelatedIssues(this.log, context, {
        state: "unavailable",
        count: 0,
        errorKind: "internal",
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
      });
      return [];
    }
  }

  private relatedIssues(
    context: IssueBoundDraftDeliveryRunContext,
    state: "resolved" | "unavailable",
    related: readonly number[],
  ): readonly number[] {
    logDraftRelatedIssues(
      this.log,
      context,
      state === "unavailable"
        ? { state, count: related.length, errorKind: "unavailable" }
        : { state, count: related.length },
    );
    return related;
  }

  public adapterDeps(context: DraftDeliveryRunContext): {
    workspace: WorkspaceInfo;
    processEnv: UiHandlerDeps["env"];
    signal: AbortSignal | undefined;
    onTerminated: ReturnType<typeof gitDeliveryTerminationHandler>;
  } {
    return {
      workspace: context.workspace,
      processEnv: this.deps.env,
      signal: context.signal,
      onTerminated: gitDeliveryTerminationHandler({ activityLog: this.log }, context.correlationId),
    };
  }

  public publishAdapter(
    context: DraftDeliveryRunContext,
    workspace: WorkspaceInfo,
  ): ReturnType<typeof createNodeGitPublishAdapter> {
    this.assertWorkspace(context, workspace);
    const verifiedRemoteUrl = this.checkedPushUrl(context);
    return createNodeGitPublishAdapter({
      ...this.adapterDeps(context),
      transport: machineTransport(this.deps, this.log, context.correlationId),
      ...(verifiedRemoteUrl === undefined ? {} : { verifiedRemoteUrl }),
      prepareConnectedPush: this.connectedPush(context, verifiedRemoteUrl),
      beforeRemoteDispatch: () => this.live(context),
      onPreparationFailure: (error: unknown): void => {
        this.preparationFailure(context, error);
      },
    });
  }

  public pullRequestAdapter(
    context: DraftDeliveryRunContext,
  ): ReturnType<typeof createGitPullRequestAdapter> {
    const { processEnv, signal, onTerminated } = this.adapterDeps(context);
    return createGitPullRequestAdapter({
      processEnv,
      signal,
      reportFailure: gitHubPullFailureReporter(this.deps, context.correlationId),
      provider: createGitHubPullProvider(this.deps, {
        workspace: context.workspace,
        correlationId: context.correlationId,
        current: () => this.live(context),
        repositoryDigest: this.boundDigest(context),
        onTerminated,
      }),
    });
  }

  public connectedPush(
    context: DraftDeliveryRunContext,
    expectedRemoteUrl: string | undefined,
  ): ReturnType<typeof createGitHubPushPreparation> {
    return createGitHubPushPreparation(this.deps, {
      workspace: context.workspace,
      correlationId: context.correlationId,
      expectedRemoteUrl,
      current: () => this.live(context),
    });
  }

  public preparationFailure(context: DraftDeliveryRunContext, error: unknown): void {
    this.log.write(
      activityLogEvent(
        GIT_DRAFT_PUSH_PREPARATION_OPERATION,
        { correlationId: context.correlationId, level: "warn", errorKind: "internal" },
        {
          runId: context.runId,
          state: "failed",
          reason: publishPreparationReason(error),
          frames: keikoStackFrames(error),
          causeChain: causeChain(error),
        },
      ),
    );
  }

  public checkedPushUrl(context: DraftDeliveryRunContext): string | undefined {
    if (this.destinations.has(context) && this.live(context)) return this.destinations.get(context);
    this.destinations.delete(context);
    this.record(context, { ok: false, reason: "authority-denied" });
    throw new DraftDeliveryFailure("authority-denied");
  }

  public assertWorkspace(context: DraftDeliveryRunContext, workspace: WorkspaceInfo): void {
    if (canonicalise(workspace) === canonicalise(context.workspace) && this.live(context)) return;
    this.record(context, { ok: false, reason: "authority-denied" });
    throw new DraftDeliveryFailure("authority-denied");
  }

  // An issue-free run's `origin`, verified the way an issue-bound run's repository is: still the
  // remote the run was admitted with (its identity digest unchanged) and still configured with a
  // readable push destination. A canonical GitHub push URL naming that same repository is the one
  // verified remote the publish adapter may dispatch to; on a connected server every push address has
  // to name it. Anything else of a github.com or foreign origin (a local path, ssh, a customer's Git
  // server) is pushed through the pinned `origin` alias (ADR-0085 D1b).
  public async resolveBranchTarget(
    context: DraftDeliveryRunContext,
  ): Promise<DraftBranchTargetResolution> {
    this.destinations.delete(context);
    let result: DraftBranchTargetResolution;
    try {
      result =
        this.originalRoot(context) === undefined
          ? { ok: false, reason: "authority-denied" }
          : await this.resolveBranchDestination(context);
    } catch (error) {
      result = { ok: false, reason: this.live(context) ? "provider-failed" : "authority-denied" };
      recordTargetResolution(this, context, result, error);
      return result;
    }
    this.record(context, result);
    return result;
  }

  private async resolveBranchDestination(
    context: DraftDeliveryRunContext,
  ): Promise<DraftBranchTargetResolution> {
    const deps = this.adapterDeps(context);
    const aliases = await readGitRemoteAliases(deps);
    if (!aliases.includes("origin")) return { ok: false, reason: "remote-drift" };
    const identity = await readVerifiedRepositoryIdentity(deps, context.repositoryDigest, {
      aliases,
      admittedDigest: context.repositoryDigest,
      resolveOrigin: (remoteUrl) => this.observedOrigin(remoteUrl, context),
    });
    if (identity.kind === "local" || identity.digest !== context.repositoryDigest)
      return { ok: false, reason: "remote-drift" };
    const pushUrls = await readGitPushRemoteUrls(deps, "origin");
    if (!this.live(context)) return { ok: false, reason: "authority-denied" };
    if (pushUrls.length === 0) return { ok: false, reason: "remote-drift" };
    const target = await this.verifiedOrigin(deps, identity.kind, context);
    if (!target.ok) return target;
    if (!this.pushesStay(pushUrls, target.origin, context))
      return { ok: false, reason: "remote-drift" };
    this.destinations.set(context, this.pushDestination(pushUrls, identity.kind)?.url);
    return target;
  }

  // A push address recognised as another repository would carry the commit to a server the record
  // never names. On a connected server an unrecognised one would too. github.com keeps its rule: an
  // address Keiko cannot classify, such as an SSH host alias, is the person's own Git configuration.
  // A run on a foreign origin names no repository; only a github.com address is foreign to it.
  private pushesStay(
    pushUrls: readonly string[],
    server: GitHubRepositoryOrigin | undefined,
    context: DraftDeliveryRunContext,
  ): boolean {
    if (server === undefined)
      return pushUrls.every((url) => githubComRepositoryOrigin(url) === undefined);
    const hosted = server.webUrl === GITHUB_COM_WEB_URL;
    const origins = pushUrls.map((url) => githubRepositoryOrigin(this.deps, url));
    return origins.every((origin) =>
      origin === undefined ? hosted : this.remoteMatches(origin, context),
    );
  }

  // The one address a verified push may contact: the canonical github.com spelling, or the address
  // the GitHub Pod binds on a connected server. A run on a foreign origin names no address here and
  // stays a branch push, also when its server is connected while the run is under way; that push
  // then uses the connection, as every push to a connected server does.
  private pushDestination(
    pushUrls: readonly string[],
    kind: "github-origin" | "foreign-origin",
  ): { readonly url: string; readonly origin: GitHubRepositoryOrigin } | undefined {
    const [pushUrl] = pushUrls;
    if (pushUrl === undefined || pushUrls.length > 1) return undefined;
    const hosted = canonicalGitHubPushUrl(pushUrl);
    if (hosted === undefined && kind === "foreign-origin") return undefined;
    const origin = githubRepositoryOrigin(this.deps, hosted ?? pushUrl);
    if (origin === undefined) return undefined;
    // A github.com address that is not canonical is no push destination, as before.
    if (hosted === undefined && origin.webUrl === GITHUB_COM_WEB_URL) return undefined;
    return { url: hosted ?? `${origin.webUrl}/${origin.ownerAndRepo}.git`, origin };
  }

  // A verified GitHub origin also answers its live server and repository, which the run's
  // repository-bound record names (ADR-0086 D13); any other remote answers none. One whose server is
  // no longer connected says so; one that names another repository is drift.
  private async verifiedOrigin(
    deps: ReturnType<DraftDeliveryFactory["adapterDeps"]>,
    kind: "github-origin" | "foreign-origin",
    context: DraftDeliveryRunContext,
  ): Promise<DraftBranchTargetResolution> {
    if (kind !== "github-origin") return { ok: true };
    const origin = await readVerifiedGitHubOrigin(deps, (remoteUrl) =>
      this.observedOrigin(remoteUrl, context),
    );
    if (origin === undefined) return { ok: false, reason: "github-connection-required" };
    return this.remoteMatches(origin, context)
      ? { ok: true, origin }
      : { ok: false, reason: "remote-drift" };
  }

  public async resolveTarget(
    context: DraftDeliveryRunContext,
  ): Promise<DraftDeliveryTargetResolution> {
    this.destinations.delete(context);
    let result: DraftDeliveryTargetResolution;
    try {
      const root = this.originalRoot(context);
      result =
        root === undefined
          ? { ok: false, reason: "authority-denied" }
          : await this.resolveFresh(context, root);
    } catch (error) {
      result = { ok: false, reason: this.live(context) ? "provider-failed" : "authority-denied" };
      this.record(context, result, error);
      return result;
    }
    this.record(context, result);
    return result;
  }

  // An issue-free run on a GitHub origin has no issue to read; it is held to the repository it
  // was admitted with and to the checkout's GitHub grant, which its pull request needs as an
  // issue-bound run's does (ADR-0086 D13). Its push needs neither and never comes through here.
  // Such a run was admitted without that grant, so a missing one is named for what the person can
  // do about it, not reported as withdrawn authority (an issue-bound run could not start without it).
  private issueFreeTarget(
    context: DraftDeliveryRunContext,
    root: string,
    origin: GitHubRepositoryOrigin,
  ): DraftDeliveryTargetResolution {
    const grant = { correlationId: context.correlationId, activityLog: this.log };
    if (!isGitHubIssueReaderAuthorized(this.deps, root, grant))
      return { ok: false, reason: "github-access-required" };
    return { ok: true, origin };
  }

  private async resolveFresh(
    context: DraftDeliveryRunContext,
    root: string,
  ): Promise<DraftDeliveryTargetResolution> {
    const before = await this.readDestination(context, root);
    if (!before.ok) return before;
    const issue = isIssueBoundContext(context)
      ? await this.resolveAcceptedIssue(context, root, before.origin)
      : this.issueFreeTarget(context, root, before.origin);
    if (!issue.ok) return issue;
    const after = await this.readDestination(context, root);
    if (!after.ok) return after;
    if (before.url !== after.url) return { ok: false, reason: "remote-drift" };
    this.destinations.set(context, after.url);
    return issue;
  }

  private async readDestination(
    context: DraftDeliveryRunContext,
    root: string,
  ): Promise<{ ok: true; url: string; origin: GitHubRepositoryOrigin } | TargetFailure> {
    // The REPOSITORY root the issue was read from, never the managed worktree: the worktree lives
    // under the state directory, which the workspace deny list (`.keiko/**`) keeps outside the
    // governed content surface, so evaluating its remote answered `remote-unreadable` and refused
    // every push and pull request of a run that had just committed as `remote-drift` (Coding
    // Workbench run 17, 2026-09-10). A worktree shares its repository's remotes; `originalRoot`
    // already resolved and authorized exactly that root, and `resolveAcceptedIssue` reads the issue
    // through it. The push URL below is still read from the worktree's own Git configuration.
    const fetchRemote = await githubRemoteOriginFor(
      root,
      this.deps,
      this.deps.codingContextGitHubRemoteResolver,
      { activityLog: this.log, correlationId: context.correlationId, signal: context.signal },
    );
    if (!this.live(context, root)) return { ok: false, reason: "authority-denied" };
    if (fetchRemote === undefined) return this.unresolvedOrigin(context);
    if (!this.remoteMatches(fetchRemote, context)) return { ok: false, reason: "remote-drift" };
    const pushUrls = await readGitPushRemoteUrls(this.adapterDeps(context), "origin");
    if (!this.live(context, root)) return { ok: false, reason: "authority-denied" };
    const push = this.pushDestination(pushUrls, "github-origin");
    if (push === undefined || !this.remoteMatches(push.origin, context))
      return { ok: false, reason: "remote-drift" };
    return { ok: true, ...push };
  }

  // `origin` is no GitHub repository now. While it still names the repository the run was admitted
  // with, what is missing is the connection to its server, which the person can restore.
  private async unresolvedOrigin(context: DraftDeliveryRunContext): Promise<TargetFailure> {
    const remoteUrl = await this.readableOrigin(context);
    if (!this.live(context)) return { ok: false, reason: "authority-denied" };
    const kept =
      remoteUrl !== undefined &&
      githubComRepositoryOrigin(remoteUrl) === undefined &&
      remoteNamesGitHubDigest(remoteUrl, context.repositoryDigest);
    return { ok: false, reason: kept ? "github-connection-required" : "remote-drift" };
  }

  // The failed read itself is already on the log (`github-remote.evaluated`, remote-unreadable).
  private async readableOrigin(context: DraftDeliveryRunContext): Promise<string | undefined> {
    return readGitRemoteUrl(this.adapterDeps(context), "origin").catch((error: unknown) => {
      if (error instanceof GitWorktreeReadError) return undefined;
      throw error;
    });
  }

  // Says on the log why the run's `origin` is not recognised.
  private observedOrigin(
    remoteUrl: string,
    { correlationId, signal }: DraftDeliveryRunContext,
  ): GitHubRepositoryOrigin | undefined {
    const observation = { activityLog: this.log, correlationId, signal };
    return githubRepositoryOrigin(
      this.deps,
      remoteUrl,
      unrecognisedOriginRecorder(remoteUrl, observation),
    );
  }

  private remoteMatches(remote: GitHubRepositoryOrigin, context: DraftDeliveryRunContext): boolean {
    return githubOriginDigest(remote) === this.boundDigest(context);
  }

  private boundDigest(context: DraftDeliveryRunContext): string {
    return context.issueBinding?.remoteDigest ?? context.repositoryDigest;
  }

  private async resolveAcceptedIssue(
    context: IssueBoundDraftDeliveryRunContext,
    root: string,
    origin: GitHubRepositoryOrigin,
  ): Promise<DraftDeliveryTargetResolution> {
    const result = await resolveGitHubIssue(this.deps, {
      repositoryRoot: root,
      issueRef: `#${String(context.issueBinding.issueNumber)}`,
      correlationId: context.correlationId,
      signal: context.signal,
    });
    if (!this.live(context, root)) return { ok: false, reason: "authority-denied" };
    if (!result.ok) return resolutionFailure(result);
    if (result.binding.remoteDigest !== context.issueBinding.remoteDigest)
      return { ok: false, reason: "remote-drift" };
    if (canonicalise(result.binding) !== canonicalise(context.issueBinding))
      return { ok: false, reason: "issue-drift" };
    return { ok: true, origin };
  }

  public record(
    context: DraftDeliveryRunContext,
    result: DraftDeliveryTargetResolution | DraftBranchTargetResolution,
    error?: unknown,
  ): void {
    const refused = result.ok ? undefined : loggedTargetReason(context, result.reason);
    this.log.write(
      activityLogEvent(
        GIT_DRAFT_TARGET_RESOLVED_OPERATION,
        {
          correlationId: context.correlationId,
          level: refused === undefined ? "info" : "warn",
          ...(refused === undefined
            ? {}
            : {
                errorKind: error === undefined ? targetResolutionErrorKind(refused) : "internal",
              }),
        },
        {
          runId: context.runId,
          state: result.ok ? "ready" : "blocked",
          reason: refused ?? "completed",
          ...(isIssueBoundContext(context)
            ? { issueBindingDigest: context.issueBinding.bindingDigest }
            : {}),
          ...(error === undefined
            ? {}
            : { frames: keikoStackFrames(error), causeChain: causeChain(error) }),
        },
      ),
    );
  }
}

// The catch of a failed branch-target resolution writes its body-free line through the factory's
// existing target-resolution record; a named function keeps that evidence call explicit at the catch.
function recordTargetResolution(
  factory: DraftDeliveryFactory,
  context: DraftDeliveryRunContext,
  result: DraftBranchTargetResolution,
  error: unknown,
): void {
  factory.record(context, result, error);
}

// A closed `git-publish-*` slug from the publish view, or undefined for anything else — never free
// text, so the preparation line stays body-free whatever an unexpected error carries.
function publishPreparationReason(error: unknown): GitPublishPreparationReason | "unclassified" {
  if (!(error instanceof Error)) return "unclassified";
  return isGitPublishPreparationReason(error.message) ? error.message : "unclassified";
}

function isGitPublishPreparationReason(value: string): value is GitPublishPreparationReason {
  return GIT_PUBLISH_PREPARATION_REASON_SET.has(value);
}
