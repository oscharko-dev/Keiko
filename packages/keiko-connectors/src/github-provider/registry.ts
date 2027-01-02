import { GITHUB_NUMBER_KINDS } from "./numberKind.js";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  GITHUB_EVERYDAY_WRITE_OPERATIONS,
  GITHUB_REPOSITORY_PERMISSIONS,
  type GitHubEverydayWriteOperation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { ManagedMcpToolDeclaration } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { createToolDescriptor, createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import { GITHUB_NOT_SUPPORTED_FIELDS, GITHUB_READ_REFUSAL_SCHEMA } from "./refusals.js";

const REPO = "/repos/{owner}/{repo}";
const PULL = `${REPO}/pulls/{pull_number}`;
const SHA = { type: "string", pattern: "^[0-9a-fA-F]{40}$" } as const;
/** The last page of an ordinary paged read: 2,000 rows at twenty a page. */
const GITHUB_READ_MAX_PAGE = 100;
/** The rows one read result may hold: the result schema's bound and the descriptor's result count. */
export const GITHUB_READ_MAX_ITEMS = 60;
/** GitHub lists at most 3,000 changed files of a pull request: 150 pages at twenty a page. */
const GITHUB_CHANGED_FILES_MAX_PAGE = 150;
const PAGE = { type: "integer", minimum: 1, maximum: GITHUB_READ_MAX_PAGE } as const;
const CHANGED_FILES_PAGE = {
  type: "integer",
  minimum: 1,
  maximum: GITHUB_CHANGED_FILES_MAX_PAGE,
} as const;

/** The widest page any read accepts; each operation's own schema still bounds its page. */
export const GITHUB_READ_ANY_PAGE = { type: "integer", minimum: 1, maximum: 1000 } as const;

export function githubReadMaxPage(tool: string): number {
  return tool === "github.pull-request-files"
    ? GITHUB_CHANGED_FILES_MAX_PAGE
    : GITHUB_READ_MAX_PAGE;
}
export const MAX_GITHUB_REPOSITORY_PAGE = 1000;
export const GITHUB_REPOSITORY_PAGE_SIZE = 30;
const REPOSITORY_PAGE = { type: "integer", minimum: 1, maximum: MAX_GITHUB_REPOSITORY_PAGE };
const NUMBER = { type: "integer", minimum: 1, maximum: 2_147_483_647 } as const;
const PATH = { type: "string", maxLength: 512 } as const;
/** A release has its own identity, not an issue number. GitHub's ids are positive safe integers. */
const RELEASE_ID = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;
// The repository is validated where it is resolved: `resolveGitHubRepository` accepts only a slug of
// GitHub's grammar (`isGitHubConnectorRepositorySlug`) that names a repository in the bound scope,
// as for the write fields below; a value that is not such a slug is refused as invalid arguments.
// A schema pattern repeated that check, and an MCP client that admits only linear patterns, Keiko's
// own external host among them, would set the tool aside. The result-side `scopeAdd.repository`
// shares this schema for the same reason: its producer emits only slugs that pass the grammar.
export const GITHUB_READ_REPOSITORY = {
  type: "string",
  minLength: 3,
  maxLength: 164,
  description: "Repository as owner/name.",
} as const;

export const GITHUB_READ_INPUT_FIELDS = {
  number: NUMBER,
  query: { type: "string", minLength: 1, maxLength: 256 },
  page: PAGE,
  state: { type: "string", enum: ["open", "closed", "all"] },
  path: PATH,
  commit: SHA,
  base: SHA,
  head: SHA,
  checkName: { type: "string", minLength: 1, maxLength: 128 },
  releaseId: RELEASE_ID,
  cursor: { type: "string", pattern: "^[A-Za-z0-9_+/=-]{1,512}$" },
  branch: { type: "string", minLength: 1, maxLength: 255 },
  // Release reads by tag name and release-notes generation (#4617).
  tag: { type: "string", minLength: 1, maxLength: 255 },
  previousTag: { type: "string", minLength: 1, maxLength: 255 },
  target: { type: "string", minLength: 1, maxLength: 255 },
} as const satisfies Readonly<Record<string, CatalogJsonObject>>;
type InputField = keyof typeof GITHUB_READ_INPUT_FIELDS;

type Permission =
  | "metadata:read"
  | "issues:read"
  | "pull_requests:read"
  | "contents:read"
  | "contents:write"
  | "checks:read"
  | "statuses:read";
type ReadDefinition = readonly [
  title: string,
  nativePath: string,
  permission: Permission,
  required: readonly InputField[],
  optional?: readonly InputField[],
];

export const GITHUB_REVIEW_THREADS_QUERY = `query KeikoPullRequestReviewThreads(
  $repository: ID!, $number: Int!, $first: Int!, $cursor: String
) {
  node(id: $repository) {
    ... on Repository {
      databaseId
      pullRequest(number: $number) {
        reviewThreads(first: $first, after: $cursor) {
          pageInfo { endCursor hasNextPage }
          nodes {
            id isResolved isOutdated path line
            comments(first: 8) {
              totalCount
              nodes { id body authorAssociation url author { login } }
            }
          }
        }
      }
    }
  }
}`;

const REVIEW_THREAD_ANCHORS_QUERY = `query KeikoPullRequestReviewThreadAnchors(
  $repository: ID!, $number: Int!, $last: Int!, $cursor: String
) {
  node(id: $repository) {
    ... on Repository {
      databaseId
      pullRequest(number: $number) {
        number
        reviewThreads(last: $last, before: $cursor) {
          pageInfo { startCursor hasPreviousPage }
          nodes {
            path diffSide startDiffSide originalLine originalStartLine
            comments(first: 1) { nodes { databaseId } }
          }
        }
      }
    }
  }
}`;

const REVIEW_THREAD_ANCHOR_TOOL = "github.review-thread-anchors";
const REVIEW_THREAD_ANCHOR_QUERY_DIGEST = sha256Hex(REVIEW_THREAD_ANCHORS_QUERY);

/** Internal readback only. REST identifies the comment but can omit its original line and side. */
export const githubReviewThreadAnchorOperation = Object.freeze({
  tool: REVIEW_THREAD_ANCHOR_TOOL,
  effect: "remote-read",
  permission: "pull_requests:read",
  method: "POST",
  nativePath: "/graphql",
  identity: `${REVIEW_THREAD_ANCHOR_TOOL} ${REVIEW_THREAD_ANCHOR_QUERY_DIGEST}`,
  document: REVIEW_THREAD_ANCHORS_QUERY,
  contractDigest: sha256Hex(
    canonicalise({
      tool: REVIEW_THREAD_ANCHOR_TOOL,
      effect: "remote-read",
      permission: "pull_requests:read",
      document: REVIEW_THREAD_ANCHOR_QUERY_DIGEST,
    }),
  ),
} as const);

const READS = {
  "github.issue": ["Read one issue", `${REPO}/issues/{issue_number}`, "issues:read", ["number"]],
  "github.search-issues": [
    "Search issues across the Pod or one named repository",
    "/search/issues",
    "issues:read",
    ["query"],
    ["page", "cursor"],
  ],
  "github.search-pulls": [
    "Search pull requests across the Pod or one named repository",
    "/search/issues",
    "pull_requests:read",
    ["query"],
    ["page", "cursor"],
  ],
  "github.search-code": [
    "Search code in the Pod. Hits identify blobs. For github.content, get the commit from a branch or commit history.",
    "/search/code",
    "contents:read",
    ["query"],
    ["page", "cursor"],
  ],
  "github.branches": ["List branches", `${REPO}/branches`, "contents:read", [], ["page", "cursor"]],
  "github.commits": [
    "Read commit history",
    `${REPO}/commits`,
    "contents:read",
    [],
    ["commit", "page"],
  ],
  "github.repositories": [
    "List repositories visible to this connection",
    "/user/repos",
    "metadata:read",
    [],
    ["page"],
  ],
  "github.pull-requests": [
    "List pull requests",
    `${REPO}/pulls`,
    "pull_requests:read",
    [],
    ["state", "page"],
  ],
  "github.review-queue": [
    "List pull requests requesting my review",
    "/search/issues",
    "pull_requests:read",
    [],
    ["page"],
  ],
  // The standalone review profile lists this tool with its whole output schema; its title and
  // description are this one text, and both count against the profile's 8 KiB catalog bound.
  "github.pull-request": ["Read a pull request", PULL, "pull_requests:read", ["number"]],
  "github.pull-request-diff": [
    "Read the combined pull request diff",
    PULL,
    "pull_requests:read",
    ["number"],
  ],
  "github.pull-request-commits": [
    "Read pull request commits",
    `${PULL}/commits`,
    "pull_requests:read",
    ["number"],
    ["page"],
  ],
  "github.pull-request-files": [
    "Read changed files and patches",
    `${PULL}/files`,
    "pull_requests:read",
    ["number"],
    ["path", "page"],
  ],
  "github.content": [
    "Read a file or directory at a commit",
    `${REPO}/contents/{path}`,
    "contents:read",
    ["commit"],
    ["path"],
  ],
  "github.compare": [
    "Compare two commits",
    `${REPO}/compare/{basehead}`,
    "contents:read",
    ["base", "head"],
    ["page"],
  ],
  "github.check-runs": [
    "Read checks for a commit",
    `${REPO}/commits/{ref}/check-runs`,
    "checks:read",
    ["commit"],
    ["checkName", "page"],
  ],
  "github.commit-status": [
    "Read commit statuses",
    `${REPO}/commits/{ref}/status`,
    "statuses:read",
    ["commit"],
    ["page"],
  ],
  "github.reviews": [
    "Read pull request reviews",
    `${PULL}/reviews`,
    "pull_requests:read",
    ["number"],
    ["page"],
  ],
  "github.pending-review": [
    "Find my pending pull request review",
    `${PULL}/reviews`,
    "pull_requests:read",
    ["number"],
    ["page"],
  ],
  "github.review-comments": [
    "Read pull request review comments",
    `${PULL}/comments`,
    "pull_requests:read",
    ["number"],
    ["page"],
  ],
  "github.issue-comments": [
    "Read pull request conversation comments",
    `${REPO}/issues/{issue_number}/comments`,
    "pull_requests:read",
    ["number"],
    ["page"],
  ],
  "github.review-threads": [
    "Read review threads and their resolution state",
    "KeikoPullRequestReviewThreads",
    "pull_requests:read",
    ["number"],
    ["cursor"],
  ],
  "github.releases": [
    "List releases, newest first. Drafts appear only for people who may publish.",
    `${REPO}/releases`,
    "contents:read",
    [],
    ["page"],
  ],
  "github.release": [
    "Read one release, a draft included, by its release id",
    `${REPO}/releases/{release_id}`,
    "contents:read",
    ["releaseId"],
  ],
  "github.pull-request-template": [
    "Read the repository's pull request template on a base branch. Read it before opening a pull request and keep its headings.",
    `${REPO}/contents/{path}`,
    "contents:read",
    ["branch"],
  ],
  "github.release-by-tag": [
    "Read one release, a draft excluded, by its tag name",
    `${REPO}/releases/tags/{tag}`,
    "contents:read",
    ["tag"],
  ],
  "github.release-assets": [
    "List the files attached to one release: name, size and content digest",
    `${REPO}/releases/{release_id}/assets`,
    "contents:read",
    ["releaseId"],
    ["page"],
  ],
  // GitHub renders release notes from merged pull requests and stores nothing: the POST has no side
  // effect, so it is a read. The text is a preview for a person or the model to put into a draft.
  "github.release-notes": [
    "Generate release notes for a tag as a preview. Nothing is created; use the text in a draft release.",
    `${REPO}/releases/generate-notes`,
    // GitHub requires write access to contents for this preview, although it stores nothing.
    "contents:write",
    ["tag"],
    ["target", "previousTag"],
  ],
  "github.check-failures": [
    "Explain failed checks: summaries, annotations, steps, logs. github.rerun-failed-jobs takes a row's runId, never checkRunId",
    PULL,
    "checks:read",
    ["number"],
  ],
} as const satisfies Readonly<Record<string, ReadDefinition>>;

export type GitHubReadTool = keyof typeof READS;
export interface GitHubReadOperation {
  readonly tool: GitHubReadTool;
  readonly audience: "pod" | "settings";
  readonly effect: "remote-read";
  readonly permission: Permission;
  /** GitHub's documented route, the identity checked against the published API descriptions. */
  readonly nativePath: string;
  /**
   * The route a read is sent to. A repository route is addressed by the repository's immutable ID
   * (`/repositories/{repository_id}/…`), which GitHub serves as an alias of the documented slug
   * route, so a slug that later names another repository cannot be read through a binding.
   */
  readonly wirePath: string;
  readonly method: "GET" | "POST";
  readonly identity: string;
  readonly contractDigest: string;
  readonly declaration: ManagedMcpToolDeclaration;
}

const TEXT_FIELDS = [
  "id",
  "title",
  "text",
  "url",
  "state",
  "author",
  "authorAssociation",
  "commit",
  "reviewCommit",
  "submittedAt",
  "blobSha",
  "base",
  "head",
  "path",
  "name",
  "type",
  "status",
  "conclusion",
  "patch",
  "patchState",
  "threadId",
  "milestone",
  "digest",
  // A failed check annotation's relation to the pull request's changes, and a commit status's place.
  "inChange",
  "details",
] as const;
const COUNT_FIELDS = [
  "number",
  "hiddenContentCount",
  "line",
  "fileCount",
  "reviewCommentCount",
  "commentCount",
  "commitCount",
  "aheadBy",
  "behindBy",
  "checkCount",
  "additions",
  "deletions",
  "changes",
  "byteCount",
] as const;
const FLAG_FIELDS = ["trimmed", "draft", "merged", "resolved", "outdated", "prerelease"] as const;
const ITEM = {
  type: "object",
  properties: {
    ...Object.fromEntries(TEXT_FIELDS.map((name) => [name, { type: "string" }])),
    ...Object.fromEntries(COUNT_FIELDS.map((name) => [name, { type: "integer", minimum: 0 }])),
    ...Object.fromEntries(FLAG_FIELDS.map((name) => [name, { type: "boolean" }])),
    runId: {
      type: "integer",
      minimum: 0,
      description:
        "Workflow run id of a job, step or log row: the run github.rerun-failed-jobs takes.",
    },
    checkRunId: {
      type: "integer",
      minimum: 0,
      description:
        "Check run id of a check summary or annotation row. It is not a workflow run id.",
    },
    // What a failed-check summary could not cover, as closed flags the card localises.
    gaps: {
      type: "array",
      maxItems: 4,
      items: { type: "string", enum: ["left-out", "status", "job-detail", "log"] },
    },
    labels: { type: "array", maxItems: 100, items: { type: "string" } },
    assignees: { type: "array", maxItems: 100, items: { type: "string" } },
    untrusted: { type: "boolean", enum: [true] },
  },
  required: [],
  additionalProperties: false,
};
export const GITHUB_READ_RESULT = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: ["succeeded", "refused"] },
    operation: {
      type: "string",
      enum: Object.keys(READS).filter((tool) => tool !== "github.repositories"),
    },
    scopeAdd: {
      type: "object",
      properties: {
        podId: { type: "string", maxLength: 36 },
        expectedRevision: { type: "integer", minimum: 1 },
        repository: GITHUB_READ_REPOSITORY,
      },
      required: ["podId", "expectedRevision", "repository"],
      additionalProperties: false,
    },
    ...GITHUB_READ_REFUSAL_SCHEMA,
    /** Host of the GitHub the Pod is bound to, when a linked pull request belongs to another one. */
    podHost: { type: "string", maxLength: 255 },
    /** Host of the linked pull request that belongs to another GitHub. */
    linkHost: { type: "string", maxLength: 255 },
    repository: { type: "string", maxLength: 164 },
    /** Set when the number named the other kind and this is that issue or pull request. */
    numberIs: { type: "string", enum: GITHUB_NUMBER_KINDS },
    items: { type: "array", maxItems: GITHUB_READ_MAX_ITEMS, items: ITEM },
    nextPage: CHANGED_FILES_PAGE,
    nextCursor: GITHUB_READ_INPUT_FIELDS.cursor,
    revision: SHA,
    baseRevision: SHA,
    truncated: { type: "boolean" },
    incompleteReason: { type: "string", enum: ["compare-file-cap", "search-incomplete"] },
    nativeRefused: { type: "boolean" },
    hiddenContentCount: { type: "integer", minimum: 0 },
    searchedRepositories: { type: "integer", minimum: 0 },
    totalRepositories: { type: "integer", minimum: 1 },
    retryAfterSeconds: { type: "integer", minimum: 0 },
    resetAt: { type: "integer", minimum: 0 },
  },
  required: ["outcome"],
  additionalProperties: false,
};

