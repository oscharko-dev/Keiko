import {
  githubResponseFailure,
  type GitHubConnectionFailure,
} from "../github-connection-verification.js";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import { projectGitHubAuthoredText } from "./authoredText.js";
import { githubPullSnapshot, type GitHubListSnapshot } from "./fileListSnapshot.js";
import type {
  GitHubHttpReadResult,
  GitHubReadBinding,
  GitHubReadProviderOptions,
} from "./provider.js";
import type { GitHubReadRefusal } from "./refusals.js";
import { githubPullVerificationRequest, type GitHubOperationRequest } from "./requests.js";
import {
  resolveGitHubRepository,
  unresolvedGitHubRepositoryReason,
  type GitHubRepository,
} from "./repositoryScope.js";
import type { GitHubTemplateSubject } from "./reviewTemplates.js";

export type GitHubReviewRead = (request: GitHubOperationRequest) => Promise<GitHubHttpReadResult>;
export type GitHubReviewReadTool =
  | "github.review-audit"
  | "github.review-templates"
  | "github.review-summary"
  | "github.stage-review"
  | "github.reply-to-review-comment";

export interface GitHubReviewPull extends GitHubTemplateSubject {
  readonly number: number;
  readonly snapshot: GitHubListSnapshot;
  readonly authorId: number;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
  /**
   * The author's title as untrusted text, with hidden content and credential shapes removed. It is
   * absent when GitHub sent none or when it repeats the connection's own credential.
   */
  readonly title?: GitHubReviewPullTitle;
}

interface GitHubReviewPullTitle {
  readonly text: string;
  readonly authorAssociation: string;
}

type CredentialProbe = ((text: string) => boolean) | undefined;

export function gitHubJsonObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

/** A refused read and, for a rate limit, when GitHub allows the next one. */
export interface GitHubReviewReadRefusal {
  readonly reason: GitHubReadRefusal;
  readonly resetAt?: number;
  readonly retryAfterSeconds?: number;
}

type GitHubReviewReadReply =
  Extract<GitHubHttpReadResult, { kind: "response" }> | GitHubReviewReadRefusal;

function refusedRead(failure: GitHubConnectionFailure): GitHubReviewReadRefusal {
  const resetAt = "resetAt" in failure ? failure.resetAt : undefined;
  const retryAfterSeconds = "retryAfterSeconds" in failure ? failure.retryAfterSeconds : undefined;
  return {
    reason: failure.reason,
    ...(resetAt === undefined ? {} : { resetAt }),
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  };
}

/** A refusal's timing facts for the model, so it does not retry before GitHub allows it. */
export function gitHubRefusalTiming(refusal: GitHubReviewReadRefusal): CatalogJsonObject {
  return {
    ...(refusal.resetAt === undefined ? {} : { resetAt: refusal.resetAt }),
    ...(refusal.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: refusal.retryAfterSeconds }),
  };
}

/** The `author_association` values of an account that may decide a pull request's review state. */
const WRITE_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * The one writer rule of every review count: only an owner, member or collaborator decides. The
 * review audit and the review summary both use it, so they never disagree on one pull request.
 */
export function isGitHubReviewWriter(associationValue: unknown): boolean {
  return WRITE_ASSOCIATIONS.has(String(associationValue));
}

export function gitHubReviewReadReply(response: GitHubHttpReadResult): GitHubReviewReadReply {
  if (response.kind === "stale-connection") return { reason: "connection-changed" };
  const failure = githubResponseFailure(response);
  if (failure !== undefined) return refusedRead(failure);
  return response.kind !== "response" || response.truncated === true
    ? { reason: "github-response-unavailable" }
    : response;
}

function gitHubCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function pullTitle(
  row: Readonly<Record<string, unknown>>,
  exposesCredential: CredentialProbe,
): Pick<GitHubReviewPull, "title"> {
  if (typeof row.title !== "string") return {};
  const fact = projectGitHubAuthoredText(row.title, row.author_association, 512);
  const reflected = [row.title, fact.text].some((text) => exposesCredential?.(text) === true);
  return reflected || fact.text.length === 0
    ? {}
    : { title: { text: fact.text, authorAssociation: fact.authorAssociation } };
}

