// Test-only provider boundary. Ordinary Git remains real; accepted remote effects target a real
// disposable bare repository. This is composed functional evidence, never live authentication.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, relative, isAbsolute } from "node:path";
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import { gitFixtureEnv } from "../../support/git-fixture-env.js";
import {
  DELIVERY_REPOSITORY,
  DELIVERY_URL,
  deliveryHeadRefPath,
  deliveryLocalGitFailurePath,
  deliveryModeFile,
  type DeliveryProviderMode,
  deliveryProviderState,
  deliveryRemote,
  deliveryRepository,
} from "../support/coding-issue-delivery.js";
import { writeJsonFileAtomically } from "../support/atomic-json-file.js";

/** What the provider counted and stored. The journeys run its writers one after the other. */
export interface DeliveryProviderRecords {
  readonly pushes: number;
  readonly creates: number;
  readonly rejections: number;
  readonly rejectionReasons?: Readonly<Record<string, number>>;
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
}
export interface DeliveryProviderState extends DeliveryProviderRecords {
  readonly headRef: string;
  readonly mode: DeliveryProviderMode;
}

// Exported so a lane-specific shim layered on top of this transport (e.g. the #3389 handoff shim,
// which answers its own journey/mark-ready GraphQL shapes and falls through to this fixture for
// everything else) can read and persist the SAME provider state rather than re-deriving its own
// copy — one fixture state, one set of accessors.
function readRecords(stateDir: string): DeliveryProviderRecords {
  return JSON.parse(
    readFileSync(deliveryProviderState(stateDir), "utf8"),
  ) as DeliveryProviderRecords;
}
export function readState(stateDir: string): DeliveryProviderState {
  const { headRef } = JSON.parse(readFileSync(deliveryHeadRefPath(stateDir), "utf8")) as {
    readonly headRef: string;
  };
  return { ...readRecords(stateDir), headRef, mode: deliveryModeFile.read(stateDir) };
}
export function updateRecords(
  stateDir: string,
  change: (records: DeliveryProviderRecords) => Partial<DeliveryProviderRecords>,
): void {
  const records = readRecords(stateDir);
  writeJsonFileAtomically(deliveryProviderState(stateDir), { ...records, ...change(records) });
}
/** The e2e server is its only writer. */
export function writeHeadRef(stateDir: string, headRef: string): void {
  writeJsonFileAtomically(deliveryHeadRefPath(stateDir), { headRef });
}
export function initializeProviderState(stateDir: string): void {
  const records: DeliveryProviderRecords = {
    pushes: 0,
    creates: 0,
    rejections: 0,
    rejectionReasons: {},
    pullRequests: [],
    pullRequestBodies: {},
  };
  writeJsonFileAtomically(deliveryProviderState(stateDir), records);
  writeHeadRef(stateDir, "unselected");
  deliveryModeFile.write(stateDir, "normal");
}
export function denyDeliveryTransport(stateDir: string, reason: string): never {
  updateRecords(stateDir, (records) => ({
    rejections: records.rejections + 1,
    rejectionReasons: {
      ...records.rejectionReasons,
      [reason]: (records.rejectionReasons?.[reason] ?? 0) + 1,
    },
  }));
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
    const invocation = `import { runDeliveryTransport } from ${JSON.stringify(import.meta.url)};\nawait runDeliveryTransport(${JSON.stringify({ stateDir, realGit, tool, ...ciFacts })});\n`;
    writeFileSync(join(bin, tool), `#!${process.execPath}\n${invocation}`, { mode: 0o755 });
  }
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  return { realGit, bin };
}

export function initializeDeliveryRemote(stateDir: string, realGit: string): void {
  execFileSync(
    realGit,
    ["clone", "--bare", "--quiet", deliveryRepository(stateDir), deliveryRemote(stateDir)],
    { timeout: 30_000, env: gitFixtureEnv() },
  );
  initializeProviderState(stateDir);
}

