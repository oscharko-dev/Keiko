import {
  buildGitHubCodeContextArgv,
  buildGitHubCodeContextCommentsArgv,
  gitHubCodeContextRawObjectFrom,
  type CodeContextConnector,
  type CodeContextRawObject,
  type CodeContextRef,
  type GitHubCodeContextRef,
} from "./codeContextConnector.js";

export interface GitHubCodeContextReadContext {
  readonly signal?: AbortSignal | undefined;
  readonly correlationId?: string | undefined;
}

export interface GitHubCodeContextApiPort {
  readJson(argv: readonly string[], context?: GitHubCodeContextReadContext): Promise<unknown>;
}

export const GITHUB_CODE_CONTEXT_ALLOWED_SUBCOMMANDS: readonly string[] = Object.freeze(["api"]);

// The read boundary of the coding-context surface is the typed GitHub connector request built in
// `githubConnectorCodeContextPort.ts` (closed by immutable repository, issue number and bounded
// conversation reads). The former `gh` command allowlist survives only as a regression fixture
// under `github-cli-regression/`; no production path spawns `gh`.

export function createGitHubCodeContextConnector(
  api: GitHubCodeContextApiPort,
): CodeContextConnector {
  return {
    read: async (ref): Promise<CodeContextRawObject> => readGitHubCodeContext(api, ref),
  };
}

export function gitHubCodeContextArgvIsGoverned(argv: readonly string[]): boolean {
  return argv.length > 0 && GITHUB_CODE_CONTEXT_ALLOWED_SUBCOMMANDS.includes(argv[0] ?? "");
}

async function readGitHubCodeContext(
  api: GitHubCodeContextApiPort,
  ref: CodeContextRef,
): Promise<CodeContextRawObject> {
  const githubRef = assertGitHubRef(ref);
  const [objectJson, commentsJson] = await Promise.all([
    api.readJson(buildGitHubCodeContextArgv(githubRef)),
    api.readJson(buildGitHubCodeContextCommentsArgv(githubRef)),
  ]);
  // KEIKO-#3384 B5-11/B5-15/reuse-duplication-1: this connector used to carry its own private
  // GitHub-object-to-CodeContextRawObject mapper, a byte-for-byte duplicate of the projection
  // codeContextConnector.ts owns, except it silently dropped the identity fields
  // (providerId/providerNodeId/state/isPullRequest/commentCount) the shared jq projection already
  // fetches. Call the canonical mapper so this connector's consumers (the chat/@mention
  // coding-context pack route and the editor's connected-context provider) see the same identity
  // fields the issue-resolution security path already relies on, and so there is exactly one
  // owner of the gh-api-to-CodeContextRawObject projection.
  return gitHubCodeContextRawObjectFrom(githubRef, objectJson, commentsJson);
}

function assertGitHubRef(ref: CodeContextRef): GitHubCodeContextRef {
  if (ref.source !== "github") throw new Error("GitHub connector received non-GitHub ref");
  return ref;
}
