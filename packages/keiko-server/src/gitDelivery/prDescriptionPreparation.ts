import { PrDescription } from "@oscharko-dev/keiko-model-gateway";
import { canonicalise, redact, sha256Hex } from "@oscharko-dev/keiko-security";
import { isGitChangeSnapshot } from "@oscharko-dev/keiko-contracts/runtime/git-change-snapshot";
import {
  PR_DESCRIPTION_LANGUAGES,
  prDescriptionArtifactDigestFields,
} from "@oscharko-dev/keiko-contracts/runtime/pr-description";
import {
  PR_DESCRIPTION_CONCURRENCY_LIMITATION,
  PR_DESCRIPTION_PROPOSAL_RETENTION_MAX_AGE_MS,
} from "@oscharko-dev/keiko-contracts/runtime/pr-description-application";
import type { PrDescriptionApplicationBinding } from "@oscharko-dev/keiko-contracts/runtime/pr-description-application";
import { isGitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import {
  GITHUB_ISSUE_NUMBER_MAX,
  isGitHubOwnerAndRepo,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { validGitPrBodyText, type GitPrBody } from "@oscharko-dev/keiko-tools";
import { codingWorkbenchRemoteDigest } from "../coding-context/githubIssueResolution.js";
import { newReferenceId } from "../reference-id.js";
import { reconcilePrDescriptionRegion } from "./prDescriptionRegion.js";
import { applicationStatus } from "./prDescriptionProjection.js";
import {
  PrDescriptionFailure,
  type PrDescriptionContext,
  type PrDescriptionServiceOptions,
  type PrDescriptionPreviewRequest,
  type PreparedPrDescription,
} from "./prDescriptionTypes.js";

export function parsePrDescriptionPreviewRequest(
  value: unknown,
): PrDescriptionPreviewRequest | undefined {
  if (!previewRecord(value)) return undefined;
  const input = value;
  if (Reflect.ownKeys(input).some((key) => key !== "language" && key !== "refinement"))
    return undefined;
  if (
    Object.keys(input).some(
      (key) => !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key) ?? {}, "value"),
    )
  )
    return undefined;
  if (
    !PR_DESCRIPTION_LANGUAGES.includes(input.language as (typeof PR_DESCRIPTION_LANGUAGES)[number])
  )
    return undefined;
  if (
    input.refinement !== undefined &&
    (typeof input.refinement !== "string" || Buffer.byteLength(input.refinement, "utf8") > 4096)
  )
    return undefined;
  return {
    language: input.language as PrDescriptionPreviewRequest["language"],
    ...(input.refinement === undefined ? {} : { refinement: input.refinement }),
  };
}
export function validDescriptionContext(context: PrDescriptionContext): boolean {
  return (
    isGitHubOwnerAndRepo(context.repository) &&
    Number.isSafeInteger(context.prNumber) &&
    context.prNumber > 0 &&
    context.prNumber <= GITHUB_ISSUE_NUMBER_MAX &&
    /^[a-f0-9]{64}$/u.test(context.authorityDigest) &&
    context.stillAuthorized() &&
    context.signal?.aborted !== true
  );
}
export function sameDescriptionContext(a: PrDescriptionContext, b: PrDescriptionContext): boolean {
  return (
    a.accessScope === b.accessScope &&
    a.authorityDigest === b.authorityDigest &&
    a.repository === b.repository &&
    a.prNumber === b.prNumber &&
    a.workspace.root === b.workspace.root &&
    a.originatingRunId === b.originatingRunId &&
    a.runId === b.runId
  );
}
export function assertSafeDescriptionBody(
  options: PrDescriptionServiceOptions,
  body: string,
): void {
  if (
    !validGitPrBodyText(body) ||
    redact(body) !== body ||
    options.mutationDeps.redactor(body) !== body
  )
    throw new PrDescriptionFailure("unsafe-content");
}
export async function readDescriptionBody(
  options: PrDescriptionServiceOptions,
  context: PrDescriptionContext,
): Promise<GitPrBody> {
  if (!validDescriptionContext(context)) throw new PrDescriptionFailure("authority-denied");
  const adapter = options.adapter(context);
  if (adapter === undefined)
    throw new PrDescriptionFailure("provider-failed", { detail: "adapter-unavailable" });
  const read = await adapter.readPullRequestBody({
    ownerAndRepo: context.repository,
    prExternalId: String(context.prNumber),
  });
  if (!validDescriptionContext(context)) throw new PrDescriptionFailure("authority-denied");
  // Rehearsal run-20 (#3390): a bare `provider-failed` could not say which read failed or why; the
  // adapter's closed reason travels as the failure's `detail` onto the activity log line.
  if (!read.ok)
    throw new PrDescriptionFailure("provider-failed", { detail: `read-${read.reason}` });
  if (!validReadBody(read.value, context))
    throw new PrDescriptionFailure("provider-failed", { detail: "read-body-invalid" });
  if (read.value.identity.state !== "open") throw new PrDescriptionFailure("stale-pr");
  assertSafeDescriptionBody(options, read.value.body);
  return structuredClone(read.value);
}
function captureInput(
  context: PrDescriptionContext,
  previous: GitPrBody,
  artifactBinding?: PreparedPrDescription["artifact"]["binding"],
): PreparedPrDescription["captureInput"] {
  return {
    workspace: context.workspace,
    accessScope: context.accessScope,
    correlationId: context.correlationId,
    baseRef: artifactBinding?.baseRef ?? previous.identity.baseSha,
    headRef: artifactBinding?.headRef ?? previous.identity.headSha,
    expectedHeadSha: previous.identity.headSha,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  };
}
function generationAuthorityRevalidator(
  options: PrDescriptionServiceOptions,
  context: PrDescriptionContext,
  reference: string,
  input: PreparedPrDescription["captureInput"],
): PrDescription.PrDescriptionDeps["revalidateAuthority"] {
  return async (authority, signal): Promise<boolean> => {
    if (
      signal.aborted ||
      authority.authorityDigest !== context.authorityDigest ||
      authority.correlationId !== context.correlationId ||
      !validDescriptionContext(context)
    ) {
      return false;
    }
    const current = await options.snapshots.recheck(reference, { ...input, signal });
    return current.state === "current" && validDescriptionContext(context);
  };
}

