// Regression-only GitHub CLI wire shapes. Tests always inject a scripted process.
import type { CommandRule } from "@oscharko-dev/keiko-contracts";
import {
  assertPrCreateRequest,
  assertPrHeadRequest,
  assertPrReadRequest,
  assertPrUpdateRequest,
  GitPullRequestInputError as GitPrArgvError,
  isGithubNodeId,
  type GitPrCreateExecRequest,
  type GitPrReadHeadRequest,
  type GitPrReadRequest,
  type GitPrUpdateExecRequest,
} from "../../../../packages/keiko-tools/src/git-pr-gateway.js";
import {
  assertPrBodyReadRequest,
  assertPrBodyUpdateRequest,
  type GitPrBodyUpdateRequest,
} from "../../../../packages/keiko-tools/src/git-pr-body.js";
import {
  createGitPullRequestAdapter,
  type GitPullRequestProviderCall,
} from "../../../../packages/keiko-tools/src/git-pr-node.js";
import {
  runCommand,
  type SpawnFn,
  type RunCommandDeps,
} from "../../../../packages/keiko-tools/src/exec.js";
import { gitDeliveryCommandContext } from "../../../../packages/keiko-tools/src/git-delivery-command-context.js";
import { gitRemoteReadContext } from "../../../../packages/keiko-tools/src/git-remote-read-context.js";
import { buildGitHubApiGetArgv } from "../test-support/provider-argv.test-support.js";

export { GitPrArgvError };

export const GIT_PR_IDENTITY_JQ =
  "{number,externalId:.node_id,url:.html_url,repository:.base.repo.full_name," +
  "headRepository:.head.repo.full_name,headRef:.head.ref,headSha:.head.sha," +
  "baseRef:.base.ref,baseSha:.base.sha,state,isDraft:.draft}";

export function buildPrReadArgv(req: GitPrReadRequest): readonly string[] {
  assertPrReadRequest(req);
  const repo = req.ownerAndRepo;
  return buildGitHubApiGetArgv(`/repos/${repo}/pulls/${req.prExternalId}`, GIT_PR_IDENTITY_JQ);
}

function buildPrReadByHeadArgv(req: GitPrReadHeadRequest): readonly string[] {
  assertPrHeadRequest(req);
  const { ownerAndRepo: repo, headBranchName: branch } = req;
  const owner = repo.split("/")[0] ?? "";
  // Two results already prove ambiguity. Omitting base ensures retargeted PRs remain visible.
  // `state=open` (owner audit finding b3-11): the provider's default `created desc` ordering means
  // an unscoped `state=all&per_page=2` can push an older open PR off the page behind a more
  // recently created closed one, hiding it from a caller that filters the page to open PRs after
  // the fact. Scoping the query itself keeps every one of the (at most) two returned slots open.
  const head = encodeURIComponent(owner + ":" + branch);
  const query = `state=open&head=${head}&per_page=2&page=1`;
  return buildGitHubApiGetArgv(`/repos/${repo}/pulls?${query}`, `[.[] | ${GIT_PR_IDENTITY_JQ}]`);
}

