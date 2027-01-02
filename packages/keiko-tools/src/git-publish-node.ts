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

import { randomUUID } from "node:crypto";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import {
  withGitPublishView,
  type GitPublishView,
} from "@oscharko-dev/keiko-workspace/internal/git-publish";
import {
  classifyWorkspaceRemoteHost,
  gitEnv,
  machineGitTransport,
  type MachineGitTransport,
  hostCredentialConfigArgs,
  isAdmittedPushDestination,
  isHostedGitHubHostname,
} from "@oscharko-dev/keiko-git";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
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
  buildReadRewrittenAddress,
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
  type GitPublishRejectionReason,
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
import {
  createSignInWatch,
  type SignInWatch,
  SIGN_IN_TRACE_ENV,
  withoutSignInTrace,
} from "./git-push-sign-in-watch.js";
import { type CommandResult, type SandboxPolicy } from "./types.js";

export interface NodeGitPublishAdapterDeps {
  /** Exact canonical destination approved by the owning run; never supplied by a tool or form. */
  readonly verifiedRemoteUrl?: string;
  readonly prepareConnectedPush?: GitConnectedPushPreparation | undefined;
  readonly beforeRemoteDispatch?: () => boolean;
  readonly beforeUpstreamTracking?: (() => boolean) | undefined;
  /** Owning server logs the failure through its existing structured diagnostic port. */
  readonly onPreparationFailure?: (error: unknown) => void;
  // Best-effort content-free signal for what follows a pinned push in the checkout: its tracking ref
  // and, where asked, the branch's upstream (`trackPush` below, #3394 review). The push
  // itself already succeeded by the time this can fire, so it is visibility for the owning server's
  // activity log, never a reason to change the push's own reported outcome.
  readonly onUpstreamTrackingFailure?: (() => void) | undefined;
  // The repository root the push runs in. Reused as the spawn-boundary workspace root.
  readonly workspace: WorkspaceInfo;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly transport?: MachineGitTransport | undefined;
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
  | {
      readonly kind: "refused";
      readonly rejection?: Extract<
        GitPublishRejectionReason,
        "github-connection-required" | "destination-changed" | "transport-unavailable"
      >;
    }
>;

function executionResult(
  outcome: GitDeliveryExecutionResult["outcome"],
  durationMs: number,
  extra?: Partial<GitPublishExecResult>,
): GitPublishExecResult {
  return { ...gitDeliveryExecutionResult(outcome, durationMs), ...extra };
}

type RunContext = GitDeliveryCommandContext & {
  readonly transportSystemFile?: string | undefined;
};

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
    transportSystemFile: deps.transport?.systemFile,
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
// code are returned. A push Keiko stopped for taking too long may have arrived: `no-answer`.
function rejectionFromExit(result: CommandResult, started: boolean): GitPublishExecResult {
  return gitDeliveryExitFailure(
    result,
    started ? "no-answer" : "remote-unavailable",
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

// A push that ran out of time while Git waited for the sign-in is not a network fault.
function namingSignIn(exec: GitPublishExecResult, signIn: SignInWatch): GitPublishExecResult {
  return exec.errorCode === "timeout" && signIn.waiting()
    ? { ...exec, rejectionReason: "sign-in-waiting" }
    : exec;
}

function runPublishGit(
  ctx: RunContext,
  argv: readonly string[],
  onStdoutBytes?: (bytes: Uint8Array) => void,
): Promise<CommandResult> {
  return runCommand(
    {
      command: "git",
      args: [...GOVERNED_GIT_PUBLISH_CONFIG_ARGS, ...argv],
      cwd: undefined,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
      onStdoutBytes,
    },
    ctx.runDeps,
  );
}

// This file's ONE governed git invocation: the push, the tracking follow-up and the read of the
// branch's current upstream all spawn through it, with the same sandbox, rules and evidence.
// Git reports pack progress only after negotiating with the peer. Keep a single bit across
// timeout teardown, when the command supervisor deliberately discards all captured output.
function observeTransfer(
  ctx: RunContext,
  transfer: { started: boolean },
  signIn: SignInWatch,
): RunContext {
  const { spawn } = ctx.runDeps;
  const watch: SpawnFn = (command, args, options) => {
    const child = spawn(command, args, options);
    let tail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = tail + chunk.toString("utf8");
      if (/Writing objects:|Total \d+ \(delta |remote failed to report status/u.test(text))
        transfer.started = true;
      tail = text.slice(-32);
      signIn.read(chunk.toString("utf8"));
    });
    return child;
  };
  return { ...ctx, runDeps: { ...ctx.runDeps, spawn: watch } };
}

async function runPush(
  ctx: RunContext,
  argv: readonly string[],
): Promise<{ readonly exec: GitPublishExecResult; readonly stdout: string }> {
  let result: CommandResult;
  // A connector can update a ref silently. Only the machine route opts into the
  // pre-dispatch deadline verdict, with forced progress to observe a pack.
  const transfer = { started: !argv.includes("--progress") };
  const signIn = createSignInWatch();
  try {
    const raw = await runPublishGit(observeTransfer(ctx, transfer, signIn), argv);
    result = { ...raw, stderr: withoutSignInTrace(raw.stderr) };
  } catch (error) {
    const exec = gitDeliveryInvocationFailure(
      error,
      0,
      transfer.started ? "no-answer" : "remote-unavailable",
    );
    return { exec: namingSignIn(exec, signIn), stdout: "" };
  }
  if (result.exitCode === 0) {
    return { exec: executionResult("succeeded", result.durationMs), stdout: result.stdout };
  }
  // The matcher returns only a closed verdict. A short login can match ordinary
  // diagnostic words, so classify privately before discarding both streams.
  return { exec: namingSignIn(rejectionFromExit(result, transfer.started), signIn), stdout: "" };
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
      if (prepareConnectedPush === undefined && deps.verifiedRemoteUrl !== undefined) {
        return Promise.resolve(connectionRequired());
      }
      return runConnectedOrPinnedPush(ctx, refspec, req, deps, prepareConnectedPush);
    },
  };
}

