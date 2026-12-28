// What a push from the Git window would send, derived on the server for the person to read, and
// derived again when they confirm and right before it goes. The digest covers every shown fact but
// the uncommitted changes, plus the connection the credential comes from: a difference in any of
// them refuses instead of sending.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  GIT_PERSON_SEND_MAX_COMMITS,
  gitPushTrackingWitness,
  type GitPersonPushReview,
  type GitPersonSendCommit,
  type GitPersonSendRefusal,
} from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import { withHiddenCharactersMarked } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  defaultGitProcessRunner,
  GIT_BASE_ARGS,
  type GitProcessResult,
} from "@oscharko-dev/keiko-git";
import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { GitPushCommand, GitWorktreeSnapshot } from "@oscharko-dev/keiko-tools";
import { readGitDefaultBranch } from "@oscharko-dev/keiko-tools";
import {
  readGitFetchRemoteUrl,
  readGitLocalPushStepPaths,
  readGitRemoteUrl,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { UiHandlerDeps } from "../deps.js";
import { observedGitRunner } from "../gitProcessActivity.js";
import type { GitHubWorkspaceBinding } from "../github/workspaceBinding.js";
import { logCommandTermination } from "../process-log-sink.js";
import { readPushDestinations, reviewDestinations } from "./gitDestinationReview.js";
import {
  connectionIdentity,
  matchesTarget,
  reviewGitHubPushDestination,
  type GitHubPushDestination,
} from "./githubPushPreparation.js";
import { governedPublishRefusal, type GitDeliveryPublishSeams } from "./pushExecution.js";
import { connectedFetchUrl, fetchedBranchHeads } from "./fetchedBranchHeads.js";

const READ_TIMEOUT_MS = 30_000;
const MAX_SUBJECT_CHARS = 160;

export interface PersonReviewContext {
  readonly deps: UiHandlerDeps;
  readonly workspace: WorkspaceInfo;
  readonly correlationId: string;
  readonly sink: ServerLogSink;
}

export interface PersonPushFacts {
  readonly review: GitPersonPushReview;
  /** The address list the person confirmed; the push goes to exactly these or not at all. */
  readonly urls: readonly string[];
  /** The connection they confirmed (`connectionIdentity`), compared where the push is prepared. */
  readonly connection: string;
}

export function gitReadDeps(
  context: PersonReviewContext,
): Parameters<typeof readPushDestinations>[0] {
  return {
    workspace: context.workspace,
    processEnv: process.env,
    onTerminated: (evidence): void => {
      logCommandTermination(context.sink, context.correlationId, evidence);
    },
  };
}

export type GitRead = (
  args: readonly string[],
  expectedExitCodes?: readonly number[],
) => Promise<GitProcessResult>;

export function gitRead(context: PersonReviewContext): GitRead {
  const run = observedGitRunner(defaultGitProcessRunner, context.sink, context.correlationId);
  const { root } = context.workspace;
  // The push sends real objects, so the review never follows a local replacement ref.
  return (args, expectedExitCodes = [0]) =>
    run([...GIT_BASE_ARGS, "--no-replace-objects", "-C", root, ...args], {
      cwd: root,
      maxBytes: 262_144,
      timeoutMs: READ_TIMEOUT_MS,
      expectedExitCodes,
    });
}

function answered(result: GitProcessResult): string {
  if (result.exitCode !== 0 || result.truncated) throw new Error("git-person-review-unreadable");
  return result.stdout.trim();
}

/** A name from the repository as the window shows it: whole, with nothing hidden in it. */
export function shownName(context: PersonReviewContext, name: string): string {
  const redacted = context.deps.redactor(name);
  return withHiddenCharactersMarked(typeof redacted === "string" ? redacted : "");
}

/** Free text from the repository or the person, shown the same way but bounded. */
export function shownText(context: PersonReviewContext, text: string): string {
  const line = shownName(context, text);
  return line.length > MAX_SUBJECT_CHARS ? `${line.slice(0, MAX_SUBJECT_CHARS)}…` : line;
}

interface ServerBranch {
  readonly state: GitPersonPushReview["targetState"];
  /** What the server is known to have already; absent when Keiko cannot tell. */
  readonly exclude?: readonly string[];
  /** The branch on the server already stands where this push would put it. */
  readonly upToDate?: boolean;
  readonly behind: boolean;
}

/**
 * Whether a fetch here brings every branch of the server to where Keiko looks. A clone of one
 * branch, an exclusion or a mapping to another place does not.
 */
export async function followsEveryBranch(read: GitRead, remoteAlias: string): Promise<boolean> {
  const found = await read(["config", "--get-all", `remote.${remoteAlias}.fetch`], [0, 1]);
  const mappings = found.stdout.split("\n").map((mapping) => mapping.trim().replace(/^\+/u, ""));
  return (
    mappings.includes(`refs/heads/*:refs/remotes/${remoteAlias}/*`) &&
    !mappings.some((mapping) => mapping.startsWith("^"))
  );
}

/** `refs/remotes/team/*` holds the branches of a remote `team/x` too, and the other way round. */
export async function sharesItsRefs(read: GitRead, remoteAlias: string): Promise<boolean> {
  const aliases = (await read(["remote"])).stdout.split("\n").filter((alias) => alias !== "");
  return aliases.some(
    (alias) => alias.startsWith(`${remoteAlias}/`) || remoteAlias.startsWith(`${alias}/`),
  );
}

/** A local graft changes which commits Git counts, but never which ones it sends. */
async function hasGrafts(read: GitRead, root: string): Promise<boolean> {
  return existsSync(
    resolve(root, answered(await read(["rev-parse", "--git-path", "info/grafts"]))),
  );
}

async function readServerBranch(
  read: GitRead,
  context: PersonReviewContext,
  command: GitPushCommand,
  binding: GitHubWorkspaceBinding,
): Promise<ServerBranch> {
  if (
    (await hasGrafts(read, context.workspace.root)) ||
    (await sharesItsRefs(read, command.remoteAlias))
  )
    return UNKNOWN_BRANCH;
  const fetched = await fetchedBranchHeads(read, { context, alias: command.remoteAlias, binding });
  if (fetched === undefined) return UNKNOWN_BRANCH;
  const tracking = fetched.heads.get(command.remoteBranchName);
  const exclude = ["--not", ...new Set(fetched.heads.values())];
  if (tracking === undefined) {
    return fetched.complete && (await followsEveryBranch(read, command.remoteAlias))
      ? { state: "new", exclude, behind: false }
      : UNKNOWN_BRANCH;
  }
  if (tracking === command.verifiedCommitSha)
    return { state: "known", upToDate: true, exclude: ["--not", tracking], behind: false };
  const missing = answered(
    await read(["rev-list", "--count", `${command.verifiedCommitSha}..${tracking}`]),
  );
  const ahead = answered(
    await read(["rev-list", "--count", `${tracking}..${command.verifiedCommitSha}`]),
  );
  return {
    state: "known",
    ...(fetched.complete ? { exclude } : {}),
    behind: missing !== "0",
    upToDate: ahead === "0",
  };
}

const UNKNOWN_BRANCH: ServerBranch = { state: "unknown", behind: false };

interface LeavingCommits {
  readonly count?: number;
  readonly commits: readonly GitPersonSendCommit[];
}

async function readLeavingCommits(
  context: PersonReviewContext,
  read: GitRead,
  head: string,
  exclude: readonly string[],
): Promise<LeavingCommits> {
  const count = Number(answered(await read(["rev-list", "--count", head, ...exclude])));
  const listed = answered(
    await read([
      "-c",
      "i18n.logOutputEncoding=UTF-8",
      "log",
      "--no-color",
      // A repository's `log.showSignature` would start its configured signature program.
      "--no-show-signature",
      `--max-count=${String(GIT_PERSON_SEND_MAX_COMMITS)}`,
      // Git cuts the subject: one of many kilobytes would fill the bounded answer by itself.
      "--pretty=tformat:%H %<(200,trunc)%s",
      head,
      ...exclude,
    ]),
  );
  const commits = listed
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [id = "", ...subject] = line.split(" ");
      return { id: id.slice(0, 12), subject: shownText(context, subject.join(" ").trimEnd()) };
    });
  return { count, commits };
}

