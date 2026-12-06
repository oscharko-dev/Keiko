import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import {
  readGitRawChangesAtHead,
  readGitStageCandidate,
  readGitStageSupport,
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
  raw: RawChangesRead,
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
}

/** What a commit would take from the index now, bound to the exact HEAD, branch and index. */
export async function readChatGitCommitIndex(
  options: Pick<ChatGitStageOptions, "context" | "execution">,
): Promise<ChatGitCommitIndex | undefined> {
  const { context, execution } = options;
  const raw = await readGitRawChangesAtHead(runtimeGitReadDeps(context, execution));
  logDeniedPathExclusion(execution, context.correlationId, raw.deniedPathCount);
  logLargeFilesStreamed(execution, context.correlationId, "status", raw);
  if (raw.truncated || !isSafeGitRefName(raw.branch)) return undefined;
  const staged = raw.changes.filter((change) => change.staged).map(({ path }) => path);
  return { verified: verifiedIndexPrecondition(raw), staged };
}

export async function planChatGitStage(
  options: ChatGitStageOptions,
  kind: "stage" | "unstage",
  requested: readonly string[],
): Promise<GitStageCommand | GitUnstageCommand | undefined> {
  const { context, execution, current } = options;
  if (!current()) return undefined;
  const raw = await readGitRawChangesAtHead(runtimeGitReadDeps(context, execution));
  logDeniedPathExclusion(execution, context.correlationId, raw.deniedPathCount);
  logLargeFilesStreamed(execution, context.correlationId, "status", raw);
  if (!current() || raw.truncated || !isSafeGitRefName(raw.branch)) return undefined;
  const admit = kind === "stage" ? admitStageSelection : admitUnstageSelection;
  const selected = await admit(context, execution, requested, raw);
  if (selected === undefined || !current()) return undefined;
  const pathspecs = selected.map(({ path }) => path);
  const verified = verifiedIndexPrecondition(raw);
  if (kind === "unstage") return { kind, pathspecs, verified };
  const worktreeDigest = await candidateDigest(options, pathspecs);
  return worktreeDigest === undefined
    ? undefined
    : { kind, pathspecs, verified, worktreeDigest, includeUntracked: true };
}
