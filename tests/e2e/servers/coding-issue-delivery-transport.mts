// Test-only provider boundary. Ordinary Git remains real; accepted remote effects target a real
// disposable bare repository. This is composed functional evidence, never live authentication.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, relative, isAbsolute } from "node:path";
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import {
  buildPrBodyReadArgv,
  GIT_PR_IDENTITY_JQ,
} from "../../support/github-cli-regression/pr/_support.js";
import { buildGitJourneyReadArgv } from "../../support/github-cli-regression/test-support/journey-argv.test-support.js";
import {
  buildGitCiReadArgv,
  GIT_CI_READ_KINDS,
} from "../../support/github-cli-regression/test-support/ci-argv.test-support.js";
import type { GitCiReadKind } from "../../../packages/keiko-tools/src/git-ci-read-operation.js";
import {
  DELIVERY_REPOSITORY,
  DELIVERY_URL,
  deliveryProviderState,
  deliveryRemote,
  deliveryRepository,
} from "../support/coding-issue-delivery.js";

export interface DeliveryProviderState {
  readonly headRef: string;
  readonly pushes: number;
  readonly creates: number;
  readonly rejections: number;
  readonly rejectionReasons?: Readonly<Record<string, number>>;
  readonly mode: "normal" | "push-response-loss" | "create-response-loss" | "read-failure";
  readonly pullRequests: readonly GitPullRequestIdentity[];
  /** Exact transient provider state; delivery evidence records only its digest below. */
  readonly pullRequestBodies: Readonly<
    Record<string, { readonly body: string; readonly updatedAt: string }>
  >;
  readonly lastTitleDigest?: string;
  readonly lastBodyDigest?: string;
  readonly lastPush?: {
    readonly sha: string;
    readonly ref: string;
    readonly privateView: boolean;
    readonly pinnedCredentialHost: boolean;
  };
  readonly lastLocalGitFailure?: {
    readonly command: string;
    readonly exitCode: number;
  };
}

