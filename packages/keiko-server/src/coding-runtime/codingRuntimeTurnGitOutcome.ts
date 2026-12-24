// What Git really holds after a turn (#3904): the Workbench states it from the repository itself,
// never from what the model said. The dirty files are noted before a person's turn is dispatched;
// the answer is read on demand. A commit counts only when Keiko's own commit record names it, so a
// HEAD the person or another run moved is never attributed to this turn.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { CodingWorkbenchRuntimeGitOutcome } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { causeChain, keikoStackFrames, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { VerifiedCommitResult } from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  GIT_BASE_ARGS,
  defaultGitProcessRunner,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { CodingRuntimeTaskDispatcher } from "./productionCodingRuntimeHost.js";
import type { CodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";

const GIT_TIMEOUT_MS = 5_000;
const STATUS_MAX_BYTES = 1024 * 1024;
const SHORT_SHA_LENGTH = 12;
const MAX_REMEMBERED_RUNS = 64;

const OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.turn-git-outcome",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeTurnGitOutcome.record",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["read", "unreadable"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["no-baseline", "status", "commit", "failed"],
    },
    frames: {
      type: "string-array",
      dataClass: "safe-platform-class",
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
    committed: { type: "boolean", dataClass: "closed-enum", required: false },
    uncommittedCount: { type: "integer", dataClass: "count", required: false },
    uncommittedBeforeCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-turn-git-outcome"],
  proofIds: ["coding-runtime.turn-git-outcome.emitted-line"],
  releaseImpact: "patch",
});

export interface TurnGitOutcomePorts {
  /** The folder the run works in; absent when its binding can no longer be proved. */
  readonly root: (runId: string) => string | undefined;
  /** Keiko's own latest commit record of the run. */
  readonly commitReceipt: (runId: string) => VerifiedCommitResult | undefined;
  readonly git: GitProcessRunner;
  readonly activityLog?: ServerLogSink | undefined;
}

interface TurnBaseline {
  readonly root: string;
  /** Absent when Git did not answer before the turn: nothing can then be stated about it. */
  readonly before?:
    | {
        readonly top: string;
        /** Each already uncommitted path with its stamp, so an edit of it is still a change. */
        readonly dirty: ReadonlyMap<string, string>;
        readonly commitSha: string | undefined;
      }
    | undefined;
  /** The answer last written to the Activity Log, so repeated reads add no lines. */
  logged?: string | undefined;
  /** Decided by the first answer after the turn: later edits are not the turn's. */
  changed?: boolean | undefined;
}

type Unreadable = "no-baseline" | "status" | "commit" | "failed";

interface Observation {
  readonly outcome: CodingWorkbenchRuntimeGitOutcome;
  readonly reason?: Unreadable;
  readonly thrown?: { readonly frames: string[]; readonly causeChain: string[] };
}

const unreadable = (reason: Unreadable): Observation => ({
  outcome: { state: "unreadable" },
  reason,
});

// The failure's body-free place and classes, never its message.
const failed = (error: unknown): Observation => ({
  ...unreadable("failed"),
  thrown: { frames: [...keikoStackFrames(error)], causeChain: [...causeChain(error)] },
});

async function read(
  git: GitProcessRunner,
  root: string,
  args: readonly string[],
  maxBytes = 1024,
): Promise<GitProcessResult> {
  return git([...GIT_BASE_ARGS, "-C", root, ...args], {
    cwd: root,
    maxBytes,
    timeoutMs: GIT_TIMEOUT_MS,
    expectedExitCodes: [1, 128],
  });
}

const answered = (result: GitProcessResult): boolean =>
  result.exitCode === 0 && !result.truncated && result.timedOut !== true;

/** The paths `status --porcelain=v1 -z` lists; a rename's source entry is not a second file. */
export function porcelainPaths(listing: string): ReadonlySet<string> {
  const paths = new Set<string>();
  const entries = listing.split("\0");
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? "";
    if (entry.length < 4) continue;
    paths.add(entry.slice(3));
    if (/^(?:[RC].|.[RC]) /u.test(entry)) index += 1;
  }
  return paths;
}

async function dirtyPaths(
  git: GitProcessRunner,
  root: string,
): Promise<ReadonlySet<string> | undefined> {
  const status = await read(
    git,
    root,
    // Only the folder the run works in, also when it is a subfolder of a larger repository.
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."],
    STATUS_MAX_BYTES,
  );
  return answered(status) ? porcelainPaths(status.stdout) : undefined;
}

/**
 * The work tree's top folder; `false` for no repository; `undefined` when Git did not say, because
 * a time limit or a failure to run is not "no repository".
 */