/** A pre-push hook or Git LFS set up here: the isolated push runs neither, and the person is told. */
async function skipsLocalPushSteps(context: PersonReviewContext): Promise<boolean> {
  const paths = await readGitLocalPushStepPaths(gitReadDeps(context));
  return paths.some((path) => existsSync(resolve(context.workspace.root, path)));
}

const ADDRESS_REFUSALS = {
  "destination-too-long": "address-unclear",
  "destination-ambiguous": "address-unclear",
  "destination-not-allowed": "address-unclear",
  "no-remote": "no-remote",
} as const satisfies Readonly<Record<string, GitPersonSendRefusal>>;

export function githubRefusal(
  target: GitHubPushDestination | undefined,
): GitPersonSendRefusal | undefined {
  if (target?.kind !== "refused") return undefined;
  if (target.outcome === "no-pod") return "github-not-connected";
  if (target.outcome === "storage-unavailable") return "github-unavailable";
  if (target.outcome === "url-mismatch" || target.outcome === "invalid-remote")
    return "address-unclear";
  return "github-not-in-pod";
}

interface Destination {
  readonly urls: readonly string[];
  readonly shown: string;
  readonly target?: GitHubPushDestination;
  readonly refusal?: GitPersonSendRefusal;
}

async function readDestination(
  context: PersonReviewContext,
  remoteAlias: string,
): Promise<Destination> {
  const found = reviewDestinations(
    context.deps.redactor,
    await readPushDestinations(gitReadDeps(context), remoteAlias),
    "push",
  );
  if ("reason" in found) return { urls: [], shown: "", refusal: ADDRESS_REFUSALS[found.reason] };
  const [url, second] = found.urls;
  if (url === undefined) return { urls: [], shown: "", refusal: "no-remote" };
  if (second !== undefined)
    return { urls: found.urls, shown: found.preview, refusal: "several-addresses" };
  const target = reviewGitHubPushDestination(context.deps, url, context.correlationId);
  const refusal = await fetchAddressRefusal(context, remoteAlias, target);
  return {
    urls: found.urls,
    shown: found.preview,
    target,
    ...(refusal === undefined ? {} : { refusal }),
  };
}

