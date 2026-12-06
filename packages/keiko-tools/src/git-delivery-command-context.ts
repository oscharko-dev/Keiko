import type {
  CommandResult,
  CommandRule,
  GitDeliveryExecutionResult,
} from "@oscharko-dev/keiko-contracts";
import { GIT_DELIVERY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import type { RunCommandDeps, SpawnFn } from "./exec.js";
import { GOVERNED_GIT_REMOTE_SANDBOX_POLICY } from "./types.js";
import { CommandCancelledError, CommandTimeoutError } from "./errors.js";

type CommandOverrides =
  "policy" | "spawn" | "processEnv" | "now" | "resolveExecutable" | "home" | "onTerminated";

type Options = Pick<RunCommandDeps, "workspace"> & {
  readonly [Key in CommandOverrides]?: RunCommandDeps[Key] | undefined;
} & {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
};

export interface GitDeliveryCommandContext {
  readonly runDeps: RunCommandDeps;
  readonly signal: AbortSignal;
  readonly timeoutMs: number | undefined;
}

export function gitDeliveryCommandContext(
  options: Options,
  rules: readonly CommandRule[],
  defaultSpawn: SpawnFn,
): GitDeliveryCommandContext {
  return {
    runDeps: {
      workspace: options.workspace,
      policy: options.policy ?? GOVERNED_GIT_REMOTE_SANDBOX_POLICY,
      commandRules: rules,
      spawn: options.spawn ?? defaultSpawn,
      processEnv: options.processEnv ?? process.env,
      now: options.now ?? Date.now,
      resolveExecutable: options.resolveExecutable,
      home: options.home,
      onTerminated: options.onTerminated,
    },
    signal: options.signal ?? new AbortController().signal,
    timeoutMs: options.timeoutMs,
  };
}

export function gitDeliveryExecutionResult(
  outcome: GitDeliveryExecutionResult["outcome"],
  durationMs: number,
): GitDeliveryExecutionResult {
  return {
    schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
    outcome,
    durationMs: Math.max(0, Math.trunc(durationMs)),
  };
}

type RemoteFailure<Reason extends string> = GitDeliveryExecutionResult & {
  readonly rejectionReason?: Reason;
};

function timeoutFailure<Reason extends string>(
  durationMs: number,
  reason: Reason,
): RemoteFailure<Reason> {
  return {
    ...gitDeliveryExecutionResult("failed", durationMs),
    errorCode: "timeout",
    rejectionReason: reason,
  };
}

export function gitDeliveryExitFailure<Reason extends string>(
  result: CommandResult,
  unavailable: Reason,
  classify: (text: string) => Reason,
  errorCode: (reason: Reason) => NonNullable<GitDeliveryExecutionResult["errorCode"]>,
): RemoteFailure<Reason> {
  if (result.timedOut) return timeoutFailure(result.durationMs, unavailable);
  const reason = classify(`${result.stdout}\n${result.stderr}`);
  return {
    ...gitDeliveryExecutionResult("failed", result.durationMs),
    errorCode: errorCode(reason),
    rejectionReason: reason,
  };
}

export function gitDeliveryInvocationFailure<Reason extends string>(
  error: unknown,
  durationMs: number,
  unavailable: Reason,
): RemoteFailure<Reason> {
  if (error instanceof CommandTimeoutError) return timeoutFailure(durationMs, unavailable);
  if (error instanceof CommandCancelledError)
    return gitDeliveryExecutionResult("aborted", durationMs);
  return { ...gitDeliveryExecutionResult("failed", durationMs), errorCode: "internal-error" };
}
