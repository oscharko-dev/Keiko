import type { WorkspaceInfo, GitDeliveryApprovalClaim } from "@oscharko-dev/keiko-contracts";
import type {
  PrDescriptionApplicationStatus,
  PrDescriptionApplicationReason,
} from "@oscharko-dev/keiko-contracts/runtime/pr-description-application";
import type {
  PrDescriptionArtifact,
  PrDescriptionLanguage,
} from "@oscharko-dev/keiko-contracts/runtime/pr-description";
import type { PrDescription } from "@oscharko-dev/keiko-model-gateway";
import type { WorkbenchDescriptionDraftReview } from "@oscharko-dev/keiko-contracts/runtime/workbench-description-status";
import type { GitPullRequestBodyAdapter, GitPrBody } from "@oscharko-dev/keiko-tools";
import type {
  GitChangeSnapshotService,
  GitChangeSnapshotCaptureInput,
} from "../gitChangeSnapshotService.js";
import type { GitDeliveryMutationDeps } from "./execution.js";
import type { GitDeliveryPullRequestSeams } from "./prExecution.js";
import type { GitDeliveryApprovalBinding, GitDeliveryIssuedApproval } from "./approvalStore.js";

/** Accepted server authority. Generic external PRs do not require a Workbench issue binding. */
export interface PrDescriptionContext {
  readonly workspace: WorkspaceInfo;
  readonly repository: string;
  /** Digest of the server and repository the description belongs to. */
  readonly remoteDigest: string;
  readonly prNumber: number;
  readonly accessScope: object;
  readonly authorityDigest: string;
  readonly correlationId: string;
  /** Origin of a retained Workbench proposal admitted by its exact description grant. */
  readonly originatingRunId?: string;
  /** Identity of the live run supplying Git delivery authority. */
  readonly runId?: string;
  readonly signal?: AbortSignal;
  readonly stillAuthorized: () => boolean;
}
export interface PrDescriptionPreviewRequest {
  readonly language: PrDescriptionLanguage;
  readonly refinement?: string;
}

export type PrDescriptionFailureDetail =
  | "adapter-unavailable"
  | "read-already-exists"
  | "read-base-missing"
  | "read-head-unpublished"
  | "read-validation-error"
  | "read-permission-denied"
  | "read-not-found"
  | "read-rate-limited"
  | "read-provider-unavailable"
  | "read-unknown"
  | "read-invalid-response"
  | "read-body-invalid";
export interface PrDescriptionPreview {
  readonly proposalId: string;
  readonly expiresAt: string;
  readonly status: PrDescriptionApplicationStatus;
  readonly finalBody: string;
  readonly managedRegion: string;
  readonly concurrencyLimitation: string;
}
export type PrDescriptionDraftPreview = WorkbenchDescriptionDraftReview;
export type PrDescriptionApplicationResult =
  | { readonly outcome: "preview"; readonly preview: PrDescriptionPreview }
  | { readonly outcome: "observed"; readonly status: PrDescriptionApplicationStatus }
  | { readonly outcome: "blocked"; readonly reason: PrDescriptionApplicationReason };
/**
 * What an approved apply settles to: the provider state it observed, or the reason it was blocked.
 * Every internal failure already normalizes to `blocked`, so an apply never answers with a preview.
 */
export type PrDescriptionExecutionResult = Extract<
  PrDescriptionApplicationResult,
  { readonly outcome: "observed" | "blocked" }
>;
export interface PrDescriptionServiceOptions {
  readonly context: () => PrDescriptionContext | undefined;
  readonly snapshots: GitChangeSnapshotService;
  readonly generation: Omit<
    PrDescription.PrDescriptionDeps,
    "resolveSnapshot" | "revalidateAuthority"
  >;
  readonly adapter: (context: PrDescriptionContext) => GitPullRequestBodyAdapter | undefined;
  readonly mutationDeps: GitDeliveryMutationDeps;
  readonly execution: GitDeliveryPullRequestSeams;
  /** Existing durable delivery owner validates current authority/revision and retains only this receipt. */
  readonly recordStatus: (
    context: PrDescriptionContext,
    status: PrDescriptionApplicationStatus,
  ) => boolean;
  readonly readStatus: (
    context: PrDescriptionContext,
  ) => PrDescriptionApplicationStatus | undefined;
}
export interface PreparedPrDescription {
  readonly context: PrDescriptionContext;
  readonly captureInput: GitChangeSnapshotCaptureInput;
  readonly snapshotReference: string;
  readonly artifact: PrDescriptionArtifact;
  readonly previous: GitPrBody;
  readonly review: PrDescriptionPreview;
  readonly approvalBinding: GitDeliveryApprovalBinding;
  approval?: GitDeliveryApprovalClaim;
}
export interface PrDescriptionApplicationService {
  preview(request: unknown): Promise<PrDescriptionApplicationResult>;
  /** Holds an already-generated Chat artifact as the exact proposal; never calls the model. */
  previewArtifact(artifact: PrDescriptionArtifact): Promise<PrDescriptionApplicationResult>;
  /** Holds a generated draft that has no real PR target; this never creates apply authority. */
  holdDraftArtifact(
    artifact: PrDescriptionArtifact,
    now: number,
    correlationId?: string,
  ): PrDescriptionDraftPreview | undefined;
  reviewDraft(proposalId: string): PrDescriptionDraftPreview | undefined;
  /** Checks cache membership for routing. Service effects independently revalidate authority. */
  hasHeldApplication(proposalId: string, snapshotDigest: string): boolean;
  review(proposalId: string): PrDescriptionPreview | undefined;
  issueApproval(proposalId: string): GitDeliveryIssuedApproval | undefined;
  matchesApproval(proposalId: string): boolean;
  consumeApproval(proposalId: string): object | undefined;
  executeApproved(
    proposalId: string,
    lease: object,
    guard?: { readonly check: () => boolean; readonly signal?: AbortSignal },
  ): Promise<PrDescriptionExecutionResult>;
  reconcile(): Promise<PrDescriptionApplicationResult>;
  invalidate(): void;
}
export class PrDescriptionFailure extends Error {
  /** A closed detail word behind a generic reason -- which provider read or validation failed --
   * carried onto the `git.pr-description` activity log line by `logDescription`. Never free text. */
  public readonly detail?: PrDescriptionFailureDetail;
  public constructor(
    public readonly reason: PrDescriptionApplicationReason,
    options?: ErrorOptions & { readonly detail?: PrDescriptionFailureDetail },
  ) {
    super(reason, options);
    this.name = "PrDescriptionFailure";
    if (options?.detail !== undefined) this.detail = options.detail;
  }
}