const REPOSITORY_LIST_RESULT = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["listed", "failed"] },
    operation: { type: "string", enum: ["github.repositories"] },
    ...GITHUB_READ_REFUSAL_SCHEMA,
    repositories: {
      type: "array",
      maxItems: GITHUB_REPOSITORY_PAGE_SIZE,
      items: {
        type: "object",
        properties: {
          id: { type: "integer", minimum: 1 },
          owner: { type: "string", maxLength: 63 },
          name: { type: "string", maxLength: 100 },
        },
        required: ["id", "owner", "name"],
        additionalProperties: false,
      },
    },
    nextPage: REPOSITORY_PAGE,
    permissions: {
      type: "array",
      maxItems: GITHUB_REPOSITORY_PERMISSIONS.length,
      items: { type: "string", enum: GITHUB_REPOSITORY_PERMISSIONS },
    },
    retryAfterSeconds: { type: "integer", minimum: 0 },
    resetAt: { type: "integer", minimum: 0 },
  },
  required: ["status"],
  additionalProperties: false,
} as const;

function inputSchema(
  tool: GitHubReadTool,
  required: readonly InputField[],
  optional: readonly InputField[],
): CatalogJsonObject {
  const properties: Record<string, CatalogJsonObject> = { repository: GITHUB_READ_REPOSITORY };
  for (const field of [...required, ...optional])
    properties[field] = GITHUB_READ_INPUT_FIELDS[field];
  if (tool === "github.pull-request-files") properties.page = CHANGED_FILES_PAGE;
  return { type: "object", properties, required, additionalProperties: false };
}

