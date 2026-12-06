// Node implementation of the narrow remote publish adapter (Issue #476, Epic #470) — AC3/AC5.
//
// This is the ONLY place a governed `git push` actually executes. It builds the single governed push
// argv from the pure builder (git-publish-gateway.ts) and runs it through the SAME keiko-tools no-shell
// spawn boundary (`runCommand`, exec.ts) with a DEDICATED publish allowlist (`GIT_PUBLISH_COMMAND_RULES`)
// that permits only `push` and denies every force/history-rewrite flag. There is no method that accepts
// an arbitrary command string and no parallel child_process path: the deny-by-default allowlist, env
// isolation, redaction, and cancellation of the shared boundary apply to the publish exactly as to every
// other tool.
//
// A non-zero push exit is classified into a typed GitPublishRejectionReason by matching git's own
// English status phrases in the (already secret-redacted) output. Raw stdout/stderr never leave this
// module — only the typed reason and the content-free contract error code cross the boundary.
//
// Lives on the `./internal/git-mutation` subpath (re-exported by git-mutation-node.ts) because it carries
// the Node execution effect; the pure port, builder, and rules it implements are on the package barrel.

import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import {
  withGitPublishView,
  type GitPublishView,
} from "@oscharko-dev/keiko-workspace/internal/git-publish";
import { gitEnv } from "@oscharko-dev/keiko-git";
import { CommandCancelledError } from "./errors.js";
import { canonicalGitHubPushUrl } from "./git-push-destination.js";
import {
  prepareGitHubPushAuthentication,
  type GitHubPushAuthentication,
} from "./git-push-authentication.js";
import type { GitDeliveryExecutionResult } from "@oscharko-dev/keiko-contracts";
import {
  gitDeliveryCommandContext,
  gitDeliveryExecutionResult,
  gitDeliveryExitFailure,
  gitDeliveryInvocationFailure,
  type GitDeliveryCommandContext,
} from "./git-delivery-command-context.js";
import {
  buildPushArgv,
  buildSetUpstreamToArgv,
  buildTrackingRefPreparation,
  buildUpstreamRead,
  type GitUpstreamRead,
  classifyGitPublishRejection,
  fetchMapsTrackingRef,
  GIT_PUBLISH_COMMAND_RULES,
  gitPublishRejectionToErrorCode,
  type GitPublishExecRequest,
  type GitPublishExecResult,
  type GitRemotePublishAdapter,
} from "./git-publish-gateway.js";
import {
  nodeSpawnFn,
  nodeHomeProvider,
  runCommand,
  type ExecutableResolver,
  type HomeProvider,
  type CommandTerminationEvidence,
  type SpawnFn,
} from "./exec.js";
import { type CommandResult, type SandboxPolicy } from "./types.js";

export interface NodeGitPublishAdapterDeps {
  /** Exact canonical destination approved by the owning run; never supplied by a tool or form. */
  readonly verifiedRemoteUrl?: string;
  readonly prepareConnectedPush?: GitConnectedPushPreparation | undefined;
  readonly beforeRemoteDispatch?: () => boolean;
  readonly beforeUpstreamTracking?: (() => boolean) | undefined;
  /** Owning server logs the failure through its existing structured diagnostic port. */
  readonly onPreparationFailure?: (error: unknown) => void;
  // Best-effort content-free signal for the interactive pinned-push path's post-push
  // `--set-upstream-to` follow-up (`applyUpstreamTrackingIfRequested` below, #3394 review): the push
  // itself already succeeded by the time this can fire, so it is visibility for the owning server's
  // activity log, never a reason to change the push's own reported outcome.
  readonly onUpstreamTrackingFailure?: (() => void) | undefined;
  // The repository root the push runs in. Reused as the spawn-boundary workspace root.
  readonly workspace: WorkspaceInfo;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly now?: (() => number) | undefined;
  readonly spawn?: SpawnFn | undefined;
  // Defaults to the governed REMOTE lane. A push legitimately egresses to the remote and must be
  // able to AUTHENTICATE to it: under the fully isolated default the child gets an empty HOME and no
  // agent, so there is no `~/.ssh`, no SSH agent socket, no credential helper and no
  // `~/.git-credentials` — every push to a real remote fails. The remote lane forwards exactly the
  // account/agent state normal git credentials need and pins every interactive prompt closed.
  readonly policy?: SandboxPolicy | undefined;
  readonly resolveExecutable?: ExecutableResolver | undefined;
  readonly home?: HomeProvider | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  // The termination-evidence port for every runCommand this lane performs (RunCommandDeps
  // deps-level seam, exec.ts): production composition boundaries wire it once so no call on the
  // lane is silently unobservable (PR #3354 review, comment 3887021650).
  readonly onTerminated?: ((evidence: CommandTerminationEvidence) => void) | undefined;
}