function parsePull(
  body: unknown,
  repository: GitHubRepository,
  number: number,
  exposesCredential: CredentialProbe,
): GitHubReviewPull | undefined {
  const row = gitHubJsonObject(body);
  const snapshot = githubPullSnapshot(body);
  if (row?.number !== number || snapshot === undefined) return undefined;
  const metadata = pullMetadata(row);
  const counts = pullCounts(row);
  if (metadata === undefined || counts === undefined) return undefined;
  return {
    repository,
    number,
    snapshot,
    ...metadata,
    ...counts,
    ...pullTitle(row, exposesCredential),
  };
}

function pullMetadata(
  row: Readonly<Record<string, unknown>>,
): Pick<GitHubReviewPull, "branch" | "authorId" | "state" | "merged" | "labels"> | undefined {
  const branch = gitHubJsonObject(row.base)?.ref;
  const authorId = gitHubCount(gitHubJsonObject(row.user)?.id);
  const { state } = row;
  if (
    typeof branch !== "string" ||
    branch.length === 0 ||
    branch.length > 1024 ||
    authorId === undefined ||
    (state !== "open" && state !== "closed")
  )
    return undefined;
  return { branch, authorId, state, merged: row.merged === true, labels: pullLabels(row.labels) };
}

export function sameGitHubReviewBase(left: GitHubReviewPull, right: GitHubReviewPull): boolean {
  return left.snapshot.base === right.snapshot.base && left.branch === right.branch;
}

function pullCounts(
  row: Readonly<Record<string, unknown>> | undefined,
): Pick<GitHubReviewPull, "files" | "additions" | "deletions"> | undefined {
  const files = gitHubCount(row?.changed_files);
  const additions = gitHubCount(row?.additions);
  const deletions = gitHubCount(row?.deletions);
  return files === undefined || additions === undefined || deletions === undefined
    ? undefined
    : { files, additions, deletions };
}

function pullLabels(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((label: unknown) => {
    const name = gitHubJsonObject(label)?.name;
    return typeof name === "string" ? [name] : [];
  });
}

export async function readGitHubReviewPull(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  number: number,
): Promise<GitHubReviewPull | { readonly reason: GitHubReadRefusal }> {
  const response = gitHubReviewReadReply(
    await read(githubPullVerificationRequest(repository, number)),
  );
  if ("reason" in response) return response;
  const pull = parsePull(response.body, repository, number, response.exposesCredential);
  if (pull === undefined) return { reason: "github-response-unavailable" };
  return response.exposesCredential?.(pull.branch) === true ||
    redactCredentialShapes(pull.branch, [], true) !== pull.branch
    ? { reason: "credential-reflected" }
    : pull;
}

export interface GitHubReviewAccess {
  readonly binding: GitHubReadBinding;
  readonly read: GitHubReviewRead;
  readonly pull: GitHubReviewPull;
  readonly args: CatalogJsonObject;
}

function positivePullNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export async function resolveGitHubReviewAccess<Context extends ManagedMcpInvocationContext>(
  options: Pick<
    GitHubReadProviderOptions<Context>,
    "binding" | "selectArguments" | "request" | "foreignTarget"
  >,
  operation: GitHubReviewReadTool,
  requested: CatalogJsonObject,
  context: Context,
): Promise<GitHubReviewAccess | { readonly reason: GitHubReadRefusal }> {
  if (options.foreignTarget?.(context) !== undefined) return { reason: "repository-outside-scope" };
  const binding = options.binding(context);
  if (binding === undefined) return { reason: "connector-scope-missing" };
  const selected = options.selectArguments?.(requested, context, operation);
  const args = selected ?? requested;
  const { number } = args;
  if (selected === null || !positivePullNumber(number)) return { reason: "invalid-arguments" };
  const target = resolveGitHubRepository(binding.scope, args.repository);
  if (target === undefined) return { reason: unresolvedGitHubRepositoryReason(args.repository) };
  const read: GitHubReviewRead = (query) => {
    context.signal.throwIfAborted();
    return context.beforeEffect()
      ? options.request(binding, query, context)
      : Promise.resolve({ kind: "stale-connection" });
  };
  const pull = await readGitHubReviewPull(read, target, number);
  return "reason" in pull ? pull : { args, binding, pull, read };
}