async function runConnectedOrPinnedPush(
  ctx: RunContext,
  refspec: string,
  request: GitPublishExecRequest,
  deps: NodeGitPublishAdapterDeps,
  prepare: GitConnectedPushPreparation | undefined,
): Promise<GitPublishExecResult> {
  const { onPreparationFailure: reportPreparationFailure } = deps;
  try {
    if (prepare === undefined) {
      const remotes = await readPinnedPushDestinations(ctx, request.remoteAlias);
      return await runPinnedPush(ctx, refspec, request, deps, remotes);
    }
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
  // A delivery pinned to its admitted repository never touches the checkout's own tracking.
  const tracking =
    deps.verifiedRemoteUrl === undefined ? pushTracking(ctx, deps, current) : undefined;
  // Read before the push, so it stands under the push's own guard.
  const previous =
    tracking === undefined
      ? undefined
      : await readTrackingSnapshot(connectedTrackingContext(ctx, current), request);
  const result = await runVerifiedPush(
    ctx,
    request,
    prepared.remoteUrl,
    current,
    deps.onPreparationFailure,
    prepared.credential,
  );
  if (result.outcome === "succeeded" && tracking !== undefined)
    await trackPush(
      request,
      tracking,
      prepared.trackingRemoteIsCurrent,
      previous,
      prepared.remoteUrl,
    );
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
      policy: {
        ...ctx.runDeps.policy,
        pinnedEnv: {
          ...ctx.runDeps.policy.pinnedEnv,
          ...(ctx.transportSystemFile === undefined
            ? {}
            : { GIT_CONFIG_SYSTEM: ctx.transportSystemFile }),
        },
      },
      // The injected process effect belongs to the publisher. Inspect local configuration through
      // the normal validated Git lookup, before dispatch can change the repository alias.
      spawn: nodeSpawnFn,
      commandRules,
    },
  };
  // A helper line may hold the account's own secret, and Git must get the line unchanged: the
  // scrubbed result would hand the push a placeholder as password. The unscrubbed bytes only become
  // arguments of that push. Nothing the adapter returns or reports carries them; the push's own
  // CommandResult.args holds them and must not leave the adapter.
  let listing = "";
  const result = await runPublishGit(inspection, argv, (bytes) => {
    listing = Buffer.from(bytes).toString("utf8");
  });
  if (result.timedOut || result.truncated || (result.exitCode !== 0 && result.exitCode !== 1))
    throw new Error("git-publish-credential-config-unavailable");
  const helpers = hostCredentialConfigArgs(listing);
  if (helpers === undefined) throw new Error("git-publish-credential-config-unavailable");
  return helpers;
}