interface GitConnectedPushTarget {
  readonly kind: "connected";
  readonly remoteUrl: string;
  readonly credential: GitHubPushAuthentication;
  readonly current: () => boolean;
  readonly trackingRemoteIsCurrent: () => Promise<boolean>;
}

export type GitConnectedPushPreparation = (
  remoteAlias: string,
  signal: AbortSignal,
) => Promise<
  | GitConnectedPushTarget
  | { readonly kind: "unconnected" }
  | { readonly kind: "refused"; readonly rejection?: "github-connection-required" }
>;

function executionResult(
  outcome: GitDeliveryExecutionResult["outcome"],
  durationMs: number,
  extra?: Partial<GitPublishExecResult>,
): GitPublishExecResult {
  return { ...gitDeliveryExecutionResult(outcome, durationMs), ...extra };
}

type RunContext = GitDeliveryCommandContext;

const GOVERNED_GIT_PUBLISH_CONFIG_ARGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
  "-c",
  "core.pager=cat",
  "-c",
  "pager.push=false",
  "-c",
  "alias.push=",
  "-c",
  "credential.helper=",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "submodule.recurse=false",
];

function buildRunContext(deps: NodeGitPublishAdapterDeps): RunContext {
  return gitDeliveryCommandContext(deps, GIT_PUBLISH_COMMAND_RULES, nodeSpawnFn);
}

function guardRemoteDispatch(ctx: RunContext, current: (() => boolean) | undefined): RunContext {
  if (current === undefined) return ctx;
  const { spawn } = ctx.runDeps;
  return {
    ...ctx,
    runDeps: {
      ...ctx.runDeps,
      spawn: (command, args, options): ReturnType<SpawnFn> => {
        if (!current()) throw new CommandCancelledError("Git publish authority changed");
        return spawn(command, args, options);
      },
    },
  };
}

// A non-zero push exit means the remote (or a local precondition) rejected the push. The reason is
// classified from the combined, already-redacted output; only the typed reason + content-free error
// code are returned. A `timedOut` run is a transient network timeout, not a remote rejection.
function rejectionFromExit(result: CommandResult): GitPublishExecResult {
  return gitDeliveryExitFailure(
    result,
    "remote-unavailable",
    classifyGitPublishRejection,
    gitPublishRejectionToErrorCode,
  );
}

function failureFromThrow(error: unknown, durationMs: number): GitPublishExecResult {
  return gitDeliveryInvocationFailure(error, durationMs, "remote-unavailable");
}

async function runPushExec(
  ctx: RunContext,
  argv: readonly string[],
): Promise<GitPublishExecResult> {
  return (await runPush(ctx, argv)).exec;
}

// This file's ONE governed git invocation: the push, the tracking follow-up and the read of the
// branch's current upstream all spawn through it, with the same sandbox, rules and evidence.
async function runPush(
  ctx: RunContext,
  argv: readonly string[],
): Promise<{ readonly exec: GitPublishExecResult; readonly stdout: string }> {
  let result: CommandResult;
  try {
    result = await runCommand(
      {
        command: "git",
        args: [...GOVERNED_GIT_PUBLISH_CONFIG_ARGS, ...argv],
        cwd: undefined,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      },
      ctx.runDeps,
    );
  } catch (error) {
    return { exec: failureFromThrow(error, 0), stdout: "" };
  }
  if (result.exitCode === 0) {
    return { exec: executionResult("succeeded", result.durationMs), stdout: result.stdout };
  }
  return { exec: rejectionFromExit(result), stdout: "" };
}