/**
 * For a GitHub Pod the push itself needs one repository behind both addresses
 * (`createGitHubPushPreparation`), so the person learns it before they confirm.
 */
async function fetchAddressRefusal(
  context: PersonReviewContext,
  remoteAlias: string,
  target: GitHubPushDestination,
): Promise<GitPersonSendRefusal | undefined> {
  if (target.kind !== "bound") return undefined;
  const { binding } = target;
  if (matchesTarget(binding, await readGitRemoteUrl(gitReadDeps(context), remoteAlias)))
    return undefined;
  // Written in a short form only this account can resolve, it is the same repository.
  const resolved = await readGitFetchRemoteUrl(gitReadDeps(context), remoteAlias);
  return matchesTarget(binding, resolved) ? "address-unclear" : "fetch-elsewhere";
}

function policyRefusal(
  command: GitPushCommand,
  snapshot: GitWorktreeSnapshot,
  deps: UiHandlerDeps,
  seams: Pick<GitDeliveryPublishSeams, "policyPacks">,
): GitPersonSendRefusal | undefined {
  const refusal = governedPublishRefusal(command, snapshot, deps, seams);
  switch (refusal) {
    case undefined:
      return undefined;
    case "protected-branch":
      return "protected-branch";
    case "non-fast-forward":
      return "server-ahead";
    case "remote-alias-missing":
      return "no-remote";
    case "verified-commit-drifted":
    case "source-branch-not-checked-out":
      return "changed";
    default:
      return "not-allowed";
  }
}

export function shownRepository(
  context: PersonReviewContext,
  binding: GitHubWorkspaceBinding | undefined,
): { readonly repository?: string; readonly server?: string } {
  if (binding === undefined) return {};
  return {
    repository: shownName(context, `${binding.repository.owner}/${binding.repository.name}`),
    server: binding.endpoints.webUrl.slice("https://".length),
  };
}

interface PushParts {
  readonly destination: Destination;
  readonly server: ServerBranch;
  readonly leaving: LeavingCommits;
  readonly defaultBranch: string | undefined;
  readonly skipped: boolean;
}

async function alreadyPushed(
  read: GitRead,
  command: GitPushCommand,
  address: string,
): Promise<ServerBranch> {
  const tracking = `refs/remotes/${command.remoteAlias}/${command.remoteBranchName}`;
  const result = await read(
    ["reflog", "show", "--no-show-signature", "-1", "--format=%H%x09%gs", tracking],
    [0, 128],
  );
  const witness = `${command.verifiedCommitSha}\t${gitPushTrackingWitness(sha256Hex(address))}`;
  return result.exitCode === 0 && !result.truncated && result.stdout.trim() === witness
    ? {
        state: "known",
        upToDate: true,
        behind: false,
        exclude: ["--not", command.verifiedCommitSha],
      }
    : UNKNOWN_BRANCH;
}

async function pushServerBranch(
  read: GitRead,
  context: PersonReviewContext,
  command: GitPushCommand,
  destination: Destination,
): Promise<ServerBranch> {
  if (destination.refusal !== undefined) return UNKNOWN_BRANCH;
  const address = await readGitFetchRemoteUrl(gitReadDeps(context), command.remoteAlias);
  const binding = destination.target?.kind === "bound" ? destination.target.binding : undefined;
  if (binding === undefined)
    return address === destination.urls[0]
      ? await alreadyPushed(read, command, address)
      : UNKNOWN_BRANCH;
  if (!matchesTarget(binding, address)) return UNKNOWN_BRANCH;
  const fetched = await readServerBranch(read, context, command, binding);
  return fetched.state === "unknown"
    ? await alreadyPushed(read, command, connectedFetchUrl(binding))
    : fetched;
}