// A push over HTTP(S) reads the account's own Git file, as the fetch does: its credential settings,
// certificates and headers, and the helper sees it too. An exact rule keeps each admitted address
// where it is; the file's rewrites already applied when the address was read.
function accountFileView(
  pinned: Readonly<Record<string, string>>,
  remotes: readonly string[],
): Readonly<Record<string, string>> {
  if (!remotes.every((url) => /^https?:\/\//iu.test(url))) return pinned;
  const view = Object.fromEntries(
    Object.entries(pinned).filter(([key]) => key !== "GIT_CONFIG_GLOBAL"),
  );
  const count = Number(view.GIT_CONFIG_COUNT ?? "0");
  remotes.forEach((url, index) => {
    // The account's own entry for an address would outrank the generic refusal of redirects.
    const rules = [
      [`url.${url}.insteadOf`, url],
      [`http.${url}.followRedirects`, "false"],
    ] as const;
    rules.forEach(([key, value], position) => {
      const slot = String(count + index * rules.length + position);
      view[`GIT_CONFIG_KEY_${slot}`] = key;
      view[`GIT_CONFIG_VALUE_${slot}`] = value;
    });
  });
  view.GIT_CONFIG_COUNT = String(count + remotes.length * 2);
  return view;
}

// A rule of the file that ties with the exact one would lead elsewhere than admitted.
async function keepsAdmittedAddresses(
  dispatch: RunContext,
  remotes: readonly string[],
): Promise<boolean> {
  for (const url of remotes) {
    const { argv, commandRules } = buildReadRewrittenAddress(url);
    let answer = "";
    const inspection = {
      ...dispatch,
      runDeps: { ...dispatch.runDeps, spawn: nodeSpawnFn, commandRules },
    };
    const result = await runPublishGit(inspection, argv, (bytes) => {
      answer = Buffer.from(bytes).toString("utf8");
    });
    if (result.exitCode !== 0 || result.truncated || answer.trimEnd() !== url) return false;
  }
  return true;
}

function foreignPushArgv(
  helpers: readonly string[],
  transportArgs: readonly string[],
  remotes: readonly string[],
  refspec: string,
): readonly string[] {
  // No account file can name this remote ahead of the push and add addresses to it.
  const remote = `keiko-publish-${randomUUID()}`;
  return [
    ...helpers,
    ...transportArgs,
    ...remotes.flatMap((url) => ["-c", `remote.${remote}.pushurl=${url}`]),
    "-c",
    "http.followRedirects=false",
    // Only the approved commit goes out: the account's habits add nothing and run nothing.
    "-c",
    "push.followTags=false",
    "-c",
    "push.pushOption=",
    "-c",
    "push.gpgSign=false",
    "push",
    "--progress",
    remote,
    refspec,
  ];
}

function accountDispatch(
  base: RunContext,
  resolved: NonNullable<Awaited<ReturnType<typeof machineGitTransport>>>,
  current: () => boolean,
  remotes: readonly string[],
): RunContext {
  const scrub = Object.fromEntries(
    resolved.secrets.map((value, index) => [`KEIKO_PRIVATE_PROXY_${String(index)}`, value]),
  );
  return guardRemoteDispatch(
    {
      ...base,
      runDeps: {
        ...base.runDeps,
        processEnv: { ...base.runDeps.processEnv, ...scrub },
        policy: {
          ...base.runDeps.policy,
          pinnedEnv: accountFileView(
            {
              ...base.runDeps.policy.pinnedEnv,
              ...resolved.env,
              ...SIGN_IN_TRACE_ENV,
              GIT_ALLOW_PROTOCOL: "file:http:https:git:ssh",
            },
            remotes,
          ),
        },
      },
    },
    current,
  );
}

async function runForeignTransport(
  ctx: RunContext,
  refspec: string,
  sha: string,
  remotes: readonly string[],
  deps: NodeGitPublishAdapterDeps,
  alias: string,
): Promise<GitPublishExecResult> {
  const resolved = await machineGitTransport(
    remotes.map((url) => ({ url, alias })),
    {
      cwd: ctx.runDeps.workspace.root,
      timeoutMs: ctx.timeoutMs ?? 30000,
      maxBytes: 32768,
      abortSignal: ctx.signal,
      transport: deps.transport,
    },
    ctx.runDeps.processEnv,
  );
  // A cancelled lookup is the person's stop, not a fault of their settings.
  if (ctx.signal.aborted) return executionResult("aborted", 0);
  if (resolved === undefined)
    return executionResult("failed", 0, {
      rejectionReason: "transport-unavailable",
      errorCode: "precondition-failed",
    });
  const helpers = await readForeignPushHelpers(ctx, remotes);
  return withPrivatePublishMetadata(ctx.runDeps.workspace, sha, async (view) => {
    const base = privateRunContext(ctx, view);
    const dispatch = accountDispatch(
      base,
      resolved,
      () => view.isCurrent() && deps.beforeRemoteDispatch?.() !== false,
      remotes,
    );
    if (!(await keepsAdmittedAddresses(dispatch, remotes)))
      return executionResult("failed", 0, {
        rejectionReason: "transport-unavailable",
        errorCode: "precondition-failed",
      });
    return runPushExec(dispatch, foreignPushArgv(helpers, resolved.configArgs, remotes, refspec));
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
  const tracking = pushTracking(ctx, deps, () => true);
  const beforePush = connectedTrackingContext(ctx, () => deps.beforeRemoteDispatch?.() !== false);
  const previous = await readTrackingSnapshot(beforePush, req);
  const result = await runForeignTransport(
    ctx,
    refspec,
    req.verifiedCommitSha,
    remotes,
    deps,
    req.remoteAlias,
  );
  if (result.outcome === "succeeded") {
    const remoteIsCurrent = async (): Promise<boolean> => {
      const observed = await readPinnedPushDestinations(ctx, req.remoteAlias);
      return (
        observed.length === remotes.length && observed.every((url, index) => url === remotes[index])
      );
    };
    await trackPush(
      req,
      tracking,
      remoteIsCurrent,
      previous,
      remotes.length === 1 ? remotes[0] : undefined,
    );
  }
  return result;
}

function classifyPinnedDestinations(remotes: readonly string[]): GitPublishExecResult | undefined {
  const hosts = remotes.map((remote) => classifyWorkspaceRemoteHost(remote));
  if (hosts.some((host) => host.kind === "host" && isHostedGitHubHostname(host.hostname)))
    return connectionRequired();
  if (remotes.length === 0 || !remotes.every((remote) => isAdmittedPushDestination(remote)))
    return executionResult("failed", 0, { errorCode: "precondition-failed" });
  return undefined;
}

function pushTracking(
  ctx: RunContext,
  deps: NodeGitPublishAdapterDeps,
  fallback: () => boolean,
): {
  readonly current: () => boolean;
  readonly reportFailure: () => void;
  readonly context: RunContext;
} {
  const current = deps.beforeUpstreamTracking ?? fallback;
  const reportFailure = deps.onUpstreamTrackingFailure ?? ((): void => undefined);
  return { current, reportFailure, context: connectedTrackingContext(ctx, current) };
}

interface TrackingSnapshot {
  readonly preparation: GitTrackingRefPreparation;
  readonly fetchMapping: string;
  readonly objectId: string;
}

async function readTrackingSnapshot(
  ctx: RunContext,
  req: GitPublishExecRequest,
): Promise<TrackingSnapshot | undefined> {
  const preparation = buildTrackingRefPreparation(req);
  if (preparation === undefined) return undefined;
  const fetchMapping = await readTrackingFetchMapping(ctx, req, preparation);
  if (fetchMapping === undefined) return undefined;
  const observed = await runTrackingCommand(ctx, preparation.read);
  if (observed.exec.outcome !== "succeeded") return undefined;
  const objectId = previousTrackingObjectId(observed.stdout, preparation.ref);
  return objectId === undefined ? undefined : { preparation, fetchMapping, objectId };
}

async function tracksPushed(ctx: RunContext, req: GitPublishExecRequest): Promise<boolean> {
  return (await readTrackingSnapshot(ctx, req))?.objectId === req.verifiedCommitSha;
}

// The push runs from private Git metadata, so Git does not move the checkout's tracking ref itself.
// The ref read before the push is compared and swapped: one an own fetch moved meanwhile stays, and
// one it moved to the pushed commit already says what is true.
async function trackPush(
  req: GitPublishExecRequest,
  tracking: ReturnType<typeof pushTracking>,
  remoteIsCurrent: () => Promise<boolean>,
  previous: TrackingSnapshot | undefined,
  address: string | undefined,
): Promise<void> {
  const { current, reportFailure, context } = tracking;
  if (previous === undefined) {
    if (req.setUpstreamTracking) reportFailure();
    return;
  }
  if (!(await trackingRemoteStillMatches(remoteIsCurrent, current, reportFailure))) return;
  const mapping = await readTrackingFetchMapping(context, req, previous.preparation);
  if (mapping !== previous.fetchMapping) {
    reportFailure();
    return;
  }
  const digest = address === undefined ? undefined : sha256Hex(address);
  const updated = await runTrackingCommand(
    context,
    previous.preparation.update(previous.objectId, digest),
  );
  if (updated.exec.outcome !== "succeeded" && !(await tracksPushed(context, req))) {
    reportFailure();
    return;
  }
  if (req.setUpstreamTracking) {
    await applyUpstreamTracking(context, req, reportFailure);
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
async function applyUpstreamTracking(
  ctx: RunContext,
  req: GitPublishExecRequest,
  onUpstreamTrackingFailure: (() => void) | undefined,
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
        privateRunContext(ctx, view, credential.wrapSpawn, credential.pinnedEnv),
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
  transportEnv: Readonly<Record<string, string>> = {},
): RunContext {
  const policy = ctx.runDeps.policy;
  // The connection's transport (whether it bypasses the proxy) comes before the private metadata pins, so
  // it can never move the push to another repository or object store.
  const pinnedEnv = {
    ...policy.pinnedEnv,
    ...transportEnv,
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