function generationSnapshotResolver(
  options: PrDescriptionServiceOptions,
  context: PrDescriptionContext,
  reference: string,
): PrDescription.PrDescriptionDeps["resolveSnapshot"] {
  return (supplied, signal) => {
    if (supplied !== reference || signal.aborted || !validDescriptionContext(context))
      return Promise.resolve(undefined);
    const content = options.snapshots.read(reference, context.accessScope, context.correlationId);
    return Promise.resolve(
      content === undefined
        ? undefined
        : {
            snapshot: content.snapshot,
            evidence: content.files.map((file) => ({
              evidenceId: file.evidenceId,
              text: JSON.stringify(file),
            })),
          },
    );
  };
}

async function generate(
  options: PrDescriptionServiceOptions,
  context: PrDescriptionContext,
  request: PrDescriptionPreviewRequest,
  reference: string,
  input: PreparedPrDescription["captureInput"],
): Promise<PrDescription.PrDescriptionGenerationResult> {
  return await PrDescription.generatePrDescription(
    {
      ...request,
      snapshotReference: reference,
      authority: { authorityDigest: context.authorityDigest, correlationId: context.correlationId },
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    },
    {
      ...options.generation,
      revalidateAuthority: generationAuthorityRevalidator(options, context, reference, input),
      resolveSnapshot: generationSnapshotResolver(options, context, reference),
    },
  );
}
function bindingFor(
  context: PrDescriptionContext,
  previous: GitPrBody,
  artifact: PreparedPrDescription["artifact"],
  body: ReturnType<typeof reconcilePrDescriptionRegion>,
): PrDescriptionApplicationBinding {
  const identity = previous.identity;
  return {
    repositoryId: artifact.binding.repositoryId,
    remoteDigest: codingWorkbenchRemoteDigest(context.repository),
    repository: identity.repository,
    prNumber: identity.number,
    prExternalId: identity.externalId,
    baseRef: identity.baseRef,
    baseSha: identity.baseSha,
    headRepository: identity.headRepository,
    headRef: identity.headRef,
    headSha: identity.headSha,
    isDraft: identity.isDraft,
    snapshotDigest: artifact.binding.snapshotDigest,
    draftDigest: artifact.artifactDigest,
    renderingVersion: artifact.renderingVersion,
    expectedBodyDigest: sha256Hex(previous.body),
    outsideRegionDigest: body.outsideRegionDigest,
    finalBodyDigest: sha256Hex(body.finalBody),
    providerUpdatedAt: previous.updatedAt,
  };
}
/**
 * B2-8 (wave-3 W3-4 item 3) — pins the freshly captured reference against unrelated LRU eviction
 * for the duration of `body`, and releases it immediately if `body` throws before the resulting
 * proposal is ever held (and therefore before anything else would release it). A `body` that
 * resolves is expected to return a `PreparedPrDescription` carrying this same `reference`; the
 * caller that goes on to hold that proposal (`prDescriptionService.ts`) owns releasing it from
 * that point on.
 */