// Exported so a lane-specific shim layered on top of this transport (e.g. the #3389 handoff shim,
// which answers its own journey/mark-ready GraphQL shapes and falls through to this fixture for
// everything else) can read and persist the SAME provider state rather than re-deriving its own
// copy — one fixture state, one set of accessors.
export function readState(stateDir: string): DeliveryProviderState {
  return JSON.parse(readFileSync(deliveryProviderState(stateDir), "utf8")) as DeliveryProviderState;
}
export function writeState(stateDir: string, state: DeliveryProviderState): void {
  const path = deliveryProviderState(stateDir);
  const temporary = `${path}.${randomUUID()}.next`;
  try {
    writeFileSync(temporary, JSON.stringify(state), { flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
function deny(stateDir: string, reason: string): never {
  const state = readState(stateDir);
  writeState(stateDir, {
    ...state,
    rejections: state.rejections + 1,
    rejectionReasons: {
      ...state.rejectionReasons,
      [reason]: (state.rejectionReasons?.[reason] ?? 0) + 1,
    },
  });
  process.stderr.write(`fixture-provider-boundary-denied:${reason}\n`);
  process.exit(73);
}

/**
 * The wrapper executables are outside every repository/managed worktree and contain no token.
 * `ciFacts` answers the journey's CI-facts reads for a lane whose repository has no CI of its own
 * (`answerCiFactsReadWhenMatched`); the CI lane keeps its own CI scenario and leaves it off.
 */
export function installDeliveryTransport(
  stateDir: string,
  options: { readonly ciFacts?: boolean } = {},
): {
  readonly realGit: string;
  readonly bin: string;
} {
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = join(stateDir, "provider-bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(stateDir, "provider-home"), { recursive: true });
  const ciFacts = options.ciFacts === true ? { ciFacts: true } : {};
  for (const tool of ["git", "gh"] as const) {
    const invocation = `import { runDeliveryTransport } from ${JSON.stringify(import.meta.url)};\nrunDeliveryTransport(${JSON.stringify({ stateDir, realGit, tool, ...ciFacts })});\n`;
    writeFileSync(join(bin, tool), `#!${process.execPath}\n${invocation}`, { mode: 0o755 });
  }
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  return { realGit, bin };
}

export function initializeDeliveryRemote(stateDir: string, realGit: string): void {
  execFileSync(
    realGit,
    ["clone", "--bare", "--quiet", deliveryRepository(stateDir), deliveryRemote(stateDir)],
    { timeout: 30_000 },
  );
  writeState(stateDir, {
    headRef: "unselected",
    pushes: 0,
    creates: 0,
    rejections: 0,
    rejectionReasons: {},
    mode: "normal",
    pullRequests: [],
    pullRequestBodies: {},
  });
}

interface Invocation {
  readonly stateDir: string;
  readonly realGit: string;
  readonly tool: "git" | "gh";
  readonly ciFacts?: boolean;
}
const LOCAL_GIT = new Set([
  "init",
  "config",
  "add",
  "commit",
  "worktree",
  "rev-parse",
  "status",
  "diff",
  "show",
  "cat-file",
  "symbolic-ref",
  "ls-files",
  "version",
  "check-ref-format",
  "rev-list",
  "merge-base",
  "restore",
  "rm",
  "log",
  "update-index",
  "hash-object",
  "update-ref",
  "remote",
  "for-each-ref",
  "branch",
  "show-ref",
  "ls-tree",
  "read-tree",
  "diff-index",
  "check-attr",
  "write-tree",
  "commit-tree",
]);

function gitCommandIndex(args: readonly string[]): number {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "-c" || arg === "-C" || arg === "--git-dir" || arg === "--work-tree") index += 2;
    else if (arg.startsWith("-")) index += 1;
    else return index;
  }
  return -1;
}

const ALLOWED_REMOTE_SUBCOMMANDS = new Set(["", "add", "get-url", "set-url"]);

// `remote` only inspects or sets local metadata; helper transport never fetches it implicitly.
function isDeniedRemoteInvocation(
  command: string,
  args: readonly string[],
  index: number,
): boolean {
  return command === "remote" && !ALLOWED_REMOTE_SUBCOMMANDS.has(args[index + 1] ?? "");
}

function recordLocalGitFailure(stateDir: string, command: string, status: number | null): void {
  const state = readState(stateDir);
  writeState(stateDir, { ...state, lastLocalGitFailure: { command, exitCode: status ?? 74 } });
}

function gitInvocation(input: Invocation, args: readonly string[]): void {
  const index = gitCommandIndex(args);
  const command = args.includes("--version") ? "version" : (args[index] ?? "");
  if (command === "push") {
    push(input, args, index);
    return;
  }
  if (!LOCAL_GIT.has(command)) deny(input.stateDir, "git-command");
  if (isDeniedRemoteInvocation(command, args, index)) deny(input.stateDir, "git-remote-subcommand");
  const result = spawnSync(input.realGit, [...args], { stdio: "inherit", timeout: 30_000 });
  if (result.status !== 0) recordLocalGitFailure(input.stateDir, command, result.status);
  process.exit(result.status ?? 74);
}

function push(input: Invocation, args: readonly string[], index: number): void {
  const state = readState(input.stateDir);
  const remote = args[index + 1];
  const spec = args[index + 2] ?? "";
  const match = /^([a-f0-9]{40}):refs\/heads\/(.+)$/u.exec(spec);
  if (remote !== DELIVERY_URL || args.length !== index + 3 || match?.[2] !== state.headRef)
    deny(input.stateDir, "push-target");
  const evidence = pushEvidence(input, args, state.headRef, match[1] ?? "");
  const result = spawnSync(
    input.realGit,
    [...args.slice(0, index + 1), deliveryRemote(input.stateDir), spec],
    { stdio: "inherit", timeout: 30_000 },
  );
  if (result.status !== 0) process.exit(result.status ?? 74);
  writeState(input.stateDir, {
    ...state,
    pushes: state.pushes + 1,
    pullRequests: state.pullRequests.map((pr) =>
      pr.headRef === state.headRef ? { ...pr, headSha: match[1] ?? "" } : pr,
    ),
    lastPush: evidence,
  });
  if (state.mode === "push-response-loss") {
    process.stderr.write("remote connection failed\n");
    process.exit(1);
  }
  process.exit(0);
}

function privateViewMatches(input: Invocation, sha: string): boolean {
  const dir = process.env.GIT_DIR;
  if (dir === undefined || process.env.GIT_CONFIG_COUNT !== "0") return false;
  const result = spawnSync(input.realGit, ["rev-parse", "HEAD"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return [
    outside(process.cwd(), dir),
    outside(join(deliveryRepository(input.stateDir), ".git"), dir),
    process.env.GIT_OBJECT_DIRECTORY ===
      join(deliveryRepository(input.stateDir), ".git", "objects"),
    result.status === 0,
    result.stdout.trim() === sha,
  ].every(Boolean);
}
function outside(root: string, child: string): boolean {
  const path = relative(root, child);
  return path === ".." || path.startsWith("../") || isAbsolute(path);
}

function pinnedCredentialHost(input: Invocation, args: readonly string[], ref: string): boolean {
  const target = new URL(DELIVERY_URL);
  const index = gitCommandIndex(args);
  const config = args.slice(0, index);
  if (!config.includes("credential.useHttpPath=true"))
    return config.some((arg) => arg.startsWith(`credential.${target.origin}.helper=`));
  const result = spawnSync(input.realGit, [...config, "credential", "fill"], {
    input: `protocol=${target.protocol.slice(0, -1)}\nhost=${target.host}\npath=${target.pathname.slice(1)}\n\n`,
    stdio: ["pipe", "pipe", "pipe", 3],
    encoding: "utf8",
    timeout: 1_000,
  });
  if (result.status !== 0 || !/^username=x-access-token$/mu.test(result.stdout))
    deny(input.stateDir, "push-credential");
  return readState(input.stateDir).headRef === ref;
}

function pushEvidence(
  input: Invocation,
  args: readonly string[],
  ref: string,
  sha: string,
): NonNullable<DeliveryProviderState["lastPush"]> {
  return {
    sha,
    ref,
    privateView: privateViewMatches(input, sha),
    pinnedCredentialHost: pinnedCredentialHost(input, args, ref),
  };
}

export function deliveryRemoteSha(
  stateDir: string,
  realGit: string,
  ref: string,
): string | undefined {
  const result = spawnSync(
    realGit,
    ["--git-dir", deliveryRemote(stateDir), "rev-parse", "--verify", `refs/heads/${ref}`],
    {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: process.env.PATH ?? "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    },
  );
  return result.status === 0 ? result.stdout.trim() : undefined;
}
export const REPOSITORY_DATABASE_ID = 4139;
function providerOutput(value: unknown): never {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exit(0);
}
function notFound(): never {
  process.stderr.write("HTTP 404: Not Found\n");
  process.exit(1);
}

function fieldValue(args: readonly string[], key: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "-f" && args[index] !== "-F") continue;
    const pair = args[index + 1] ?? "";
    const separator = pair.indexOf("=");
    if (separator !== -1 && pair.slice(0, separator) === key) return pair.slice(separator + 1);
  }
  return undefined;
}

function sameArgs(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length && actual.every((value, index) => value === expected[index])
  );
}

function journeyRequest(
  args: readonly string[],
  state: DeliveryProviderState,
): { readonly issueNumber: number; readonly pr: GitPullRequestIdentity } | undefined {
  const issueNumber = Number(fieldValue(args, "issue"));
  const prNumber = Number(fieldValue(args, "pr"));
  const pr = state.pullRequests.find((candidate) => candidate.number === prNumber);
  if (!Number.isSafeInteger(issueNumber) || pr === undefined) return undefined;
  const expected = buildGitJourneyReadArgv(
    {
      repository: DELIVERY_REPOSITORY,
      prNumber,
      prNodeId: pr.externalId,
      issueNumber,
      issueIdDigest: digest(`I_fixture_${String(issueNumber)}`),
    },
    undefined,
  );
  return sameArgs(args, expected) ? { issueNumber, pr } : undefined;
}

export function deliveryJourneyBody(issueNumber: number, pr: GitPullRequestIdentity): unknown {
  return {
    data: {
      repository: {
        nameWithOwner: DELIVERY_REPOSITORY,
        databaseId: REPOSITORY_DATABASE_ID,
        defaultBranchRef: { name: pr.baseRef },
        issue: {
          id: `I_fixture_${String(issueNumber)}`,
          number: issueNumber,
          state: "OPEN",
          closedAt: null,
          repository: { nameWithOwner: DELIVERY_REPOSITORY },
        },
        pullRequest: {
          id: pr.externalId,
          number: pr.number,
          url: pr.url,
          state: "OPEN",
          isDraft: pr.isDraft,
          baseRefName: pr.baseRef,
          baseRefOid: pr.baseSha,
          headRefName: pr.headRef,
          headRefOid: pr.headSha,
          mergedAt: null,
          mergeCommit: null,
          reviewDecision: "REVIEW_REQUIRED",
          repository: { nameWithOwner: DELIVERY_REPOSITORY },
          headRepository: { nameWithOwner: DELIVERY_REPOSITORY },
          reviewThreads: {
            totalCount: 0,
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  };
}

function answerJourneyQueryWhenMatched(
  args: readonly string[],
  state: DeliveryProviderState,
): void {
  const journey = journeyRequest(args, state);
  if (journey !== undefined) providerOutput(deliveryJourneyBody(journey.issueNumber, journey.pr));
}

// The bounded, read-only CI-facts reads (`readGitCiFacts`, git-ci-facts.ts) a confirmed draft PR's
// journey refresh performs (`createProductionJourneyCiReader`), as does the handoff lane's
// mark-ready route before its mutation. Only the exact argv the production builder produces for the
// current pull request is recognised, and it is answered as an unprotected base with no required
// checks and a clean merge state; every other shape still takes the strict path below. Unanswered,
// each journey refresh was refused here as a `pull-projection` boundary rejection.
function ciFactsAnswers(pr: GitPullRequestIdentity): Readonly<Record<GitCiReadKind, () => never>> {
  return {
    "pull-request": () =>
      providerOutput({
        identity: pr,
        repositoryId: REPOSITORY_DATABASE_ID,
        mergeable: true,
        mergeState: "clean",
        merged: false,
      }),
    branch: () => providerOutput({ name: pr.baseRef, protected: false, sha: pr.baseSha }),
    "branch-protection": notFound,
    "branch-rules": () => providerOutput([]),
    "check-runs": () => providerOutput({ total: 0, values: [] }),
    "commit-statuses": () => providerOutput([]),
    "workflow-runs": () => providerOutput({ total: 0, values: [] }),
    reviews: () => providerOutput([]),
  };
}

function answerCiFactsReadWhenMatched(
  input: Invocation,
  args: readonly string[],
  state: DeliveryProviderState,
): void {
  const pr = state.pullRequests.find((candidate) => candidate.headRef === state.headRef);
  if (input.ciFacts !== true || pr === undefined) return;
  const target = {
    ownerAndRepo: DELIVERY_REPOSITORY,
    prExternalId: String(pr.number),
    baseBranchName: pr.baseRef,
    headSha: pr.headSha,
  };
  const kind = GIT_CI_READ_KINDS.find((candidate) =>
    sameArgs(args, buildGitCiReadArgv(candidate, target, 1)),
  );
  if (kind !== undefined) ciFactsAnswers(pr)[kind]();
}

function ghInvocation(input: Invocation, args: readonly string[]): void {
  const state = readState(input.stateDir);
  answerJourneyQueryWhenMatched(args, state);
  answerCiFactsReadWhenMatched(input, args, state);
  const method = args[args.indexOf("--method") + 1];
  const host = args[args.indexOf("--hostname") + 1];
  const endpoint = args.find((arg) => arg.startsWith("/repos/")) ?? "";
  if (
    args[0] !== "api" ||
    host !== "github.com" ||
    !endpoint.startsWith(`/repos/${DELIVERY_REPOSITORY}/`)
  )
    deny(input.stateDir, "gh-target");
  if (method === "POST" && endpoint === `/repos/${DELIVERY_REPOSITORY}/pulls`) {
    createPullRequest(input, args, state);
    return;
  }
  if (method !== "GET") deny(input.stateDir, "gh-method");
  if (state.mode === "read-failure") {
    process.stderr.write("HTTP 503: Service Unavailable\n");
    process.exit(1);
  }
  readProvider(input, endpoint, state, args.at(-1) ?? "");
}

function readProvider(
  input: Invocation,
  endpoint: string,
  state: DeliveryProviderState,
  projection: string,
): void {
  const prefix = `/repos/${DELIVERY_REPOSITORY}`;
  if (endpoint.startsWith(`${prefix}/git/ref/heads/`)) {
    readBranch(input, endpoint, state, projection);
    return;
  }
  const url = new URL(endpoint, "https://github.com");
  if (url.pathname === `${prefix}/pulls`) {
    if (
      url.searchParams.get("head") !== `fixture:${state.headRef}` ||
      projection !== `[.[] | ${GIT_PR_IDENTITY_JQ}]`
    )
      deny(input.stateDir, "pull-list-query");
    providerOutput(state.pullRequests.filter((pr) => pr.headRef === state.headRef));
  }
  const pr = state.pullRequests.find(
    (candidate) => endpoint === `${prefix}/pulls/${String(candidate.number)}`,
  );
  if (pr === undefined) deny(input.stateDir, "pull-missing");
  const bodyProjection = buildPrBodyReadArgv({
    ownerAndRepo: DELIVERY_REPOSITORY,
    prExternalId: String(pr.number),
  }).at(-1);
  if (projection === bodyProjection) {
    const body = state.pullRequestBodies[String(pr.number)];
    if (body === undefined) deny(input.stateDir, "pull-body-missing");
    providerOutput({ identity: pr, ...body });
  }
  if (projection !== GIT_PR_IDENTITY_JQ) deny(input.stateDir, "pull-projection");
  providerOutput(pr);
}

function readBranch(
  input: Invocation,
  endpoint: string,
  state: DeliveryProviderState,
  projection: string,
): never {
  const prefix = `/repos/${DELIVERY_REPOSITORY}`;
  const ref = decodeURIComponent(endpoint.slice(`${prefix}/git/ref/heads/`.length));
  if (
    (ref !== "main" && ref !== state.headRef) ||
    projection !== "{ref,sha:.object.sha,type:.object.type}"
  )
    deny(input.stateDir, "branch-query");
  const sha = deliveryRemoteSha(input.stateDir, input.realGit, ref);
  if (sha === undefined) notFound();
  providerOutput({ ref: `refs/heads/${ref}`, sha, type: "commit" });
}

function createPullRequest(
  input: Invocation,
  args: readonly string[],
  state: DeliveryProviderState,
): void {
  const fields = createFields(input, args, state);
  const identity = recordDraftPullRequest(input.stateDir, input.realGit, {
    title: fields.get("title") ?? "",
    body: fields.get("body") ?? "",
  });
  if (identity === undefined) notFound();
  if (state.mode === "create-response-loss") {
    process.stderr.write("HTTP 503: Service Unavailable\n");
    process.exit(1);
  }
  providerOutput(identity);
}

export function recordDraftPullRequest(
  stateDir: string,
  realGit: string,
  fields: { readonly title: string; readonly body: string },
): GitPullRequestIdentity | undefined {
  const state = readState(stateDir);
  const headSha = deliveryRemoteSha(stateDir, realGit, state.headRef);
  const baseSha = deliveryRemoteSha(stateDir, realGit, "main");
  if (headSha === undefined || baseSha === undefined) return undefined;
  const number = state.creates + 1;
  const identity: GitPullRequestIdentity = {
    number,
    externalId: `PR_fixture_${String(number)}`,
    url: `https://github.com/${DELIVERY_REPOSITORY}/pull/${String(number)}`,
    repository: DELIVERY_REPOSITORY,
    headRepository: DELIVERY_REPOSITORY,
    headRef: state.headRef,
    headSha,
    baseRef: "main",
    baseSha,
    state: "open",
    isDraft: true,
  };
  writeState(stateDir, {
    ...state,
    creates: number,
    pullRequests: [...state.pullRequests, identity],
    pullRequestBodies: {
      ...state.pullRequestBodies,
      [String(number)]: {
        body: fields.body,
        updatedAt: "2026-09-05T00:00:00.000Z",
      },
    },
    lastTitleDigest: digest(fields.title),
    lastBodyDigest: digest(fields.body),
  });
  return identity;
}
function createFields(
  input: Invocation,
  args: readonly string[],
  state: DeliveryProviderState,
): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  for (let i = 0; i < args.length; i += 1) {
    if (!new Set(["-f", "-F"]).has(args[i] ?? "")) continue;
    const value = args[i + 1] ?? "";
    const key = value.slice(0, value.indexOf("="));
    if (fields.has(key)) deny(input.stateDir, "duplicate-create-field");
    fields.set(key, value.slice(key.length + 1));
  }
  assertCreateFields(input, args, state, fields);
  return fields;
}

function assertCreateFields(
  input: Invocation,
  args: readonly string[],
  state: DeliveryProviderState,
  fields: ReadonlyMap<string, string>,
): void {
  const keys = ["head", "base", "draft", "title", "body"];
  if (!keys.every((key) => fields.has(key))) deny(input.stateDir, "missing-create-field");
  if (
    fields.size !== 5 ||
    fields.get("head") !== state.headRef ||
    fields.get("base") !== "main" ||
    fields.get("draft") !== "true" ||
    args.at(-1) !== GIT_PR_IDENTITY_JQ
  )
    deny(input.stateDir, "create-fields");
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function runDeliveryTransport(input: Invocation): void {
  const args = process.argv.slice(2);
  if (input.tool === "git") gitInvocation(input, args);
  else ghInvocation(input, args);
}