function repositoryIdRoute(nativePath: string): string {
  return nativePath.startsWith(REPO)
    ? `/repositories/{repository_id}${nativePath.slice(REPO.length)}`
    : nativePath;
}

/** A failed job's log read (two hops, up to 16 MiB) may take this long on the transport. */
export const GITHUB_JOB_LOG_TIMEOUT_MS = 60_000;
/** One check-failures read excerpts the logs of at most this many failed jobs. */
export const GITHUB_CHECK_FAILURE_LOG_READS = 2;
/**
 * The failed-check explanation reads its logs inside its own deadline: every log it may excerpt at
 * the full log timeout, plus the time of the ordinary reads around them, so a slow log storage
 * ends as an unavailable log and never as a deadline that takes the whole explanation with it.
 */
const GITHUB_CHECK_FAILURES_DEADLINE_MS =
  GITHUB_CHECK_FAILURE_LOG_READS * GITHUB_JOB_LOG_TIMEOUT_MS + 60_000;

function readDescriptor(
  tool: GitHubReadTool,
  title: string,
  audience: GitHubReadOperation["audience"],
  required: readonly InputField[],
  optional: readonly InputField[],
): ReturnType<typeof createToolDescriptor> {
  return createToolDescriptor({
    toolRef: createToolRef(`keiko.${tool.replaceAll("-", ".")}`, 1),
    description: title,
    inputSchema:
      audience === "settings"
        ? {
            type: "object",
            properties: { page: REPOSITORY_PAGE },
            required: [],
            additionalProperties: false,
          }
        : inputSchema(tool, required, optional),
    resultSchema: audience === "settings" ? REPOSITORY_LIST_RESULT : GITHUB_READ_RESULT,
    effects: ["connector-access"],
    actionMapping: [{ action: tool, effects: ["connector-access"] }],
    policyReferences: ["adr-0128"],
    handlerRequirement: { id: "github-read", contractVersion: 1 },
    bounds: {
      maxArgumentBytes: 4096,
      maxResultBytes: 65536,
      maxResultCount: GITHUB_READ_MAX_ITEMS,
      maxDurationMs: tool === "github.check-failures" ? GITHUB_CHECK_FAILURES_DEADLINE_MS : 30000,
    },
    idempotency: "server-key-required",
    cancellation: "before-effect",
  });
}

