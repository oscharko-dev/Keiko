import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import {
  readGitRawChangesAtHead,
  readGitStageCandidate,
  readGitStagedChangesAtHead,
  readGitStagedRows,
  takesUnnamedEntry,
  withGitStagedRenameSources,
  readGitStageSupport,
  readStagedPaths,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { GitStageCommand, GitUnstageCommand } from "@oscharko-dev/keiko-tools";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import type { GitDeliveryExecutionSeams } from "./execution.js";
import {
  admitStageSelection,
  admitUnstageSelection,
  logDeniedPathExclusion,
  logLargeFilesStreamed,
  runtimeGitReadDeps,
  type RawChangesRead,
  type RuntimeGitReadContext,
} from "./runtimeGitRead.js";

interface ChatGitStageOptions {
  readonly context: RuntimeGitReadContext;
  readonly execution: GitDeliveryExecutionSeams;
  readonly fs: WorkspaceFs;
  readonly current: () => boolean;
}

/** The exact HEAD, branch and index a governed index write or commit is bound to. */
export function verifiedIndexPrecondition(
  raw: Pick<RawChangesRead, "head" | "stagedTreeDigest" | "branch">,
): NonNullable<GitStageCommand["verified"]> {
  return {
    head: raw.head,
    stagedTreeDigest: raw.stagedTreeDigest,
    branchName: raw.branch,
    baseRef: raw.head.kind === "unborn" ? raw.branch : `refs/heads/${raw.branch}`,
    base: raw.head,
  };
}

async function candidateDigest(
  options: ChatGitStageOptions,
  paths: readonly string[],
): Promise<string | undefined> {
  const { context, execution, fs } = options;
  if (!options.current()) return undefined;
  const deps = runtimeGitReadDeps(context, execution);
  if ((await readGitStageSupport(deps, paths, fs)) !== "supported") return undefined;
  const observer = { largeFileCount: 0, streamedBytes: 0, signal: context.signal };
  const digest = await readGitStageCandidate(context.workspace.root, paths, fs, observer);
  logLargeFilesStreamed(execution, context.correlationId, "stage-propose", observer);
  return options.current() ? digest : undefined;
}

export interface ChatGitCommitIndex {
  readonly verified: NonNullable<GitStageCommand["verified"]>;
  readonly staged: readonly string[];
  /** The staged paths the commit adds and the ones it deletes; every other staged path changes. */
  readonly added: readonly string[];
  readonly deleted: readonly string[];
  /** Staged paths Keiko may not show (`git add -f .env` outside Keiko); the commit takes them too. */
  readonly hiddenStagedCount: number;
  /** Staged paths whose name Keiko cannot represent (`a\\b.txt`); the commit takes them too. */
  readonly unrepresentableStagedCount: number;
  /** Paths only marked with `git add -N`: listed in the index, but no commit takes them. */
  readonly intentToAddCount: number;
}

// `git add -N` leaves an index entry without content that `write-tree` omits, and Git's own staged
// diff omits it too: an added path that diff does not name is no change a commit takes. The extra
// read runs only when something was added.
async function intentToAddCount(
  options: Pick<ChatGitStageOptions, "context" | "execution">,
  added: readonly string[],
): Promise<number> {
  if (added.length === 0) return 0;
  const staged = new Set(
    await readStagedPaths(runtimeGitReadDeps(options.context, options.execution)),
  );
  return added.filter((path) => !staged.has(path)).length;
}

/**
 * What a commit would take from the index now, bound to the exact HEAD, branch and index. It reads
 * HEAD against the index only: the working tree is no part of a commit, so the number of tracked
 * files or an unchanged file's name never refuses one.
 */
export async function readChatGitCommitIndex(
  options: Pick<ChatGitStageOptions, "context" | "execution">,
): Promise<ChatGitCommitIndex | undefined> {
  const { context, execution } = options;
  const read = await readGitStagedChangesAtHead(runtimeGitReadDeps(context, execution));
  logDeniedPathExclusion(execution, context.correlationId, read.deniedStagedPathCount);
  if (!isSafeGitRefName(read.branch)) return undefined;
  const added = read.staged.filter((change) => change.indexStatus === "A").map(({ path }) => path);
  const deleted = read.staged
    .filter((change) => change.indexStatus === "D")
    .map(({ path }) => path);
  return {
    verified: verifiedIndexPrecondition(read),
    staged: read.staged.map(({ path }) => path),
    added,
    deleted,
    hiddenStagedCount: read.deniedStagedPathCount,
    unrepresentableStagedCount: read.unrepresentableStagedPathCount,
    intentToAddCount: await intentToAddCount(options, added),
  };
}

/**
 * Why a stage or unstage request has nothing to give Git: no requested path names a change of that
 * kind (`nothing-selected`), only some do (`partly-selected`; the request is refused whole, like
 * every selection), the changes were too many or too large to judge the request against
 * (`output-truncated`), or the repository holds a file name the status read cannot represent, so
 * whether that file changed is unknown (`unrepresentable-path`), or Git would take staged changes
 * with it that the request does not name (`takes-unnamed-changes`).
 */
export type ChatGitStageRefusal =
  | "nothing-selected"
  | "partly-selected"
  | "output-truncated"
  | "unrepresentable-path"
  | "takes-unnamed-changes";

// A refused selection is refused whole; whether any one of its paths alone would have been taken
// tells "nothing to do" apart from "only some of these".
async function refusedSelection(
  { context, execution }: ChatGitStageOptions,
  admit: typeof admitStageSelection,
  requested: readonly string[],
  raw: RawChangesRead,
): Promise<"nothing-selected" | "partly-selected"> {
  for (const path of requested)
    if ((await admit(context, execution, [path], raw)) !== undefined) return "partly-selected";
  return "nothing-selected";
}

function truncationRefusal(raw: RawChangesRead): "output-truncated" | "unrepresentable-path" {
  return raw.unrepresentablePathCount > 0 ? "unrepresentable-path" : "output-truncated";
}

// Chat's status shows a staged rename as one change under its new name, while the change list this
// selection is judged against holds both names. The old name joins the request, so its deletion is
// never left staged for the next commit (#3012). An old name the person may not see refuses the request,
// and so does a name that is by now a folder with other staged files, which Git would take as well.
async function admitWholeUnstage(
  context: ChatGitStageOptions["context"],
  execution: ChatGitStageOptions["execution"],
  requested: readonly string[],
  raw?: RawChangesRead,
): ReturnType<typeof admitUnstageSelection> {
  const staged = await readGitStagedRows(runtimeGitReadDeps(context, execution));
  const whole = withGitStagedRenameSources(staged, requested);
  return admitUnstageSelection(context, execution, whole, raw);
}

async function unstageCommand(
  { context, execution }: ChatGitStageOptions,
  pathspecs: readonly string[],
  verified: NonNullable<GitUnstageCommand["verified"]>,
): Promise<GitUnstageCommand | "takes-unnamed-changes"> {
  const staged = await readGitStagedRows(runtimeGitReadDeps(context, execution));
  if (takesUnnamedEntry(staged, pathspecs)) return "takes-unnamed-changes";
  return { kind: "unstage", pathspecs, verified };
}

export async function planChatGitStage(
  options: ChatGitStageOptions,
  kind: "stage" | "unstage",
  requested: readonly string[],
): Promise<GitStageCommand | GitUnstageCommand | ChatGitStageRefusal | undefined> {
  const { context, execution, current } = options;
  if (!current()) return undefined;
  const raw = await readGitRawChangesAtHead(runtimeGitReadDeps(context, execution));
  logDeniedPathExclusion(execution, context.correlationId, raw.deniedPathCount);
  logLargeFilesStreamed(execution, context.correlationId, "status", raw);
  if (!current() || !isSafeGitRefName(raw.branch)) return undefined;
  if (raw.truncated) return truncationRefusal(raw);
  const admit = kind === "stage" ? admitStageSelection : admitWholeUnstage;
  const selected = await admit(context, execution, requested, raw);
  if (!current()) return undefined;
  if (selected === undefined) return refusedSelection(options, admit, requested, raw);
  const pathspecs = selected.map(({ path }) => path);
  const verified = verifiedIndexPrecondition(raw);
  if (kind === "unstage") return unstageCommand(options, pathspecs, verified);
  const worktreeDigest = await candidateDigest(options, pathspecs);
  return worktreeDigest === undefined
    ? undefined
    : { kind, pathspecs, verified, worktreeDigest, includeUntracked: true };
}