export function buildPrReadBranchHeadArgv(req: GitPrReadHeadRequest): readonly string[] {
  assertPrHeadRequest(req);
  const { ownerAndRepo: repo, headBranchName: branch } = req;
  return buildGitHubApiGetArgv(
    `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
    "{ref,sha:.object.sha,type:.object.type}",
  );
}

export const GIT_PULL_REQUEST_ALLOWED_SUBCOMMANDS: readonly string[] = Object.freeze(["api"]);

const GIT_PULL_REQUEST_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "gh",
    allowedSubcommands: GIT_PULL_REQUEST_ALLOWED_SUBCOMMANDS,
    // gh value flags, declared so the subcommand resolver stays correct even if a flag ever preceded
    // the `api` token (the builders always emit `api` first).
    valueFlags: Object.freeze([
      "--method",
      "-X",
      "--hostname",
      "--jq",
      "-q",
      "-f",
      "--raw-field",
      "-F",
      "--field",
      "-H",
      "--header",
    ]),
    // Deny flags that read arbitrary files / stream bodies from disk.
    denyFlags: Object.freeze(["--input", "--paginate"]),
  },
]);

function canonicalCreateHost(value: true | undefined): readonly string[] {
  return value === true ? ["--hostname", "github.com"] : [];
}

// `gh api --method POST /repos/{owner}/{repo}/pulls -f title=… -f body=… -f head=… -f base=… -F draft=…`.
// `-f` (raw-field) sends a literal string (no `@file` interpretation); `-F` typed-field carries the
// boolean draft flag. The body may contain newlines and `=`; gh splits each `field=value` on the FIRST
// `=` only, and the argv is passed as a vector (no shell), so the value is opaque.
export function buildPrCreateArgv(req: GitPrCreateExecRequest): readonly string[] {
  assertPrCreateRequest(req);
  const { ownerAndRepo: repo, headBranchName: head, baseBranchName: base, title, body } = req;
  return [
    "api",
    "--method",
    "POST",
    `/repos/${repo}/pulls`,
    ...canonicalCreateHost(req.canonicalGitHubIdentity),
    "-f",
    `title=${title}`,
    "-f",
    `body=${body}`,
    "-f",
    `head=${head}`,
    "-f",
    `base=${base}`,
    "-F",
    `draft=${req.isDraft ? "true" : "false"}`,
  ];
}

// `gh api --method PATCH /repos/{owner}/{repo}/pulls/{number} -f title=… -f body=… -f base=…`. The REST
// update endpoint adjusts metadata only; draft↔ready is a separate GraphQL transition (below).
export function buildPrUpdateArgv(req: GitPrUpdateExecRequest): readonly string[] {
  assertPrUpdateRequest(req);
  const { ownerAndRepo: repo, prExternalId: number, baseBranchName: base, title, body } = req;
  return [
    "api",
    "--method",
    "PATCH",
    `/repos/${repo}/pulls/${number}`,
    "-f",
    `title=${title}`,
    "-f",
    `body=${body}`,
    "-f",
    `base=${base}`,
  ];
}

function assertNodeId(value: string): string {
  if (!isGithubNodeId(value)) {
    throw new GitPrArgvError("pull request node id is malformed");
  }
  return value;
}

const MARK_READY_MUTATION =
  "mutation($pullRequestId:ID!){markPullRequestReadyForReview(input:{pullRequestId:$pullRequestId}){pullRequest{isDraft}}}";
const CONVERT_DRAFT_MUTATION =
  "mutation($pullRequestId:ID!){convertPullRequestToDraft(input:{pullRequestId:$pullRequestId}){pullRequest{isDraft}}}";

// `gh api graphql -f query=<mutation> -f pullRequestId=<nodeId>`. The REST PATCH cannot toggle draft
// state (GitHub exposes it only through GraphQL); these mutations perform the draft↔ready transition.
export function buildPrMarkReadyGraphqlArgv(nodeId: string): readonly string[] {
  const id = assertNodeId(nodeId);
  return ["api", "graphql", "-f", `query=${MARK_READY_MUTATION}`, "-f", `pullRequestId=${id}`];
}

export function buildPrConvertDraftGraphqlArgv(nodeId: string): readonly string[] {
  const id = assertNodeId(nodeId);
  return ["api", "graphql", "-f", `query=${CONVERT_DRAFT_MUTATION}`, "-f", `pullRequestId=${id}`];
}

// True iff the argv begins with the single allowed `api` subcommand. Lets tests prove the
// no-generic-fallback property structurally for the PR authority.
export function gitPrArgvIsGoverned(argv: readonly string[]): boolean {
  return argv.length > 0 && GIT_PULL_REQUEST_ALLOWED_SUBCOMMANDS.includes(argv[0] ?? "");
}

export function buildPrBodyReadArgv(request: GitPrReadRequest): readonly string[] {
  assertPrBodyReadRequest(request);
  return buildGitHubApiGetArgv(
    `/repos/${request.ownerAndRepo}/pulls/${request.prExternalId}`,
    `{identity:${GIT_PR_IDENTITY_JQ},body,updatedAt:.updated_at}`,
  );
}

export function buildPrBodyUpdateArgv(request: GitPrBodyUpdateRequest): readonly string[] {
  assertPrBodyUpdateRequest(request);
  const target = `/repos/${request.ownerAndRepo}/pulls/${request.prExternalId}`;
  return [
    "api",
    "--hostname",
    "github.com",
    "--method",
    "PATCH",
    target,
    "-f",
    `body=${request.body}`,
    "--jq",
    ".number",
  ];
}

type LegacyPrTestOptions = Parameters<typeof gitDeliveryCommandContext>[0] & {
  readonly spawn: SpawnFn;
};
function legacyPrArgv(call: GitPullRequestProviderCall): readonly string[] {
  switch (call.kind) {
    case "pull":
      return legacyPrReadArgv(call);
    case "head":
      return call.view === "commit"
        ? buildPrReadBranchHeadArgv(call.request)
        : buildPrReadByHeadArgv(call.request);
    case "create": {
      const projection =
        call.request.canonicalGitHubIdentity === true ? GIT_PR_IDENTITY_JQ : ".number";
      return [...buildPrCreateArgv(call.request), "--jq", projection];
    }
    case "update":
      return buildPrUpdateArgv(call.request);
    case "body-update":
      return buildPrBodyUpdateArgv(call.request);
    case "set-draft":
      return call.draft
        ? buildPrConvertDraftGraphqlArgv(call.nodeId)
        : buildPrMarkReadyGraphqlArgv(call.nodeId);
  }
}

function legacyPrReadArgv(
  call: Extract<GitPullRequestProviderCall, { kind: "pull" }>,
): readonly string[] {
  switch (call.view) {
    case "identity":
      return buildPrReadArgv(call.request);
    case "body":
      return buildPrBodyReadArgv(call.request);
    case "node-id":
      return [
        "api",
        `/repos/${call.request.ownerAndRepo}/pulls/${call.request.prExternalId}`,
        "--jq",
        ".node_id",
      ];
  }
}

function legacyPrRunDeps(
  call: GitPullRequestProviderCall,
  context: ReturnType<typeof gitDeliveryCommandContext>,
): RunCommandDeps {
  return call.kind === "pull" || call.kind === "head" || call.kind === "create"
    ? gitRemoteReadContext(context).runDeps
    : context.runDeps;
}

export function createLegacyPrTestAdapter(
  options: LegacyPrTestOptions,
): ReturnType<typeof createGitPullRequestAdapter> {
  const context = gitDeliveryCommandContext(options, GIT_PULL_REQUEST_COMMAND_RULES, options.spawn);
  return createGitPullRequestAdapter({
    signal: context.signal,
    processEnv: context.runDeps.processEnv,
    provider: (call, signal) =>
      runCommand(
        {
          command: "gh",
          args: legacyPrArgv(call),
          cwd: undefined,
          timeoutMs: context.timeoutMs,
          signal,
        },
        legacyPrRunDeps(call, context),
      ),
  });
}