function operation(tool: GitHubReadTool, definition: ReadDefinition): GitHubReadOperation {
  const [title, nativePath, permission, required, optional = []] = definition;
  const graph = tool === "github.review-threads";
  const notes = tool === "github.release-notes";
  const audience = tool === "github.repositories" ? "settings" : "pod";
  const method = graph || notes ? "POST" : "GET";
  const identity = graph
    ? `${nativePath} ${sha256Hex(GITHUB_REVIEW_THREADS_QUERY)}`
    : `${method} ${nativePath}`;
  const descriptor = readDescriptor(tool, title, audience, required, optional);
  const wirePath = repositoryIdRoute(nativePath);
  const contractDigest = sha256Hex(
    canonicalise({
      tool,
      identity,
      wirePath,
      permission,
      audience,
      descriptor: descriptor.descriptorDigest,
    }),
  );
  const declaration = Object.freeze({ name: tool, title, risk: "read" as const, descriptor });
  return Object.freeze({
    tool,
    audience,
    effect: "remote-read",
    permission,
    method,
    nativePath,
    wirePath,
    identity,
    contractDigest,
    declaration,
  });
}

export const githubRepositoryListOperation = operation(
  "github.repositories",
  READS["github.repositories"],
);
const podOperations = Object.freeze(
  (Object.keys(READS) as GitHubReadTool[])
    .filter((tool) => tool !== "github.repositories")
    .map((tool) => operation(tool, READS[tool])),
);
const operations = Object.freeze([githubRepositoryListOperation, ...podOperations]);

