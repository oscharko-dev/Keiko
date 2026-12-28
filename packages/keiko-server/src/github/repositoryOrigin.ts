import {
  githubConnectionEndpoints,
  type GitHubConnectionEndpoints,
} from "@oscharko-dev/keiko-connectors";
import {
  GITHUB_COM_WEB_URL,
  canonicalGitHubOwnerAndRepo,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import { gitHubStorageFailure } from "./storageFailure.js";
import { inspectGitHubWorkspaceRemote } from "./workspaceBinding.js";
import { githubWorkspaceRepository } from "./workspaceRemote.js";

/**
 * Which GitHub repository a checkout belongs to: the server's web root and `owner/repository`.
 * Produced only by `githubRepositoryOrigin`, so no caller decides on its own what counts as GitHub.
 */
export interface GitHubRepositoryOrigin {
  readonly webUrl: string;
  readonly ownerAndRepo: string;
}

export type GitHubRepositoryOriginDeps = Parameters<typeof inspectGitHubWorkspaceRemote>[0];

/**
 * The live answer for one remote address, bound to the GitHub Pods of the composed server. A caller
 * that knows its operation passes the observer, so an unrecognised remote is logged with its reason.
 */
export type GitHubRepositoryOriginResolver = (
  remoteUrl: string,
  onUnrecognised?: UnrecognisedGitHubOriginObserver,
) => GitHubRepositoryOrigin | undefined;

// Checkout identity can omit user info. Connector dispatch still checks the original remote.
function withoutHttpsUserInfo(remoteUrl: string): string {
  return remoteUrl.replace(/^https:\/\/[^/@?#\s\\]+@/iu, "https://");
}

export function githubComOrigin(ownerAndRepo: string): GitHubRepositoryOrigin {
  return { webUrl: GITHUB_COM_WEB_URL, ownerAndRepo };
}

export function githubOwnerAndRepoFromRemoteUrl(remoteUrl: string): string | undefined {
  return githubWorkspaceRepository(withoutHttpsUserInfo(remoteUrl), GITHUB_COM_WEB_URL);
}

/** Recognises github.com alone, for readers composed without the GitHub Pods. */
export function githubComRepositoryOrigin(remoteUrl: string): GitHubRepositoryOrigin | undefined {
  const named = githubOwnerAndRepoFromRemoteUrl(remoteUrl);
  return named === undefined ? undefined : githubComOrigin(named);
}

/** Why a remote is no GitHub repository: closed and body-free, for the Activity Log. */
export type UnrecognisedGitHubOriginReason =
  | "remote-not-github"
  | "repository-not-in-pod"
  | "connection-ambiguous"
  | "connection-outdated"
  | "connection-store-unreadable";

export interface UnrecognisedGitHubOrigin {
  readonly unrecognised: UnrecognisedGitHubOriginReason;
  /** What failed, for the reason that is a failure. */
  readonly cause?: unknown;
}

export type UnrecognisedGitHubOriginObserver = (origin: UnrecognisedGitHubOrigin) => void;

type WorkspaceRemoteInspection = ReturnType<typeof inspectGitHubWorkspaceRemote>;

function unrecognisedReason(
  inspection: Extract<WorkspaceRemoteInspection, { readonly kind: "unbound" }>,
): UnrecognisedGitHubOriginReason {
  if (inspection.reason === "ambiguous") return "connection-ambiguous";
  if (inspection.outdated === true) return "connection-outdated";
  return inspection.reason === "no-pod" ? "remote-not-github" : "repository-not-in-pod";
}

/**
 * github.com is recognised by name. Any other host is GitHub only when a current, verified
 * connection of this person holds exactly this repository in a GitHub Pod: never because of a name
 * in the address, and never by asking the host itself. Pods that cannot be read recognise nothing,
 * and that is its own reason: a damaged file must not stop work on a remote that needs no Pod.
 * Reading them opens the connection store as well, so a failure of either store counts.
 */
export function inspectGitHubRepositoryOrigin(
  deps: GitHubRepositoryOriginDeps,
  remoteUrl: string,
): GitHubRepositoryOrigin | UnrecognisedGitHubOrigin {
  const hosted = githubComRepositoryOrigin(remoteUrl);
  if (hosted !== undefined) return hosted;
  let inspection: WorkspaceRemoteInspection;
  try {
    inspection = inspectGitHubWorkspaceRemote(deps, withoutHttpsUserInfo(remoteUrl));
  } catch (error) {
    if (gitHubStorageFailure(error) === undefined) throw error;
    return { unrecognised: "connection-store-unreadable", cause: error };
  }
  if (inspection.kind === "unbound") return { unrecognised: unrecognisedReason(inspection) };
  const { endpoints, repository } = inspection.binding;
  return { webUrl: endpoints.webUrl, ownerAndRepo: `${repository.owner}/${repository.name}` };
}

export function githubRepositoryOrigin(
  deps: GitHubRepositoryOriginDeps,
  remoteUrl: string,
  onUnrecognised?: UnrecognisedGitHubOriginObserver,
): GitHubRepositoryOrigin | undefined {
  const inspected = inspectGitHubRepositoryOrigin(deps, remoteUrl);
  if ("webUrl" in inspected) return inspected;
  onUnrecognised?.(inspected);
  return undefined;
}

/**
 * Digest of the canonical host/owner/repository identity, shared by all remote URL spellings. For
 * github.com it is the digest every stored run, receipt and approval already carries.
 */
export function githubOriginDigest(origin: GitHubRepositoryOrigin): string {
  const root = origin.webUrl.slice("https://".length);
  return sha256Hex(`${root}/${canonicalGitHubOwnerAndRepo(origin.ownerAndRepo)}`);
}

const REMOTE_HOST_AND_PATH =
  /^(?:(?:https|git):\/\/([^/?#@\s\\]+)\/|ssh:\/\/git@([^/?#@:\s\\]+)(?::22)?\/|git@([a-z0-9_.-]+):)([^?#\s\\]+)$/iu;

/** The web root a remote would have if it named a GitHub repository. A form, never a proof. */
function spelledEndpoints(remoteUrl: string): GitHubConnectionEndpoints | undefined {
  const [, webHost, sshHost, scpHost, path = ""] = REMOTE_HOST_AND_PATH.exec(remoteUrl) ?? [];
  const host = webHost ?? sshHost ?? scpHost;
  if (host === undefined) return undefined;
  const prefix = path.replace(/\/$/u, "").split("/").slice(0, -2);
  const root = `https://${host.toLowerCase().replace(/:443$/u, "")}`;
  return githubConnectionEndpoints([root, ...prefix].join("/"));
}

/**
 * Whether a remote still names the repository a digest was admitted for. It needs no connection,
 * because it admits nothing: it only answers "has the remote changed", so a removed connection is
 * not mistaken for a replaced repository. One form stays open: an SSH remote cannot spell the port
 * of the server's web address, so without the connection it reads as changed, which stops the
 * delivery.
 */
export function remoteNamesGitHubDigest(remoteUrl: string, admittedDigest: string): boolean {
  const remote = withoutHttpsUserInfo(remoteUrl.trim());
  const webUrl = spelledEndpoints(remote)?.webUrl;
  if (webUrl === undefined) return false;
  const ownerAndRepo = githubWorkspaceRepository(remote, webUrl);
  return (
    ownerAndRepo !== undefined && githubOriginDigest({ webUrl, ownerAndRepo }) === admittedDigest
  );
}