async function workTreeTop(
  git: GitProcessRunner,
  root: string,
): Promise<string | false | undefined> {
  const probe = await read(git, root, ["rev-parse", "--show-toplevel"], STATUS_MAX_BYTES);
  if (answered(probe)) return probe.stdout.replace(/\r?\n$/u, "");
  return probe.exitCode === 128 && probe.timedOut !== true ? false : undefined;
}

// Size and write time: enough to see that an already uncommitted file was written again.
async function stamp(top: string, path: string): Promise<string> {
  try {
    const stats = await lstat(join(top, path));
    return `${String(stats.size)}:${String(stats.mtimeMs)}`;
  } catch (error) {
    // A deleted file, also one whose folder became a file, is a state. Anything else is not.
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    throw error;
  }
}

async function stamps(top: string, paths: Iterable<string>): Promise<ReadonlyMap<string, string>> {
  const entries = [...paths].map(async (path) => [path, await stamp(top, path)] as const);
  return new Map(await Promise.all(entries));
}

async function filesChanged(
  top: string,
  before: ReadonlyMap<string, string>,
  now: ReadonlySet<string>,
): Promise<boolean> {
  if (now.size !== before.size || [...now].some((path) => !before.has(path))) return true;
  const current = await stamps(top, now);
  return [...current].some(([path, value]) => before.get(path) !== value);
}

function succeededSha(receipt: VerifiedCommitResult | undefined): string | undefined {
  return receipt?.status === "succeeded" ? receipt.headSha : undefined;
}

const MAX_BRANCH_LENGTH = 255;
// A branch name is repository-controlled text: none with control or bidirectional characters is shown.
const UNSHOWABLE = /[\p{Cc}\p{Cf}]/u;