export function githubReadOperations(): readonly GitHubReadOperation[] {
  return operations;
}

export function githubPodReadOperations(): readonly GitHubReadOperation[] {
  return podOperations;
}

const BRANCH = { type: "string", minLength: 1, maxLength: 255 } as const;
const NAMES = {
  type: "array",
  maxItems: 100,
  uniqueItems: true,
  items: { type: "string", minLength: 1, maxLength: 100 },
} as const;
export const GITHUB_WRITE_FIELDS = {
  // The immutable Pod scope validates and resolves the full repository name before confirmation.
  repository: { type: "string", minLength: 3, maxLength: 164 },
  number: GITHUB_READ_INPUT_FIELDS.number,
  title: { type: "string", minLength: 1, maxLength: 256 },
  body: { type: "string", maxLength: 65536 },
  state: { type: "string", enum: ["open", "closed"] },
  assignees: NAMES,
  labels: NAMES,
  reviewers: NAMES,
  teamReviewers: NAMES,
  milestone: { anyOf: [GITHUB_READ_INPUT_FIELDS.number, { type: "null" }] },
  branch: BRANCH,
  head: BRANCH,
  base: BRANCH,
  draft: { type: "boolean" },
  commit: GITHUB_READ_INPUT_FIELDS.commit,
  threadId: { type: "string", minLength: 1, maxLength: 256 },
  strategy: { type: "string", enum: ["merge-commit", "rebase", "squash"] },
  tag: BRANCH,
  target: BRANCH,
  prerelease: { type: "boolean" },
  releaseId: RELEASE_ID,
  runId: RELEASE_ID,
} as const;