async function withReservedSnapshot<T>(
  options: PrDescriptionServiceOptions,
  context: PrDescriptionContext,
  reference: string,
  body: () => Promise<T>,
): Promise<T> {
  const reserved =
    options.snapshots.reserve?.(reference, context.accessScope, context.correlationId) ?? true;
  if (!reserved) {
    throw new PrDescriptionFailure("stale-snapshot");
  }
  try {
    return await body();
  } catch (error) {
    options.snapshots.release?.(reference, context.accessScope, context.correlationId);
    throw error;
  }
}
export async function prepareDescription(
  options: PrDescriptionServiceOptions,
  context: PrDescriptionContext,
  request: PrDescriptionPreviewRequest,
  now: number,
): Promise<PreparedPrDescription> {
  const previous = await readDescriptionBody(options, context);
  const input = captureInput(context, previous);
  const captured = await options.snapshots.capture(input);
  const snapshot = captured.snapshot;
  if (
    !isGitChangeSnapshot(snapshot) ||
    captured.reference === undefined ||
    snapshot.baseSha !== previous.identity.baseSha ||
    snapshot.headSha !== previous.identity.headSha ||
    snapshot.remoteDigest !== codingWorkbenchRemoteDigest(context.repository)
  )
    throw new PrDescriptionFailure("stale-snapshot");
  const reference = captured.reference;
  return withReservedSnapshot(options, context, reference, async () => {
    const generated = await generate(options, context, request, reference, input);
    if (generated.status === "unavailable" && generated.reason === "authority-denied") {
      throw new PrDescriptionFailure("authority-denied");
    }
    // #3384 B5-12: a "failed"-outcome artifact still exists (unlike a genuine
    // `status !== "generated"` provider unavailability) and carries the bilingual "generation did
    // not complete — refresh or retry" guidance baked into its own markdown (render.ts's
    // LABELS.failed). Falling through to `finishPreparation` — exactly like
    // `prepareDescriptionArtifact` already does — surfaces that specific guidance through
    // `review.finalBody`/`status` instead of discarding it behind a bare "provider-failed" block.
    if (generated.status !== "generated") throw new PrDescriptionFailure("provider-failed");
    return finishPreparation({
      options,
      context,
      previous,
      input,
      reference,
      artifact: generated.artifact,
      expiresAt: retainedProposalExpiry(now, snapshot.expiresAt),
      now,
    });
  });
}

/**
 * How long this proposal stays reviewable: the retention window, but never past the snapshot it is
 * bound to. The snapshot is an independent ceiling — a proposal whose evidence has lapsed must not
 * be reviewable however much retention is left.
 */
function retainedProposalExpiry(now: number, snapshotExpiresAt: string): number {
  return Math.min(
    now + PR_DESCRIPTION_PROPOSAL_RETENTION_MAX_AGE_MS,
    Date.parse(snapshotExpiresAt),
  );
}