async function headBranch(git: GitProcessRunner, root: string): Promise<string | undefined> {
  const branch = await read(git, root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const name = answered(branch) ? branch.stdout.trim() : "";
  return name === "" || name.length > MAX_BRANCH_LENGTH || UNSHOWABLE.test(name) ? undefined : name;
}

interface TurnCommit {
  readonly sha: string;
  readonly branch?: string;
}

/**
 * Keiko's own commit of this turn. The branch is named only while HEAD reaches the commit: after a
 * branch switch the commit still happened. `unanswered` when Git cannot say either way.
 */
async function turnCommit(
  git: GitProcessRunner,
  root: string,
  sha: string,
): Promise<TurnCommit | "unanswered"> {
  const held = await read(git, root, ["merge-base", "--is-ancestor", sha, "HEAD"]);
  const short = sha.slice(0, SHORT_SHA_LENGTH);
  if (held.exitCode === 1 && held.timedOut !== true) return { sha: short };
  if (!answered(held)) return "unanswered";
  const branch = await headBranch(git, root);
  return { sha: short, ...(branch === undefined ? {} : { branch }) };
}

async function observe(
  ports: TurnGitOutcomePorts,
  runId: string,
  baseline: TurnBaseline,
): Promise<Observation> {
  const { root, before } = baseline;
  if (before === undefined) return unreadable("no-baseline");
  const dirty = await dirtyPaths(ports.git, root);
  if (dirty === undefined) return unreadable("status");
  const sha = succeededSha(ports.commitReceipt(runId));
  const fresh = sha === undefined || sha === before.commitSha ? undefined : sha;
  const commit = fresh === undefined ? undefined : await turnCommit(ports.git, root, fresh);
  if (commit === "unanswered") return unreadable("commit");
  baseline.changed ??= await filesChanged(before.top, before.dirty, dirty);
  const changed = commit !== undefined || baseline.changed;
  return {
    outcome: {
      state: "read",
      changed,
      ...(commit === undefined ? {} : { commit }),
      uncommittedCount: dirty.size,
      uncommittedBeforeCount: [...dirty].filter((path) => before.dirty.has(path)).length,
    },
  };
}

function reportOutcome(sink: ServerLogSink, runId: string, seen: Observation): void {
  const { outcome, reason, thrown } = seen;
  const correlationId = correlationIdOrUnknown(runId);
  if (outcome.state === "unreadable") {
    sink.write(
      activityLogEvent(
        OPERATION,
        { level: "warn", correlationId, errorKind: "internal" },
        { runId, state: outcome.state, ...(reason === undefined ? {} : { reason }), ...thrown },
      ),
    );
    return;
  }
  sink.write(
    activityLogEvent(
      OPERATION,
      { level: "info", correlationId },
      {
        runId,
        state: outcome.state,
        committed: outcome.commit !== undefined,
        uncommittedCount: outcome.uncommittedCount,
        uncommittedBeforeCount: outcome.uncommittedBeforeCount,
      },
    ),
  );
}

/**
 * One per server: it outlives the run's actor, so a settled run states Git after the actor retired.
 */
export class TurnGitOutcomeLedger {
  private readonly baselines = new Map<string, TurnBaseline>();

  public constructor(private readonly ports: TurnGitOutcomePorts) {}

  /**
   * What was already uncommitted before a turn. Never throws: a statement about Git must not stop
   * the turn it describes. Absent for a folder that is no Git repository.
   */
  public async capture(runId: string): Promise<TurnBaseline | undefined> {
    let root: string | undefined;
    try {
      root = this.ports.root(runId);
      return root === undefined ? undefined : await this.note(runId, root);
    } catch (error) {
      reportOutcome(this.sink(), runId, failed(error));
      return { root: root ?? "" };
    }
  }

  /** Keeps what was captured, once the turn was accepted: a refused request changes nothing. */
  public keep(runId: string, baseline: TurnBaseline | undefined): void {
    this.baselines.delete(runId);
    if (baseline === undefined) return;
    this.baselines.set(runId, baseline);
    const oldest = this.baselines.keys().next();
    if (this.baselines.size > MAX_REMEMBERED_RUNS && !oldest.done)
      this.baselines.delete(oldest.value);
  }

  /** Absent for a folder that is no Git repository, or a turn Keiko did not see begin. */
  public async outcome(runId: string): Promise<CodingWorkbenchRuntimeGitOutcome | undefined> {
    const baseline = this.baselines.get(runId);
    if (baseline === undefined) return undefined;
    const seen = await observe(this.ports, runId, baseline).catch(failed);
    this.record(runId, baseline, seen);
    return seen.outcome;
  }

  private async note(runId: string, root: string): Promise<TurnBaseline | undefined> {
    const top = await workTreeTop(this.ports.git, root);
    if (top === false) return undefined;
    const dirty = top === undefined ? undefined : await dirtyPaths(this.ports.git, root);
    if (top === undefined || dirty === undefined) return { root };
    const commitSha = succeededSha(this.ports.commitReceipt(runId));
    return { root, before: { top, dirty: await stamps(top, dirty), commitSha } };
  }

  private sink(): ServerLogSink {
    return this.ports.activityLog ?? processServerLogSink();
  }

  private record(runId: string, baseline: TurnBaseline, seen: Observation): void {
    const answer = JSON.stringify(seen);
    if (baseline.logged === answer) return;
    baseline.logged = answer;
    reportOutcome(this.sink(), runId, seen);
  }
}

// Turns Keiko sends to finish the person's request keep that request's baseline. A scheduled wake is
// the first turn of its own run, so it is noted like a person's turn.
const CONTINUATIONS: ReadonlySet<string> = new Set([
  "verification-continuation",
  "delivery-continuation",
]);

/** The dispatcher that notes the folder's state before a turn and keeps it once accepted. */
export function withTurnGitOutcome(
  dispatcher: CodingRuntimeTaskDispatcher,
  ledger: TurnGitOutcomeLedger,
): CodingRuntimeTaskDispatcher {
  const observed =
    (send: CodingRuntimeTaskDispatcher["dispatch"]): CodingRuntimeTaskDispatcher["dispatch"] =>
    async (request): ReturnType<CodingRuntimeTaskDispatcher["dispatch"]> => {
      if (request.origin !== undefined && CONTINUATIONS.has(request.origin)) return send(request);
      const baseline = await ledger.capture(request.runId);
      const result = await send(request);
      if (result.ok) ledger.keep(request.runId, baseline);
      return result;
    };
  const { replace } = dispatcher;
  return {
    ...dispatcher,
    dispatch: observed((request) => dispatcher.dispatch(request)),
    ...(replace === undefined ? {} : { replace: observed(replace) }),
  };
}

/** The server's ledger: a run's folder from its binding, its commit from Keiko's own record. */
export function createRunTurnGitLedger(ports: {
  readonly workspaceRoot: (runId: string) => string | undefined;
  /** Only the last successful commit: a later refused proposal must not erase it. */
  readonly snapshots:
    Pick<CodingRuntimeSnapshotStore, "getLastSuccessfulVerifiedCommit"> | undefined;
}): TurnGitOutcomeLedger {
  return new TurnGitOutcomeLedger({
    root: ports.workspaceRoot,
    commitReceipt: (runId) => ports.snapshots?.getLastSuccessfulVerifiedCommit?.(runId),
    git: defaultGitProcessRunner,
  });
}
