import { resolve } from "node:path";
import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { githubWorkspaceRepository } from "../github/workspaceRemote.js";
import type { GitHubWorkspaceBinding } from "../github/workspaceBinding.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import type { GitRead, PersonReviewContext } from "./personPushReview.js";

const FETCH_HEAD_MAX_BYTES = 262_144;
// Each object id becomes one Git argument. Leave room for the rest of the command on Windows.
const MAX_HEADS_IN_REVIEW = 256;

/** An isolated fetch imports from a local scratch repository named for its actual source. */
export function fetchSourceDirectory(address: string, complete: boolean): string {
  return `${complete ? "source-all" : "source"}-${sha256Hex(address)}`;
}

function fetchHeadText(
  { workspace: { root }, deps, correlationId }: PersonReviewContext,
  file: string,
): string | undefined {
  try {
    return nodeWorkspaceFs.readFileUtf8WithinRootSameDescriptor?.(
      root,
      resolve(root, file),
      FETCH_HEAD_MAX_BYTES,
      "reject",
      "complete",
    ).rawText;
  } catch (error) {
    // A fresh clone need not have FETCH_HEAD yet. Neither absence nor a failed read is evidence.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    emitServerDiagnostic(deps.diagnostics, {
      ...serverDiagnosticFromError({
        correlationId,
        operation: "git-delivery.fetch-head-read",
        source: "git-window",
        error,
        summary: "workspace-read-failed",
        redact: (): string => "workspace-read-failed",
      }),
      diagnosticOutcome: "source-skipped",
    });
    return undefined;
  }
}

function fetchSourceKind(
  source: string,
  binding: GitHubWorkspaceBinding,
): "complete" | "partial" | undefined {
  if (source.startsWith("file://")) {
    const isolated = connectedFetchUrl(binding);
    if (source.endsWith(`/${fetchSourceDirectory(isolated, true)}`)) return "complete";
    if (source.endsWith(`/${fetchSourceDirectory(isolated, false)}`)) return "partial";
    return undefined;
  }
  const repository = githubWorkspaceRepository(source, binding.endpoints.webUrl);
  return repository?.toLowerCase() ===
    `${binding.repository.owner}/${binding.repository.name}`.toLowerCase()
    ? "partial"
    : undefined;
}

interface FetchedBranches {
  readonly heads: ReadonlyMap<string, string>;
  readonly complete: boolean;
}

function parseFetchedHeads(text: string, binding: GitHubWorkspaceBinding): FetchedBranches {
  const heads = new Map<string, string>();
  let complete = true;
  const lines = text.split(/\r?\n/u).filter((line) => line !== "");
  for (const line of lines) {
    const [, oid, branch, source] =
      /^([0-9a-f]+)\t(?:not-for-merge)?\tbranch '([^\t ]+)' of (.+)$/u.exec(line) ?? [];
    const kind = source === undefined ? undefined : fetchSourceKind(source, binding);
    complete &&= kind === "complete";
    if (!isGitObjectId(oid) || branch === undefined || kind === undefined) continue;
    // Git can append multiple fetches. A contradictory entry may not vouch for a tracked ref.
    const previous = heads.get(branch);
    heads.set(branch, previous === undefined || previous === oid ? oid : "");
  }
  return { heads, complete };
}

interface FetchObservation {
  readonly context: PersonReviewContext;
  readonly alias: string;
  readonly binding: GitHubWorkspaceBinding;
}

/** Verify the exact remote-tracking heads against Git's last recorded source before counting. */
export async function fetchedBranchHeads(
  read: GitRead,
  observation: FetchObservation,
): Promise<FetchedBranches | undefined> {
  const { context, alias, binding } = observation;
  const prefix = `refs/remotes/${alias}/`;
  const [location, refs] = await Promise.all([
    read(["rev-parse", "--git-path", "FETCH_HEAD"]),
    read(["for-each-ref", "--format=%(refname)%09%(objectname)%09%(symref)", prefix]),
  ]);
  if (location.exitCode !== 0 || location.truncated || refs.exitCode !== 0 || refs.truncated)
    return undefined;
  const text = fetchHeadText(context, location.stdout.trim());
  if (text === undefined) return undefined;
  const fetched = parseFetchedHeads(text, binding);
  const tracked = trackingHeads(refs.stdout, prefix, fetched.heads);
  if (tracked === undefined) return undefined;
  return { heads: tracked, complete: fetched.complete && tracked.size === fetched.heads.size };
}

function parseTrackingLine(
  line: string,
  prefix: string,
): { readonly branch: string; readonly oid: string } | "symbolic-head" | undefined {
  const [ref = "", oid, symbolic] = line.split("\t");
  if (ref === `${prefix}HEAD` && symbolic?.startsWith(prefix) === true) return "symbolic-head";
  if (!ref.startsWith(prefix) || symbolic !== "" || !isGitObjectId(oid)) return undefined;
  return { branch: ref.slice(prefix.length), oid };
}

function trackingHeads(
  listing: string,
  prefix: string,
  fetched: ReadonlyMap<string, string>,
): Map<string, string> | undefined {
  const tracked = new Map<string, string>();
  for (const line of listing.split(/\r?\n/u)) {
    if (line === "") continue;
    const head = parseTrackingLine(line, prefix);
    if (head === "symbolic-head") continue;
    if (head === undefined || fetched.get(head.branch) !== head.oid) return undefined;
    tracked.set(head.branch, head.oid);
  }
  return tracked.size === 0 || tracked.size > MAX_HEADS_IN_REVIEW ? undefined : tracked;
}

/** The repository address the connected fetch contacts: the one the GitHub Pod binds. */
export function connectedFetchUrl(binding: GitHubWorkspaceBinding): string {
  const { owner, name } = binding.repository;
  return `${binding.endpoints.webUrl}/${owner}/${name}.git`;
}