export async function prepareDescriptionArtifact(
  options: PrDescriptionServiceOptions,
  context: PrDescriptionContext,
  artifact: PreparedPrDescription["artifact"],
  now: number,
): Promise<PreparedPrDescription> {
  const previous = await readDescriptionBody(options, context);
  if (
    artifact.binding.baseRef !== previous.identity.baseRef ||
    artifact.binding.headRef !== previous.identity.headRef
  ) {
    throw new PrDescriptionFailure("stale-snapshot");
  }
  const input = captureInput(context, previous, artifact.binding);
  const captured = await options.snapshots.capture(input);
  const snapshot = captured.snapshot;
  if (
    !isGitChangeSnapshot(snapshot) ||
    captured.reference === undefined ||
    snapshot.baseSha !== previous.identity.baseSha ||
    snapshot.headSha !== previous.identity.headSha ||
    snapshot.remoteDigest !== codingWorkbenchRemoteDigest(context.repository) ||
    artifact.binding.repositoryId !== snapshot.repositoryId ||
    artifact.binding.snapshotDigest !== snapshot.snapshotDigest
  ) {
    throw new PrDescriptionFailure("stale-snapshot");
  }
  const reference = captured.reference;
  return withReservedSnapshot(options, context, reference, () =>
    Promise.resolve(
      finishPreparation({
        options,
        context,
        previous,
        input,
        reference,
        artifact,
        expiresAt: retainedProposalExpiry(now, snapshot.expiresAt),
        now,
      }),
    ),
  );
}
interface FinishPreparationInput {
  readonly options: PrDescriptionServiceOptions;
  readonly context: PrDescriptionContext;
  readonly previous: GitPrBody;
  readonly input: PreparedPrDescription["captureInput"];
  readonly reference: string;
  readonly artifact: PreparedPrDescription["artifact"];
  readonly expiresAt: number;
  readonly now: number;
}
function finishPreparation({
  options,
  context,
  previous,
  input,
  reference,
  artifact,
  expiresAt,
  now,
}: FinishPreparationInput): PreparedPrDescription {
  const region = preparedRegion(options, previous, artifact);
  const binding = bindingFor(context, previous, artifact, region);
  // A governed pull request window persists it as a reference (#3557 review).
  const proposalId = newReferenceId({
    kind: "pr-description-proposal",
    correlationId: context.correlationId,
  });
  const completeness = artifact.outcome === "complete" ? "complete" : artifact.outcome;
  const status = applicationStatus(
    binding,
    completeness === "failed" ? "fallback" : completeness,
    "approval-required",
    "none",
    now,
  );
  return {
    context,
    captureInput: input,
    snapshotReference: reference,
    artifact,
    previous,
    review: {
      proposalId,
      expiresAt: new Date(expiresAt).toISOString(),
      status,
      finalBody: region.finalBody,
      managedRegion: artifact.markdown,
      concurrencyLimitation: PR_DESCRIPTION_CONCURRENCY_LIMITATION,
    },
    approvalBinding: {
      projectId: binding.repositoryId,
      operation: "pr-description-apply",
      command: { kind: "pr-description-apply", binding },
      proposalId,
      envelopeDigest: context.authorityDigest,
      ...(context.runId === undefined ? {} : { runId: context.runId }),
    },
  };
}

function validReadBody(body: GitPrBody, context: PrDescriptionContext): boolean {
  return (
    isGitPullRequestIdentity(body.identity) &&
    body.identity.number === context.prNumber &&
    body.identity.repository.toLowerCase() === context.repository.toLowerCase() &&
    typeof body.updatedAt === "string" &&
    Number.isFinite(Date.parse(body.updatedAt))
  );
}

function previewRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function preparedRegion(
  options: PrDescriptionServiceOptions,
  previous: GitPrBody,
  artifact: PreparedPrDescription["artifact"],
): ReturnType<typeof reconcilePrDescriptionRegion> {
  if (
    sha256Hex(canonicalise(prDescriptionArtifactDigestFields(artifact))) !== artifact.artifactDigest
  )
    throw new PrDescriptionFailure("unsafe-content");
  assertSafeDescriptionBody(options, artifact.markdown);
  let region: ReturnType<typeof reconcilePrDescriptionRegion>;
  try {
    region = reconcilePrDescriptionRegion(previous.body, artifact.markdown);
  } catch (error) {
    throw new PrDescriptionFailure("malformed-region", { cause: error });
  }
  assertSafeDescriptionBody(options, region.finalBody);
  return region;
}
