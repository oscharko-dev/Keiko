import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  readVerifiedRepositoryIdentity,
  type VerifiedRepositoryIdentity,
} from "../gitDelivery/verifiedRepositoryIdentity.js";
import {
  GitLazyFetchGuardUnsupportedError,
  ExecutableNotFoundError,
  GitProbeFailedError,
  GitWorktreeReadError,
  type NodeGitWorktreeReaderDeps,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { gitDeliveryTerminationHandler } from "../gitDelivery/execution.js";
import { unrecognisedOriginRecorder } from "../coding-context/githubIssueReaderAuthorization.js";
import type { GitHubRepositoryOriginResolver } from "../github/repositoryOrigin.js";
import { processServerLogSink } from "../process-log-sink.js";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import type { VerifiedCommitRuntimeDependencies } from "./productionVerifiedCommitRuntime.js";
import type { CodingRuntimeLaunchResolver } from "./codingRuntimeOrchestratorTypes.js";
import type { CodingRuntimeTrustedContext } from "./runtimeAuthorityService.js";
import { CodingRuntimeLaunchRejectedError } from "./launchFailure.js";
import { ADMISSION_TIMEOUT_MS } from "./codingRuntimeRepositoryItems.js";

type LaunchInput = Parameters<CodingRuntimeLaunchResolver["resolve"]>[0];
const PREPARATION_TTL_MS = 5_000;
// Reading the identity spawns `git` twice. On a loaded machine (an account's first browser start,
// endpoint protection scanning every new process) that alone outlasted the five-second window, and
// the start was refused before any run existed (#4520). The read gets repository admission's bound;
// the one-use window opens only once the read has finished. The context digest covers no repository
// state, so an origin changed during a long read is not caught here; the commit boundary re-reads
// the identity and refuses a different one (`gitDelivery/verifiedCommitFacts.ts`).
const GIT_RUNTIME_IDENTITY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.runtime-identity",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.productionRuntimeGitPreparation.logPreparation",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["prepared", "consumed", "denied", "failed"],
    },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
    // Which Git call gave no answer and how, when that is why the preparation failed.
    gitProbe: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["config", "version", "read"],
    },
    gitFailure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-started", "exit-nonzero", "unreadable", "version-unsupported"],
    },
    systemErrorCode: { type: "string", dataClass: "error-kind", required: false, maxLength: 41 },
    exitCode: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  failureClasses: ["runtime-git-identity"],
  proofIds: ["git.runtime-identity.emitted-line"],
  releaseImpact: "patch",
});
interface PreparedContext {
  /** Absent for a folder workspace, which has no repository to identify. */
  readonly repositoryIdentity?: VerifiedRepositoryIdentity | undefined;
  readonly requestDigest: string;
  readonly contextDigest: string;
  readonly expiresAtMs: number;
}
type PreparationDeps = Pick<VerifiedCommitRuntimeDependencies, "resolveWorkspace" | "execution">;
interface PreparationInput {
  readonly deps: PreparationDeps;
  readonly context: (request: LaunchInput) => CodingRuntimeTrustedContext;
  readonly now: () => number;
  /** The bound of one identity read; tests inject an already-aborted signal. */
  readonly identityReadSignal?: () => AbortSignal;
  /** The process boundary of the identity read; tests inject a Git that does not start. */
  readonly spawn?: NodeGitWorktreeReaderDeps["spawn"];
}
export interface RuntimeGitPreparation {
  readonly prepare: (request: LaunchInput) => Promise<void>;
  readonly consume: (request: LaunchInput) => CodingRuntimeTrustedContext;
}

function contextDigest(context: CodingRuntimeTrustedContext): string {
  // The live clock can advance between bounded I/O and mint; every other authority fact must match.
  return sha256Hex(canonicalise({ ...context, expiresAt: "" }));
}

// Cancellation is a live server-owned handle, not part of the human's request material. Keep every
// authoritative field in the digest; the orchestrator still observes this same signal before mint.
function requestDigest(request: LaunchInput): string {
  return sha256Hex(canonicalise({ ...request, abandoned: undefined }));
}

class GitPreparation implements RuntimeGitPreparation {
  private readonly prepared = new WeakMap<LaunchInput, PreparedContext>();
  public constructor(private readonly input: PreparationInput) {}

  public readonly prepare = async (request: LaunchInput): Promise<void> => {
    this.prepared.delete(request);
    const before = this.input.context(request);
    try {
      const repositoryIdentity =
        before.workspaceKind === "folder"
          ? undefined
          : await readIdentity(this.input, before, request.runId);
      if (contextDigest(this.input.context(request)) !== contextDigest(before))
        throw new CodingRuntimeLaunchRejectedError(
          "repository-unavailable",
          false,
          "preparation-drift",
        );
      this.prepared.set(request, {
        repositoryIdentity,
        requestDigest: requestDigest(request),
        contextDigest: contextDigest(before),
        expiresAtMs: this.input.now() + PREPARATION_TTL_MS,
      });
      logPreparation(this.input.deps, request.runId, "prepared");
    } catch (error) {
      logPreparation(this.input.deps, request.runId, "failed", error);
      throw gitLaunchRefusal(error) ?? error;
    }
  };