export function createNodeGitPublishAdapter(
  deps: NodeGitPublishAdapterDeps,
): GitRemotePublishAdapter {
  const ctx = buildRunContext(deps);
  const remoteUrl = canonicalGitHubPushUrl(deps.verifiedRemoteUrl);
  const beforeRemoteDispatch = deps.beforeRemoteDispatch;
  const onPreparationFailure = deps.onPreparationFailure;
  const prepareConnectedPush = deps.prepareConnectedPush;
  return {
    publish: (req: GitPublishExecRequest): Promise<GitPublishExecResult> => {
      let argv: readonly string[];
      try {
        // forcePush is hard-false and LAST so it can never be overridden by the request: a force
        // operand never reaches this executor (AC4 defence-in-depth above the gateway gate).
        argv = buildPushArgv({ ...req, kind: "push", forcePush: false });
      } catch {
        return Promise.resolve(executionResult("failed", 0, { errorCode: "internal-error" }));
      }
      // Decision Point A (#3394 review): a canonical GitHub URL is wired only for the issue-bound
      // workbench delivery path (verifiedRemoteUrl resolved from the task-accepted repository
      // identity). The interactive route never supplies one, so routing every pinned push through
      // `runVerifiedPush` (GitHub-only, dispatches to a literal URL rather than the user's own
      // `remoteAlias`) would silently narrow every non-GitHub interactive push to a hard failure.
      // When no canonical URL is wired, dispatch the SAME pinned-SHA argv through the ordinary,
      // remote-host-agnostic transport instead — `buildPushArgv` already pins the exact commit
      // regardless of which branch this fires through.
      if (prepareConnectedPush !== undefined) {
        return runConnectedOrPinnedPush(ctx, argv, { ...req }, deps, prepareConnectedPush);
      }
      if (remoteUrl === undefined) return runPinnedPush(ctx, argv, req, deps);
      if (deps.spawn === undefined)
        return Promise.resolve(executionResult("failed", 0, { errorCode: "precondition-failed" }));
      return runVerifiedPush(
        ctx,
        { ...req },
        remoteUrl,
        beforeRemoteDispatch,
        onPreparationFailure,
      );
    },
  };
}

async function runConnectedOrPinnedPush(
  ctx: RunContext,
  argv: readonly string[],
  request: GitPublishExecRequest,
  deps: NodeGitPublishAdapterDeps,
  prepare: GitConnectedPushPreparation,
): Promise<GitPublishExecResult> {
  const { onPreparationFailure: reportPreparationFailure } = deps;
  try {
    const prepared = await prepare(request.remoteAlias, ctx.signal);
    if (ctx.signal.aborted) return executionResult("aborted", 0);
    if (prepared.kind === "refused") {
      const rejectionReason = prepared.rejection ?? "auth-failed";
      return executionResult("failed", 0, {
        errorCode: gitPublishRejectionToErrorCode(rejectionReason),
        rejectionReason,
      });
    }
    if (prepared.kind !== "connected") return await runPinnedPush(ctx, argv, request, deps);
    return await publishConnectedTarget(ctx, request, deps, prepared);
  } catch (error) {
    reportPreparationFailure?.(error);
    return failureFromThrow(error, 0);
  }
}

async function publishConnectedTarget(
  ctx: RunContext,
  request: GitPublishExecRequest,
  deps: NodeGitPublishAdapterDeps,
  prepared: GitConnectedPushTarget,
): Promise<GitPublishExecResult> {
  const current = (): boolean => prepared.current() && deps.beforeRemoteDispatch?.() !== false;
  const result = await runVerifiedPush(
    ctx,
    request,
    prepared.remoteUrl,
    current,
    deps.onPreparationFailure,
    prepared.credential,
  );
  if (
    result.outcome === "succeeded" &&
    request.setUpstreamTracking &&
    deps.verifiedRemoteUrl === undefined
  ) {
    const trackingCurrent = deps.beforeUpstreamTracking ?? current;
    const reportFailure = deps.onUpstreamTrackingFailure ?? ((): void => undefined);
    if (await trackingRemoteStillMatches(prepared, trackingCurrent, reportFailure)) {
      const tracking = connectedTrackingContext(ctx, trackingCurrent);
      await applyUpstreamTrackingIfRequested(tracking, request, reportFailure, true);
    }
  }
  return result;
}