export interface DeliveryTransportInvocation {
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

// A diagnosis nobody reads during the run. Local git fails in many processes at once, so it stays
// out of the provider's records.
export function recordLocalGitFailure(
  stateDir: string,
  command: string,
  status: number | null,
): void {
  const failure = { command, exitCode: status ?? 74 };
  writeJsonFileAtomically(deliveryLocalGitFailurePath(stateDir), failure);
}

function gitInvocation(input: DeliveryTransportInvocation, args: readonly string[]): void {
  const index = gitCommandIndex(args);
  const command = args.includes("--version") ? "version" : (args[index] ?? "");
  if (command === "push") {
    push(input, args, index);
    return;
  }
  if (!LOCAL_GIT.has(command)) denyDeliveryTransport(input.stateDir, "git-command");
  if (isDeniedRemoteInvocation(command, args, index))
    denyDeliveryTransport(input.stateDir, "git-remote-subcommand");
  const result = spawnSync(input.realGit, [...args], { stdio: "inherit", timeout: 30_000 });
  if (result.status !== 0) recordLocalGitFailure(input.stateDir, command, result.status);
  process.exit(result.status ?? 74);
}

function push(input: DeliveryTransportInvocation, args: readonly string[], index: number): void {
  const state = readState(input.stateDir);
  const remote = args[index + 1];
  const spec = args[index + 2] ?? "";
  const match = /^([a-f0-9]{40}):refs\/heads\/(.+)$/u.exec(spec);
  if (remote !== DELIVERY_URL || args.length !== index + 3 || match?.[2] !== state.headRef)
    denyDeliveryTransport(input.stateDir, "push-target");
  const evidence = pushEvidence(input, args, state.headRef, match[1] ?? "");
  const result = spawnSync(
    input.realGit,
    [...args.slice(0, index + 1), deliveryRemote(input.stateDir), spec],
    { stdio: "inherit", timeout: 30_000 },
  );
  if (result.status !== 0) process.exit(result.status ?? 74);
  updateRecords(input.stateDir, (records) => ({
    pushes: records.pushes + 1,
    pullRequests: records.pullRequests.map((pr) =>
      pr.headRef === state.headRef ? { ...pr, headSha: match[1] ?? "" } : pr,
    ),
    lastPush: evidence,
  }));
  if (state.mode === "push-response-loss") {
    process.stderr.write("remote connection failed\n");
    process.exit(1);
  }
  process.exit(0);
}

function privateViewMatches(input: DeliveryTransportInvocation, sha: string): boolean {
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

function pinnedCredentialHost(
  input: DeliveryTransportInvocation,
  args: readonly string[],
  ref: string,
): boolean {
  const target = new URL(DELIVERY_URL);
  const index = gitCommandIndex(args);
  const config = args.slice(0, index);
  if (!config.includes("credential.useHttpPath=true"))
    return config.some((arg) => arg.startsWith(`credential.${target.origin}.helper=`));
  const result = spawnSync(input.realGit, [...config, "credential", "fill"], {
    input: `protocol=${target.protocol.slice(0, -1)}\nhost=${target.host}\npath=${target.pathname.slice(1)}\n\n`,
    stdio: ["pipe", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 1_000,
  });
  if (result.status !== 0 || !/^username=x-access-token$/mu.test(result.stdout))
    denyDeliveryTransport(input.stateDir, "push-credential");
  return readState(input.stateDir).headRef === ref;
}

function pushEvidence(
  input: DeliveryTransportInvocation,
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
  updateRecords(stateDir, (records) => ({
    creates: number,
    pullRequests: [...records.pullRequests, identity],
    pullRequestBodies: {
      ...records.pullRequestBodies,
      [String(number)]: {
        body: fields.body,
        updatedAt: "2026-09-05T00:00:00.000Z",
      },
    },
    lastTitleDigest: digest(fields.title),
    lastBodyDigest: digest(fields.body),
  }));
  return identity;
}
export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function runDeliveryTransport(input: DeliveryTransportInvocation): Promise<void> {
  const args = process.argv.slice(2);
  if (input.tool === "git") {
    gitInvocation(input, args);
    return;
  }
  const { runLegacyGitHubCli } = await import("./coding-issue-delivery-cli-regression.mjs");
  runLegacyGitHubCli(input, args);
}