  public consume(request: LaunchInput): CodingRuntimeTrustedContext {
    const record = this.prepared.get(request);
    this.prepared.delete(request);
    const current = this.input.context(request);
    if (
      record === undefined ||
      this.input.now() >= record.expiresAtMs ||
      record.requestDigest !== requestDigest(request) ||
      record.contextDigest !== contextDigest(current)
    ) {
      logPreparation(this.input.deps, request.runId, "denied");
      throw new CodingRuntimeLaunchRejectedError(
        "repository-unavailable",
        false,
        "preparation-unavailable",
      );
    }
    logPreparation(this.input.deps, request.runId, "consumed");
    return record.repositoryIdentity === undefined
      ? current
      : { ...current, repositoryIdentity: record.repositoryIdentity };
  }
}

export function createRuntimeGitPreparation(input: PreparationInput): RuntimeGitPreparation {
  return new GitPreparation(input);
}

// The kind a run is admitted with holds for its whole life, so the log says why it is no GitHub run.
function observedOriginResolver(
  { execution }: PreparationDeps,
  runId: string,
): GitHubRepositoryOriginResolver | undefined {
  const resolve = execution?.resolveOrigin;
  if (resolve === undefined) return undefined;
  const observation = { activityLog: execution?.activityLog, correlationId: runId };
  return (remoteUrl) => resolve(remoteUrl, unrecognisedOriginRecorder(remoteUrl, observation));
}

async function readIdentity(
  input: PreparationInput,
  context: CodingRuntimeTrustedContext,
  runId: string,
): Promise<VerifiedRepositoryIdentity> {
  const { deps } = input;
  const workspace = deps.resolveWorkspace(context.workspaceRoot);
  if (workspace?.root !== context.workspaceRoot) {
    throw new CodingRuntimeLaunchRejectedError("repository-unavailable", false, "workspace-root");
  }
  const identity = await readVerifiedRepositoryIdentity(
    {
      workspace,
      signal: input.identityReadSignal?.() ?? AbortSignal.timeout(ADMISSION_TIMEOUT_MS),
      onTerminated: gitDeliveryTerminationHandler(deps.execution ?? {}, runId),
      ...(input.spawn === undefined ? {} : { spawn: input.spawn }),
    },
    sha256Hex(context.workspaceRoot),
    { resolveOrigin: observedOriginResolver(deps, runId) },
  );
  if (context.issueBinding !== undefined && context.issueBinding.remoteDigest !== identity.digest)
    throw new CodingRuntimeLaunchRejectedError("repository-unavailable", false, "issue-drift");
  return identity;
}

interface GitCallFailure {
  readonly gitProbe: "config" | "version" | "read";
  readonly gitFailure: "not-started" | "exit-nonzero" | "unreadable" | "version-unsupported";
  readonly systemErrorCode?: string;
  readonly exitCode?: number;
}

// A read that never reached Git: the operating system names why. A refused or cancelled command
// carries no such code and keeps the generic refusal.
function unstartedRead(error: unknown): GitCallFailure | undefined {
  if (!(error instanceof GitWorktreeReadError) || error.reason !== "spawn-failed") return undefined;
  const cause = error.cause;
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
  if (typeof code !== "string" || !/^E[A-Z0-9_]{1,40}$/u.test(code)) return undefined;
  return { gitProbe: "read", gitFailure: "not-started", systemErrorCode: code };
}

function gitCallFailure(error: unknown): GitCallFailure | undefined {
  if (error instanceof GitProbeFailedError) {
    const { probe, kind, systemErrorCode, exitCode } = error.failure;
    return {
      gitProbe: probe,
      gitFailure: kind,
      ...(systemErrorCode === undefined ? {} : { systemErrorCode }),
      ...(exitCode === undefined ? {} : { exitCode }),
    };
  }
  if (error instanceof GitLazyFetchGuardUnsupportedError)
    return { gitProbe: "version", gitFailure: "version-unsupported" };
  if (error instanceof ExecutableNotFoundError)
    return { gitProbe: "read", gitFailure: "not-started", systemErrorCode: "ENOENT" };
  return unstartedRead(error);
}

// A Git that does not answer is named instead of reaching the person as the generic authority
// refusal. A Git too old for a partial clone did answer and keeps that refusal; the log names it.
function gitLaunchRefusal(error: unknown): CodingRuntimeLaunchRejectedError | undefined {
  const failure = gitCallFailure(error);
  if (failure === undefined || failure.gitFailure === "version-unsupported") return undefined;
  return new CodingRuntimeLaunchRejectedError(
    "git-unavailable",
    false,
    `${failure.gitProbe}-${failure.gitFailure}`,
  );
}

function logPreparation(
  deps: PreparationDeps,
  runId: string,
  state: "prepared" | "consumed" | "denied" | "failed",
  error?: unknown,
): void {
  const failed = state === "denied" || state === "failed";
  (deps.execution?.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      GIT_RUNTIME_IDENTITY_OPERATION,
      {
        correlationId: runId,
        ...(failed
          ? { level: "warn", errorKind: state === "denied" ? "unavailable" : "internal" }
          : {}),
      },
      {
        runId,
        state,
        ...(error === undefined
          ? {}
          : {
              frames: keikoStackFrames(error),
              causeChain: causeChain(error),
              ...gitCallFailure(error),
            }),
      },
    ),
  );
}