async function trackingRemoteStillMatches(
  prepared: GitConnectedPushTarget,
  current: () => boolean,
  reportFailure: () => void,
): Promise<boolean> {
  try {
    if (current() && (await prepared.trackingRemoteIsCurrent())) return true;
  } catch {
    reportFailure();
    return false;
  }
  reportFailure();
  return false;
}

function connectedTrackingContext(ctx: RunContext, current: () => boolean): RunContext {
  const { policy } = ctx.runDeps;
  const { GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM } = gitEnv({});
  return guardRemoteDispatch(
    {
      ...ctx,
      runDeps: {
        ...ctx.runDeps,
        policy: {
          ...policy,
          credentialEnvAllowlist: [],
          pinnedEnv: {
            ...policy.pinnedEnv,
            GIT_CONFIG_GLOBAL: GIT_CONFIG_GLOBAL ?? "",
            GIT_CONFIG_NOSYSTEM: GIT_CONFIG_NOSYSTEM ?? "1",
            GIT_NO_LAZY_FETCH: "1",
          },
        },
      },
    },
    current,
  );
}

// The interactive (non-GitHub-canonical) pinned-push path: run the pinned argv through the ordinary
// transport, then — only after a SUCCESSFUL push and only when tracking was requested — best-effort
// establish upstream tracking as a separate, local-only, no-network step. A raw commit SHA is not "a
// branch" from `push --set-upstream`'s point of view (verified empirically: `-u` silently no-ops on
// a raw-SHA source), so tracking cannot be folded into the push argv itself; the remote-tracking ref
// (`refs/remotes/<alias>/<target>`) already exists locally immediately after a successful push, so
// this needs no extra fetch.
async function runPinnedPush(
  ctx: RunContext,
  argv: readonly string[],
  req: GitPublishExecRequest,
  deps: NodeGitPublishAdapterDeps,
): Promise<GitPublishExecResult> {
  const result = await runPushExec(guardRemoteDispatch(ctx, deps.beforeRemoteDispatch), argv);
  if (result.outcome === "succeeded" && req.setUpstreamTracking) {
    await applyUpstreamTrackingIfRequested(
      guardRemoteDispatch(ctx, deps.beforeUpstreamTracking),
      req,
      deps.onUpstreamTrackingFailure,
    );
  }
  return result;
}

// Best-effort only: a failure here never changes the push's own outcome (the governed,
// security-relevant action already succeeded — only a local convenience config write did not).
// `onTerminated` does NOT cover this: it fires only when the harness itself force-terminates a run
// (timeout/abort/output-cap — exec.ts's `terminate()`), never on an ordinary non-zero exit, which is
// the realistic failure shape here (e.g. the remote-tracking ref is not yet present, or `.git/config`
// is transiently locked). Both a thrown error and a plain non-zero exit are therefore reported
// through the dedicated, content-free `onUpstreamTrackingFailure` seam instead (AGENTS.md §7/§8: no
// silent failures — the owning server logs this through its existing activity-log port, same as
// `onPreparationFailure` above).
async function applyUpstreamTrackingIfRequested(
  ctx: RunContext,
  req: GitPublishExecRequest,
  onUpstreamTrackingFailure: (() => void) | undefined,
  privatePush = false,
): Promise<void> {
  const reportFailure = onUpstreamTrackingFailure ?? ((): void => undefined);
  let argv: readonly string[];
  let read: GitUpstreamRead;
  try {
    argv = buildSetUpstreamToArgv(
      req.remoteAlias,
      req.remoteBranchName,
      req.sourceBranchName,
      privatePush,
    );
    read = buildUpstreamRead(req.sourceBranchName);
  } catch {
    reportFailure();
    return;
  }
  // Tracking is established where the branch has none, read immediately before the write: an
  // upstream the operator configured, perhaps another branch or remote, is never redirected. A read
  // that fails says nothing about it, so nothing is written then either.
  const current = await runTrackingCommand(ctx, read);
  if (current.exec.outcome !== "succeeded") {
    reportFailure();
    return;
  }
  if (current.stdout.trim().length > 0) return;
  if (privatePush && !(await prepareLocalTrackingRef(ctx, req))) {
    reportFailure();
    return;
  }
  // Reuses `runPush`, this file's ONE governed git invocation (the run-command evidence-wiring pin
  // counts it as the file's single soft-verdict call site): the same sandboxed executor, command
  // rules and termination evidence, and no second call site to justify. Every non-succeeded
  // outcome -- a thrown spawn, a non-zero exit, a harness termination -- is the same best-effort
  // tracking failure and is never propagated to the push's own result.
  const result = await runPushExec(ctx, argv);
  if (result.outcome !== "succeeded") reportFailure();
}