async function readPushParts(
  context: PersonReviewContext,
  command: GitPushCommand,
): Promise<PushParts> {
  const read = gitRead(context);
  const destination = await readDestination(context, command.remoteAlias);
  const server = await pushServerBranch(read, context, command, destination);
  const [leaving, defaultBranch, skipped] = await Promise.all([
    server.exclude === undefined
      ? { commits: [] }
      : readLeavingCommits(context, read, command.verifiedCommitSha, server.exclude),
    readGitDefaultBranch(gitReadDeps(context), command.remoteAlias),
    skipsLocalPushSteps(context),
  ]);
  return { destination, server, leaving, defaultBranch, skipped };
}

/** What stops the push at its destination: the address, its default branch, its connection. */
function destinationRefusal(
  command: GitPushCommand,
  { destination, defaultBranch }: PushParts,
): GitPersonSendRefusal | undefined {
  if (destination.refusal !== undefined) return destination.refusal;
  // Git compares branch names by case; a server on a folding file system may not.
  if (defaultBranch?.toLowerCase() === command.remoteBranchName.toLowerCase())
    return "default-branch";
  return githubRefusal(destination.target);
}

function pushRefusal(
  context: PersonReviewContext,
  command: GitPushCommand,
  snapshot: GitWorktreeSnapshot,
  parts: PushParts,
  seams: Pick<GitDeliveryPublishSeams, "policyPacks">,
): GitPersonSendRefusal | undefined {
  const { server } = parts;
  const byRule = policyRefusal(command, snapshot, context.deps, seams);
  if (byRule !== undefined && byRule !== "server-ahead") return byRule;
  const byDestination = destinationRefusal(command, parts);
  if (byDestination !== undefined) return byDestination;
  if (server.behind || byRule === "server-ahead") return "server-ahead";
  // Without an upstream there is still one thing to do: record which branch this one follows.
  const recordsUpstream = command.setUpstreamTracking && !snapshot.hasUpstream;
  return server.upToDate === true && !recordsUpstream ? "nothing-to-send" : undefined;
}

const NOTHING_READ: PushParts = {
  destination: { urls: [], shown: "" },
  server: UNKNOWN_BRANCH,
  leaving: { commits: [] },
  defaultBranch: undefined,
  skipped: false,
};

/** What leaves nothing to read: no commit on a branch, a name no push takes, no such remote. */
function nothingToRead(
  command: GitPushCommand,
  snapshot: GitWorktreeSnapshot,
): GitPersonSendRefusal | undefined {
  if (snapshot.headSha === undefined || snapshot.currentBranchName === undefined)
    return "no-branch";
  if (!isSafeGitRefName(command.sourceBranchName) || !isSafeGitRefName(command.remoteBranchName))
    return "branch-name";
  return snapshot.remoteAliases.includes(command.remoteAlias) ? undefined : "no-remote";
}

/** Every fact of the confirmation, as it is now. Throws only when the repository cannot be read. */
export async function readPersonPushFacts(
  context: PersonReviewContext,
  command: GitPushCommand,
  snapshot: GitWorktreeSnapshot,
  seams: Pick<GitDeliveryPublishSeams, "policyPacks">,
): Promise<PersonPushFacts> {
  const missing = nothingToRead(command, snapshot);
  const parts = missing === undefined ? await readPushParts(context, command) : NOTHING_READ;
  const { destination, server, leaving } = parts;
  const binding = destination.target?.kind === "bound" ? destination.target.binding : undefined;
  const connection = connectionIdentity(binding);
  const facts = {
    destination: destination.shown,
    ...shownRepository(context, binding),
    sourceBranch: shownName(context, command.sourceBranchName),
    targetBranch: shownName(context, command.remoteBranchName),
    targetState: server.state,
    ...(leaving.count === undefined ? {} : { commitCount: leaving.count }),
    commits: leaving.commits,
    localPushStepsSkipped: parts.skipped,
  };
  const refusal = missing ?? pushRefusal(context, command, snapshot, parts, seams);
  const digest = sha256Hex(
    canonicalise({
      kind: "person-push",
      root: context.workspace.root,
      command,
      urls: destination.urls,
      connection,
      facts,
    }),
  );
  // Changes that stay here are told, not bound: editing on while the question is open is fine.
  const uncommittedCount =
    snapshot.stagedFileCount + snapshot.unstagedFileCount + snapshot.untrackedFileCount;
  return {
    review: { digest, ...facts, uncommittedCount, ...(refusal === undefined ? {} : { refusal }) },
    urls: destination.urls,
    connection,
  };
}