type Field = keyof typeof GITHUB_WRITE_FIELDS;
type Definition = readonly [
  title: string,
  required: readonly Field[],
  optional?: readonly Field[],
  needsChange?: boolean,
];
const DEFINITIONS = {
  "github.create-issue": ["Create an issue", ["title"], ["body"]],
  "github.update-issue": [
    "Edit issue text, state or milestone. Replace assignees or labels on an issue or PR.",
    ["number"],
    ["title", "body", "state", "assignees", "labels", "milestone"],
    true,
  ],
  "github.comment-issue": [
    "Add a conversation comment to an issue or pull request",
    ["number", "body"],
  ],
  "github.create-pull-request": [
    "Open a pull request between branches in the repository, optionally as a draft. Read the repository's pull request template for the base branch first and keep its headings in the body.",
    ["head", "base", "title"],
    ["body", "draft"],
  ],
  "github.update-pull-request": [
    "Change the title, body or base branch of a pull request",
    ["number"],
    ["title", "body", "base"],
    true,
  ],
  "github.mark-ready": ["Mark a draft pull request ready for review", ["number"]],
  "github.request-reviewers": [
    "Request users or teams to review a pull request",
    ["number"],
    ["reviewers", "teamReviewers"],
    true,
  ],
  "github.remove-reviewers": [
    "Remove requested users or teams from a pull request",
    ["number"],
    ["reviewers", "teamReviewers"],
    true,
  ],
  "github.create-branch": ["Create a remote branch at an exact commit", ["branch", "commit"]],
  "github.delete-branch": ["Delete a remote branch", ["branch"]],
  "github.resolve-thread": ["Resolve a review thread on a pull request", ["number", "threadId"]],
  "github.reopen-thread": [
    "Reopen a resolved review thread on a pull request",
    ["number", "threadId"],
  ],
  "github.merge-pull-request": [
    "Request an explicit merge of this exact pull request head after readiness checks and the person's approval",
    ["number", "head", "strategy"],
  ],
  "github.create-release": [
    "Create a DRAFT release for a tag. A draft is not public. Publishing it is a separate step that always asks the person.",
    ["tag"],
    ["title", "body", "target", "prerelease"],
  ],
  "github.publish-release": [
    "Publish an existing draft release by its release id. This makes it public, so it always asks the person.",
    ["releaseId"],
  ],
  "github.rerun-failed-jobs": [
    "Run the failed jobs of a workflow run again. Name the pull request and the workflow run id (the runId of a github.check-failures job, step or log row, never a checkRunId); the run must belong to the pull request's current head.",
    ["number", "runId"],
  ],
} as const satisfies Record<GitHubEverydayWriteOperation, Definition>;

