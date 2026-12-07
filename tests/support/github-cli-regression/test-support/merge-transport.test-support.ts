import {
  createGitHubCiReader,
  createGitHubJourneyReader,
  createGitHubMergeAdapter,
  readGitHubBranchProtection,
  type GitBranchProtectionReadResult,
  type GitDeliveryObservationPort,
  type GitHubMergeAdapterDependencies,
  type GitHubObservationReaderDependencies,
  type GitMergeProvider,
  type GitMergeProviderCall,
} from "../../../../packages/keiko-tools/src/git-merge-node.js";
import type {
  GitBranchProtectionRequest,
  GitMergeAdapter,
} from "../../../../packages/keiko-tools/src/git-merge-gateway.js";
import type { GitCiProviderReader } from "../../../../packages/keiko-tools/src/git-ci-facts.js";
import type { GitJourneyReader } from "../../../../packages/keiko-tools/src/git-journey-facts.js";
import {
  gitDeliveryCommandContext,
  type GitDeliveryCommandContext,
} from "../../../../packages/keiko-tools/src/git-delivery-command-context.js";
import { gitRemoteReadContext } from "../../../../packages/keiko-tools/src/git-remote-read-context.js";
import { runCommand, type SpawnFn } from "../../../../packages/keiko-tools/src/exec.js";
import type { CommandResult } from "../../../../packages/keiko-tools/src/types.js";
import {
  buildBranchProtectionArgv,
  buildBranchMetadataArgv,
  buildCheckRunsArgv,
  buildDeleteMergedBranchArgv,
  buildMergeArgv,
  buildMergeReadinessArgv,
  buildPullRequestReviewsArgv,
  buildRepoMergeConfigArgv,
  GIT_MERGE_COMMAND_RULES,
} from "./merge-argv.test-support.js";
import { observationArgv } from "./observation-argv.test-support.js";

type LegacyCommandDependencies = Parameters<typeof gitDeliveryCommandContext>[0] & {
  readonly spawn: SpawnFn;
};
type NodeGitMergeAdapterDeps = LegacyCommandDependencies & GitHubMergeAdapterDependencies;
export type NodeGitCiReaderDeps = LegacyCommandDependencies & GitHubObservationReaderDependencies;

function mergeArgv(call: GitMergeProviderCall): readonly string[] {
  switch (call.kind) {
    case "merge-settings":
      return buildRepoMergeConfigArgv(call.target);
    case "merge-pull-facts":
      return buildMergeReadinessArgv(call.target);
    case "merge-review-facts":
      return buildPullRequestReviewsArgv(call.target);
    case "merge-protection":
      return buildBranchProtectionArgv(call.target);
    case "merge-branch-facts":
      return buildBranchMetadataArgv(call.target);
    case "merge-check-facts":
      return buildCheckRunsArgv(call.target.ownerAndRepo, call.target.head);
    case "merge":
      return buildMergeArgv(call.target);
    case "delete-branch":
      return buildDeleteMergedBranchArgv(call.target.ownerAndRepo, call.target.headBranchName);
  }
}

function fakeCommand(
  ctx: GitDeliveryCommandContext,
  argv: readonly string[],
  signal: AbortSignal,
): Promise<CommandResult> {
  return runCommand(
    { command: "gh", args: argv, cwd: undefined, timeoutMs: ctx.timeoutMs, signal },
    ctx.runDeps,
  );
}

function fakeMergeProvider(deps: NodeGitMergeAdapterDeps): GitMergeProvider {
  const ctx = gitDeliveryCommandContext(deps, GIT_MERGE_COMMAND_RULES, deps.spawn);
  const readContext = gitRemoteReadContext(ctx);
  return async (call, signal) =>
    fakeCommand(
      call.kind === "merge" || call.kind === "delete-branch" ? ctx : readContext,
      mergeArgv(call),
      signal,
    );
}

function fakeObservationPort(deps: NodeGitCiReaderDeps): GitDeliveryObservationPort {
  const ctx = gitDeliveryCommandContext(deps, GIT_MERGE_COMMAND_RULES, deps.spawn);
  const readContext = gitRemoteReadContext(ctx);
  return async (operation, signal) =>
    fakeCommand(
      operation.kind === "failure" ? ctx : readContext,
      observationArgv(operation),
      signal,
    );
}

export function createNodeGitMergeAdapter(deps: NodeGitMergeAdapterDeps): GitMergeAdapter {
  return createGitHubMergeAdapter({
    provider: deps.provider ?? fakeMergeProvider(deps),
    signal: deps.signal,
  });
}

export function readNodeGitBranchProtection(
  deps: NodeGitMergeAdapterDeps,
  request: GitBranchProtectionRequest,
): Promise<GitBranchProtectionReadResult> {
  return readGitHubBranchProtection(
    { provider: fakeMergeProvider(deps), signal: deps.signal },
    request,
  );
}

export function createNodeGitCiReader(deps: NodeGitCiReaderDeps): GitCiProviderReader {
  return createGitHubCiReader({ ...deps, observe: deps.observe ?? fakeObservationPort(deps) });
}

export function createNodeGitJourneyReader(deps: NodeGitCiReaderDeps): GitJourneyReader {
  return createGitHubJourneyReader({ ...deps, observe: deps.observe ?? fakeObservationPort(deps) });
}
