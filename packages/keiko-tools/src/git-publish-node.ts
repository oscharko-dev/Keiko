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
import {
  classifyWorkspaceRemoteHost,
  gitEnv,
  hostCredentialConfigArgs,
  isHostedGitHubHostname,
  isSafeGitPositional,
} from "@oscharko-dev/keiko-git";
import { CommandCancelledError } from "./errors.js";
import { readGitPushRemoteUrls } from "./git-worktree-snapshot-node.js";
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
  buildReadPublishHostCredentials,
  buildSetUpstreamToArgv,
  buildTrackingRefPreparation,
  buildUpstreamRead,
  type GitTrackingRefPreparation,
  type GitUpstreamRead,
  classifyGitPublishRejection,
  fetchMapsTrackingRef,
  GIT_PUBLISH_COMMAND_RULES,
  gitPublishRejectionToErrorCode,
  previousTrackingObjectId,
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
  readonly credential: {
    readonly configArgs: readonly string[];
    readonly pinnedEnv: Readonly<Record<string, string>>;
    readonly wrapSpawn: (spawn: SpawnFn) => SpawnFn;
  };
  readonly current: () => boolean;
  readonly trackingRemoteIsCurrent: () => Promise<boolean>;
}

export type GitConnectedPushPreparation = (
  remoteAlias: string,
  signal: AbortSignal,
) => Promise<
  | GitConnectedPushTarget
  | { readonly kind: "unconnected"; readonly remoteUrls: readonly string[] }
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
  const ctx = gitDeliveryCommandContext(deps, GIT_PUBLISH_COMMAND_RULES, nodeSpawnFn);
  const { policy } = ctx.runDeps;
  return {
    ...ctx,
    runDeps: {
      ...ctx.runDeps,
      policy: {
        ...policy,
        envAllowlist: policy.envAllowlist.filter((name) => !name.toUpperCase().startsWith("GH_")),
        credentialEnvAllowlist: [],
      },
    },
  };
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

function runPublishGit(ctx: RunContext, argv: readonly string[]): Promise<CommandResult> {
  return runCommand(
    {
      command: "git",
      args: [...GOVERNED_GIT_PUBLISH_CONFIG_ARGS, ...argv],
      cwd: undefined,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    },
    ctx.runDeps,
  );
}

// This file's ONE governed git invocation: the push, the tracking follow-up and the read of the
// branch's current upstream all spawn through it, with the same sandbox, rules and evidence.
async function runPush(
  ctx: RunContext,
  argv: readonly string[],
): Promise<{ readonly exec: GitPublishExecResult; readonly stdout: string }> {
  let result: CommandResult;
  try {
    result = await runPublishGit(ctx, argv);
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
  const prepareConnectedPush = deps.prepareConnectedPush;
  return {
    publish: (req: GitPublishExecRequest): Promise<GitPublishExecResult> => {
      let refspec: string;
      try {
        // forcePush is hard-false and LAST so it can never be overridden by the request: a force
        // operand never reaches this executor (AC4 defence-in-depth above the gateway gate).
        [, , refspec] = buildPushArgv({ ...req, kind: "push", forcePush: false });
      } catch {
        return Promise.resolve(executionResult("failed", 0, { errorCode: "internal-error" }));
      }
      if (prepareConnectedPush !== undefined) {
        return runConnectedOrPinnedPush(ctx, refspec, req, deps, prepareConnectedPush);
      }
      if (deps.verifiedRemoteUrl !== undefined) return Promise.resolve(connectionRequired());
      return publishWithoutConnector(ctx, refspec, req, deps);
    },
  };
}

async function runConnectedOrPinnedPush(
  ctx: RunContext,
  refspec: string,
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
    if (prepared.kind !== "connected") {
      if (deps.verifiedRemoteUrl !== undefined) return connectionRequired();
      return await runPinnedPush(ctx, refspec, request, deps, prepared.remoteUrls);
    }
    return await publishConnectedTarget(ctx, request, deps, prepared);
  } catch (error) {
    reportPreparationFailure?.(error);
    return failureFromThrow(error, 0);
  }
}

function connectionRequired(): GitPublishExecResult {
  const rejectionReason = "github-connection-required";
  return executionResult("failed", 0, {
    errorCode: gitPublishRejectionToErrorCode(rejectionReason),
    rejectionReason,
  });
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
    if (
      await trackingRemoteStillMatches(
        prepared.trackingRemoteIsCurrent,
        trackingCurrent,
        reportFailure,
      )
    ) {
      const tracking = connectedTrackingContext(ctx, trackingCurrent);
      await applyUpstreamTrackingIfRequested(tracking, request, reportFailure, "create-ref");
    }
  }
  return result;
}