const GITHUB_WRITE_RESULT = {
  type: "object",
  properties: {
    operation: { type: "string" },
    outcome: { type: "string", enum: ["completed", "refused"] },
    reason: { type: "string" },
    message: { type: "string" },
    number: GITHUB_READ_INPUT_FIELDS.number,
    id: { type: "integer", minimum: 1 },
    blockers: { type: "array", maxItems: 100, items: { type: "string" } },
    repository: GITHUB_READ_REPOSITORY,
    head: { type: "string" },
    sha: { type: "string" },
    url: { type: "string" },
    rule: { type: "string" },
    podHost: { type: "string", maxLength: 255 },
    linkHost: { type: "string", maxLength: 255 },
    ...GITHUB_NOT_SUPPORTED_FIELDS,
  },
  required: ["outcome"],
  additionalProperties: false,
} as const;

export function gitHubWriteDeclaration(
  name: string,
  description: string,
  inputSchema: CatalogJsonObject,
): ManagedMcpToolDeclaration {
  return {
    name,
    title: description,
    risk: "write",
    descriptor: createToolDescriptor({
      toolRef: createToolRef(`keiko.${name.replaceAll("-", ".")}`, 1),
      description,
      inputSchema,
      resultSchema: GITHUB_WRITE_RESULT,
      effects: ["connector-access"],
      actionMapping: [{ action: name, effects: ["connector-access"] }],
      policyReferences: ["adr-0087", "adr-0128", "adr-0138"],
      handlerRequirement: { id: "github-write", contractVersion: 1 },
      bounds: {
        maxArgumentBytes: 240000,
        maxResultBytes: 65536,
        maxResultCount: 1,
        maxDurationMs: 480000,
      },
      idempotency: "server-key-required",
      cancellation: "before-effect",
    }),
  };
}

export interface GitHubWriteOperation {
  readonly tool: GitHubEverydayWriteOperation;
  readonly identity: string;
  readonly declaration: ManagedMcpToolDeclaration;
}

function writeOperation(tool: GitHubEverydayWriteOperation): GitHubWriteOperation {
  const [title, required, optional = [], needsChange]: Definition = DEFINITIONS[tool];
  const fields: readonly Field[] = ["repository", ...required, ...optional];
  const properties = Object.fromEntries(fields.map((field) => [field, GITHUB_WRITE_FIELDS[field]]));
  if (tool === "github.merge-pull-request") properties.head = GITHUB_READ_INPUT_FIELDS.head;
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties,
    required,
    additionalProperties: false,
    ...(needsChange === true ? { anyOf: optional.map((field) => ({ required: [field] })) } : {}),
  };
  return Object.freeze({
    tool,
    identity: tool,
    declaration: gitHubWriteDeclaration(tool, title, schema),
  });
}

export const githubWriteOperations = Object.freeze(
  GITHUB_EVERYDAY_WRITE_OPERATIONS.map(writeOperation),
);