function runTrackingCommand(ctx: RunContext, command: GitUpstreamRead): ReturnType<typeof runPush> {
  return runPush(
    { ...ctx, runDeps: { ...ctx.runDeps, commandRules: command.commandRules } },
    command.argv,
  );
}

async function prepareLocalTrackingRef(
  ctx: RunContext,
  request: GitPublishExecRequest,
): Promise<boolean> {
  const preparation = buildTrackingRefPreparation(request);
  if (preparation === undefined) return false;
  const mapping = await runTrackingCommand(ctx, preparation.mapping);
  if (
    mapping.exec.outcome !== "succeeded" ||
    !fetchMapsTrackingRef(mapping.stdout, `refs/heads/${request.remoteBranchName}`, preparation.ref)
  )
    return false;
  // An existing ref belongs to the checkout's own fetch activity. An empty old value makes
  // creation atomic, and branch --set-upstream-to independently requires a live tracking ref.
  await runTrackingCommand(ctx, preparation.create);
  return true;
}

async function runVerifiedPush(
  ctx: RunContext,
  request: GitPublishExecRequest,
  remoteUrl: string | undefined,
  beforeRemoteDispatch: (() => boolean) | undefined,
  onPreparationFailure: ((error: unknown) => void) | undefined,
  credential?: GitHubPushAuthentication,
): Promise<GitPublishExecResult> {
  const commit = request.verifiedCommitSha;
  if (remoteUrl === undefined)
    return executionResult("failed", 0, { errorCode: "precondition-failed" });
  try {
    return await withPrivatePublishMetadata(ctx.runDeps.workspace, commit, async (view) => {
      if (ctx.signal.aborted || !view.isCurrent() || beforeRemoteDispatch?.() === false)
        return executionResult("aborted", 0);
      const authentication = credential ?? prepareGitHubPushAuthentication(remoteUrl, ctx.runDeps);
      if (!view.isCurrent() || beforeRemoteDispatch?.() === false)
        return executionResult("aborted", 0);
      const dispatch = guardRemoteDispatch(
        verifiedRunContext(ctx, view, authentication),
        () => view.isCurrent() && beforeRemoteDispatch?.() !== false,
      );
      return runPushExec(dispatch, [
        ...authentication.configArgs,
        "-c",
        "http.followRedirects=false",
        "push",
        remoteUrl,
        `${commit}:refs/heads/${request.remoteBranchName}`,
      ]);
    });
  } catch (error) {
    onPreparationFailure?.(error);
    return failureFromThrow(error, 0);
  }
}

async function withPrivatePublishMetadata<T>(
  workspace: WorkspaceInfo,
  commit: string,
  publish: (view: GitPublishView) => Promise<T>,
): Promise<T> {
  const privateRoot = nodeHomeProvider.make();
  try {
    return await withGitPublishView(workspace, commit, publish, privateRoot);
  } finally {
    nodeHomeProvider.cleanup(privateRoot);
  }
}

function verifiedRunContext(
  ctx: RunContext,
  view: GitPublishView,
  authentication: GitHubPushAuthentication,
): RunContext {
  const policy = ctx.runDeps.policy;
  const pinnedEnv = {
    ...policy.pinnedEnv,
    ...Object.fromEntries(
      Object.entries(gitEnv({})).filter(([key]) => key.startsWith("GIT_CONFIG_")),
    ),
    ...authentication.pinnedEnv,
    GIT_DIR: view.gitDirectory,
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: "",
    GIT_COMMON_DIR: view.gitDirectory,
    GIT_OBJECT_DIRECTORY: view.objectDirectory,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  };
  return {
    ...ctx,
    runDeps: {
      ...ctx.runDeps,
      spawn: authentication.wrapSpawn?.(ctx.runDeps.spawn) ?? ctx.runDeps.spawn,
      policy: {
        ...policy,
        ...(authentication.wrapSpawn === undefined ? {} : { credentialEnvAllowlist: [] }),
        pinnedEnv,
      },
    },
  };
}