async function trackingRemoteStillMatches(
  remoteIsCurrent: () => Promise<boolean>,
  current: () => boolean,
  reportFailure: () => void,
): Promise<boolean> {
  try {
    if (current() && (await remoteIsCurrent())) return true;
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

function readPinnedPushDestinations(ctx: RunContext, alias: string): Promise<readonly string[]> {
  return readGitPushRemoteUrls(
    {
      workspace: ctx.runDeps.workspace,
      processEnv: ctx.runDeps.processEnv,
      signal: ctx.signal,
      timeoutMs: ctx.timeoutMs,
      onTerminated: ctx.runDeps.onTerminated,
    },
    alias,
  );
}

async function publishWithoutConnector(
  ctx: RunContext,
  refspec: string,
  request: GitPublishExecRequest,
  deps: NodeGitPublishAdapterDeps,
): Promise<GitPublishExecResult> {
  try {
    const remotes = await readPinnedPushDestinations(ctx, request.remoteAlias);
    return await runPinnedPush(ctx, refspec, request, deps, remotes);
  } catch (error) {
    deps.onPreparationFailure?.(error);
    return failureFromThrow(error, 0);
  }
}

function genericDestinationAllowed(remote: string): boolean {
  if (!isSafeGitPositional(remote) || /[\r\n\0]/u.test(remote)) return false;
  const parsed = URL.parse(remote);
  if (parsed?.password) return false;
  return !parsed?.username || parsed.protocol === "ssh:";
}

async function readForeignPushHelpers(
  ctx: RunContext,
  remotes: readonly string[],
): Promise<readonly string[]> {
  if (!remotes.some((url) => /^https?:\/\//iu.test(url))) return [];
  const { argv, commandRules } = buildReadPublishHostCredentials();
  const inspection: RunContext = {
    ...ctx,
    runDeps: {
      ...ctx.runDeps,
      // The injected process effect belongs to the publisher. Inspect local configuration through
      // the normal validated Git lookup, before dispatch can change the repository alias.
      spawn: nodeSpawnFn,
      commandRules,
    },
  };
  const result = await runPublishGit(inspection, argv);
  if (result.timedOut || result.truncated || (result.exitCode !== 0 && result.exitCode !== 1))
    throw new Error("git-publish-credential-config-unavailable");
  const helpers = hostCredentialConfigArgs(result.stdout);
  if (helpers === undefined) throw new Error("git-publish-credential-config-unavailable");
  return helpers;
}

async function runForeignTransport(
  ctx: RunContext,
  refspec: string,
  sha: string,
  remotes: readonly string[],
  current: (() => boolean) | undefined,
): Promise<GitPublishExecResult> {
  const helpers = await readForeignPushHelpers(ctx, remotes);
  const destination = remotes.flatMap((url) => ["-c", `remote.keiko-publish.pushurl=${url}`]);
  return withPrivatePublishMetadata(ctx.runDeps.workspace, sha, async (view) => {
    const base = privateRunContext(ctx, view);
    const dispatch = guardRemoteDispatch(
      {
        ...base,
        runDeps: {
          ...base.runDeps,
          policy: {
            ...base.runDeps.policy,
            pinnedEnv: {
              ...base.runDeps.policy.pinnedEnv,
              GIT_ALLOW_PROTOCOL: "file:http:https:git:ssh",
            },
          },
        },
      },
      () => view.isCurrent() && current?.() !== false,
    );
    return runPushExec(dispatch, [
      ...helpers,
      ...destination,
      "-c",
      "http.followRedirects=false",
      "push",
      "keiko-publish",
      refspec,
    ]);
  });
}

// Pin the inspected destinations in private Git metadata so neither workspace nor account
// URL rewrites can change the push target after admission. The checkout receives tracking only
// after its effective destination is independently re-read.
async function runPinnedPush(
  ctx: RunContext,
  refspec: string,
  req: GitPublishExecRequest,
  deps: NodeGitPublishAdapterDeps,
  remotes: readonly string[],
): Promise<GitPublishExecResult> {
  if (ctx.signal.aborted || deps.beforeRemoteDispatch?.() === false)
    return executionResult("aborted", 0);
  const refusal = classifyPinnedDestinations(remotes);
  if (refusal !== undefined) return refusal;
  const tracking = pinnedPushTracking(ctx, deps);
  const previous = await readPinnedTrackingSnapshot(tracking.context, req);
  const result = await runForeignTransport(
    ctx,
    refspec,
    req.verifiedCommitSha,
    remotes,
    deps.beforeRemoteDispatch,
  );
  if (result.outcome === "succeeded") {
    await trackPinnedPush(ctx, req, tracking, remotes, previous);
  }
  return result;
}

function classifyPinnedDestinations(remotes: readonly string[]): GitPublishExecResult | undefined {
  const hosts = remotes.map(classifyWorkspaceRemoteHost);
  if (hosts.some((host) => host.kind === "host" && isHostedGitHubHostname(host.hostname)))
    return connectionRequired();
  if (
    remotes.length === 0 ||
    !remotes.every(genericDestinationAllowed) ||
    hosts.some((host) => host.kind === "unrecognized")
  )
    return executionResult("failed", 0, { errorCode: "precondition-failed" });
  return undefined;
}

function pinnedPushTracking(
  ctx: RunContext,
  deps: NodeGitPublishAdapterDeps,
): {
  readonly current: () => boolean;
  readonly reportFailure: () => void;
  readonly context: RunContext;
} {
  const current = deps.beforeUpstreamTracking ?? ((): boolean => true);
  const reportFailure = deps.onUpstreamTrackingFailure ?? ((): void => undefined);
  return { current, reportFailure, context: connectedTrackingContext(ctx, current) };
}

interface PinnedTrackingSnapshot {
  readonly preparation: GitTrackingRefPreparation;
  readonly fetchMapping: string;
  readonly objectId: string;
}

async function readPinnedTrackingSnapshot(
  ctx: RunContext,
  req: GitPublishExecRequest,
): Promise<PinnedTrackingSnapshot | undefined> {
  const preparation = buildTrackingRefPreparation(req);
  if (preparation === undefined) return undefined;
  const fetchMapping = await readTrackingFetchMapping(ctx, req, preparation);
  if (fetchMapping === undefined) return undefined;
  const observed = await runTrackingCommand(ctx, preparation.read);
  if (observed.exec.outcome !== "succeeded") return undefined;
  const objectId = previousTrackingObjectId(observed.stdout, preparation.ref);
  return objectId === undefined ? undefined : { preparation, fetchMapping, objectId };
}

async function trackPinnedPush(
  ctx: RunContext,
  req: GitPublishExecRequest,
  tracking: ReturnType<typeof pinnedPushTracking>,
  remotes: readonly string[],
  previous: PinnedTrackingSnapshot | undefined,
): Promise<void> {
  const { current, reportFailure, context } = tracking;
  if (previous === undefined) {
    if (req.setUpstreamTracking) reportFailure();
    return;
  }
  const remoteIsCurrent = async (): Promise<boolean> => {
    const observed = await readPinnedPushDestinations(ctx, req.remoteAlias);
    return (
      observed.length === remotes.length && observed.every((url, index) => url === remotes[index])
    );
  };
  if (!(await trackingRemoteStillMatches(remoteIsCurrent, current, reportFailure))) return;
  const mapping = await readTrackingFetchMapping(context, req, previous.preparation);
  if (mapping !== previous.fetchMapping) {
    reportFailure();
    return;
  }
  const updated = await runTrackingCommand(context, previous.preparation.update(previous.objectId));
  if (updated.exec.outcome !== "succeeded") {
    reportFailure();
    return;
  }
  if (req.setUpstreamTracking) {
    await applyUpstreamTrackingIfRequested(context, req, reportFailure, "ref-current");
  }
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
  tracking: "create-ref" | "ref-current",
): Promise<void> {
  const reportFailure = onUpstreamTrackingFailure ?? ((): void => undefined);
  let argv: readonly string[];
  let read: GitUpstreamRead;
  try {
    argv = buildSetUpstreamToArgv(
      req.remoteAlias,
      req.remoteBranchName,
      req.sourceBranchName,
      true,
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
  if (tracking === "create-ref" && !(await prepareLocalTrackingRef(ctx, req))) {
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
  if ((await readTrackingFetchMapping(ctx, request, preparation)) === undefined) return false;
  // An existing ref belongs to the checkout's own fetch activity. An empty old value makes
  // creation atomic, and branch --set-upstream-to independently requires a live tracking ref.
  await runTrackingCommand(ctx, preparation.update(""));
  return true;
}

async function readTrackingFetchMapping(
  ctx: RunContext,
  request: GitPublishExecRequest,
  preparation: GitTrackingRefPreparation,
): Promise<string | undefined> {
  const mapping = await runTrackingCommand(ctx, preparation.mapping);
  if (
    mapping.exec.outcome === "succeeded" &&
    fetchMapsTrackingRef(mapping.stdout, `refs/heads/${request.remoteBranchName}`, preparation.ref)
  )
    return mapping.stdout;
  return undefined;
}

async function runVerifiedPush(
  ctx: RunContext,
  request: GitPublishExecRequest,
  remoteUrl: string,
  beforeRemoteDispatch: (() => boolean) | undefined,
  onPreparationFailure: ((error: unknown) => void) | undefined,
  credential: GitConnectedPushTarget["credential"],
): Promise<GitPublishExecResult> {
  const commit = request.verifiedCommitSha;
  try {
    return await withPrivatePublishMetadata(ctx.runDeps.workspace, commit, async (view) => {
      if (ctx.signal.aborted || !view.isCurrent() || beforeRemoteDispatch?.() === false)
        return executionResult("aborted", 0);
      const dispatch = guardRemoteDispatch(
        privateRunContext(ctx, view, credential.wrapSpawn),
        () => view.isCurrent() && beforeRemoteDispatch?.() !== false,
      );
      return runPushExec(dispatch, [
        ...credential.configArgs,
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

function privateRunContext(
  ctx: RunContext,
  view: GitPublishView,
  wrapSpawn?: (spawn: SpawnFn) => SpawnFn,
): RunContext {
  const policy = ctx.runDeps.policy;
  const pinnedEnv = {
    ...policy.pinnedEnv,
    ...Object.fromEntries(
      Object.entries(gitEnv({})).filter(([key]) => key.startsWith("GIT_CONFIG_")),
    ),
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
      spawn: wrapSpawn?.(ctx.runDeps.spawn) ?? ctx.runDeps.spawn,
      policy: {
        ...policy,
        pinnedEnv,
      },
    },
  };
}
