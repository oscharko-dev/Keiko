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
  classifyGitFailure,
  defaultGitProcessRunner,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { mapWithConcurrency } from "../bounded-concurrency.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { observedGitRunner } from "../gitProcessActivity.js";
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
      values: ["read", "uncounted", "unreadable", "no-repository"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "no-baseline",
        "baseline-repository",
        "baseline-status",
        "status",
        "commit",
        "failed",
      ],
    },
    gitGap: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["timed-out", "too-long", "refused"],
    },
    changed: { type: "boolean", dataClass: "closed-enum", required: false },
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
  /** Git itself unless a test replaces it; the ledger observes either under the run's correlation. */
  readonly git?: GitProcessRunner | undefined;
  readonly activityLog?: ServerLogSink | undefined;
}

/** Why a Git command gave no whole answer. */
type GitGap = "timed-out" | "too-long" | "refused";

interface TurnBaseline {
  readonly root: string;
  /** Absent when Git did not answer before the turn: nothing can then be stated about it. */
  readonly before?:
    | {
        readonly top: string;
        /**
         * Each already uncommitted path with its stamp, so an edit of it is still a change. Absent
         * when the listing was too long to read.
         */
        readonly dirty: ReadonlyMap<string, string> | undefined;
        readonly commitSha: string | undefined;
      }
    | undefined;
  /** What Git left unanswered before the turn; absent when the reading itself failed. */
  readonly missing?: Unread | undefined;
  /** The answer last written to the Activity Log, so repeated reads add no lines. */
  logged?: string | undefined;
  /** The causes of failed Git calls already written for this turn, for the same reason. */
  readonly toldCauses: Set<string>;
  /**
   * Decided once, by the first answer after the turn, which the end of the run asks for: later edits
   * are not the turn's. Overlapping reads share the one decision.
   */
  changed?: Promise<boolean> | undefined;
  /**
   * The read at the end of the run is over. Without a decision nobody can tell the turn's edits from
   * later ones any more, so the files stay uncounted, also when the decision of an overlapping read
   * fails only afterwards.
   */
  readAtEnd?: true;
}

interface Unread {
  readonly reason:
    "no-baseline" | "baseline-repository" | "baseline-status" | "status" | "commit" | "failed";
  readonly gitGap?: GitGap;
}

interface Observation {
  readonly outcome: CodingWorkbenchRuntimeGitOutcome;
  readonly unread?: Unread;
  readonly thrown?: { readonly frames: string[]; readonly causeChain: string[] };
}

const unreadable = (unread: Unread): Observation => ({ outcome: { state: "unreadable" }, unread });

// The failure's body-free place and classes, never its message.
const failed = (error: unknown): Observation => ({
  ...unreadable({ reason: "failed" }),
  thrown: { frames: [...keikoStackFrames(error)], causeChain: [...causeChain(error)] },
});

function read(
  git: GitProcessRunner,
  root: string,
  args: readonly string[],
  // Every other exit code is a failure: the first with its cause in a turn writes its
  // `git.process.failed` line. Only the answer that there is no repository writes none.
  expected: Pick<GitProcessOptions, "expectedExitCodes" | "expectedTruncation"> = {},
  maxBytes = 1024,
): Promise<GitProcessResult> {
  return git([...GIT_BASE_ARGS, "-C", root, ...args], {
    cwd: root,
    maxBytes,
    timeoutMs: GIT_TIMEOUT_MS,
    ...expected,
  });
}

function gapOf(result: GitProcessResult): GitGap | undefined {
  if (result.timedOut === true) return "timed-out";
  if (result.truncated) return "too-long";
  return result.exitCode === 0 ? undefined : "refused";
}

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
): Promise<ReadonlySet<string> | GitGap> {
  const status = await read(
    git,
    root,
    // Only the folder the run works in, also when it is a subfolder of a larger repository.
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."],
    // A listing too long to read is an answer: the files stay uncounted.
    { expectedTruncation: true },
    STATUS_MAX_BYTES,
  );
  return gapOf(status) ?? porcelainPaths(status.stdout);
}

/**
 * The work tree's top folder, or why there is none. Only Git's own word makes it "no repository": a
 * time limit, a broken configuration, a folder of another owner or a linked worktree whose Git data is
 * gone is a Git that did not answer.
 */
async function workTreeTop(
  git: GitProcessRunner,
  root: string,
): Promise<{ readonly top: string } | GitGap | "no-repository"> {
  const probe = await read(git, root, ["rev-parse", "--show-toplevel"], {}, STATUS_MAX_BYTES);
  const gap = gapOf(probe);
  if (gap === undefined) return { top: probe.stdout.replace(/\r?\n$/u, "") };
  return foundNoRepository(probe) ? "no-repository" : gap;
}

// Git looked through the folder and its parents. Where a `.git` file names Git data that is gone, it
// says so of that place instead.
function foundNoRepository(probe: GitProcessResult): boolean {
  return (
    classifyGitFailure(probe) === "not-a-repository" &&
    /not a git repository \(or any /iu.test(probe.stderr)
  );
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
  // Keep the entire listing, but avoid submitting thousands of metadata requests at once.
  const entries = await mapWithConcurrency([...paths], 4, async (path) => {
    return [path, await stamp(top, path)] as const;
  });
  return new Map(entries);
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

const BRANCH_REF = "refs/heads/";
const MAX_BRANCH_LENGTH = 255;
// A branch name is repository-controlled text: none with control or bidirectional characters is shown.
const UNSHOWABLE = /[\p{Cc}\p{Cf}]/u;

async function headBranch(git: GitProcessRunner, root: string): Promise<string | undefined> {
  // The full name: Git's own short form of a branch that shares its name with a tag is "heads/x".
  const head = await read(git, root, ["symbolic-ref", "--quiet", "HEAD"], {
    expectedExitCodes: [1],
  });
  const ref = gapOf(head) === undefined ? head.stdout.trim() : "";
  const name = ref.startsWith(BRANCH_REF) ? ref.slice(BRANCH_REF.length) : "";
  return name === "" || name.length > MAX_BRANCH_LENGTH || UNSHOWABLE.test(name) ? undefined : name;
}

interface TurnCommit {
  readonly sha: string;
  readonly branch?: string;
}

/**
 * Keiko's own commit of this turn. The branch is named only while HEAD reaches the commit: after a
 * branch switch the commit still happened. A gap when Git cannot say either way.
 */
async function turnCommit(
  git: GitProcessRunner,
  root: string,
  sha: string,
): Promise<TurnCommit | GitGap> {
  const held = await read(git, root, ["merge-base", "--is-ancestor", sha, "HEAD"], {
    expectedExitCodes: [1],
  });
  const short = sha.slice(0, SHORT_SHA_LENGTH);
  if (held.exitCode === 1 && held.timedOut !== true) return { sha: short };
  const gap = gapOf(held);
  if (gap !== undefined) return gap;
  const branch = await headBranch(git, root);
  return { sha: short, ...(branch === undefined ? {} : { branch }) };
}

/** A commit Keiko recorded since the turn began; absent when there is none. */
async function commitSince(
  ports: TurnGitOutcomePorts,
  git: GitProcessRunner,
  runId: string,
  root: string,
  before: string | undefined,
): Promise<TurnCommit | GitGap | undefined> {
  const sha = succeededSha(ports.commitReceipt(runId));
  return sha === undefined || sha === before ? undefined : turnCommit(git, root, sha);
}

// The files this turn's are told apart from. None once the read at the end of the run is over and
// nothing is decided: what has changed since may be the person's own.
function knownBefore(
  { readAtEnd, changed }: TurnBaseline,
  before: NonNullable<TurnBaseline["before"]>,
): NonNullable<TurnBaseline["before"]>["dirty"] {
  return readAtEnd === true && changed === undefined ? undefined : before.dirty;
}

async function observe(
  ports: TurnGitOutcomePorts,
  git: GitProcessRunner,
  runId: string,
  baseline: TurnBaseline,
): Promise<Observation> {
  const { root, before, missing } = baseline;
  if (before === undefined) return unreadable(missing ?? { reason: "no-baseline" });
  const dirty = await dirtyPaths(git, root);
  // A listing too long to read leaves the files uncounted; the commit is still known.
  if (typeof dirty === "string" && dirty !== "too-long")
    return unreadable({ reason: "status", gitGap: dirty });
  const commit = await commitSince(ports, git, runId, root, before.commitSha);
  if (typeof commit === "string") return unreadable({ reason: "commit", gitGap: commit });
  const named = commit === undefined ? {} : { commit };
  const known = knownBefore(baseline, before);
  if (typeof dirty === "string" || known === undefined)
    return { outcome: { state: "uncounted", ...named } };
  const wrote = await changedOnce(baseline, () => filesChanged(before.top, known, dirty));
  return {
    outcome: {
      state: "read",
      changed: commit !== undefined || wrote,
      ...named,
      uncommittedCount: dirty.size,
      uncommittedBeforeCount: [...dirty].filter((path) => known.has(path)).length,
    },
  };
}

// The first answer stands for every later read; one that could not be read decides nothing.
async function changedOnce(
  baseline: TurnBaseline,
  decide: () => Promise<boolean>,
): Promise<boolean> {
  const decision = (baseline.changed ??= decide());
  try {
    return await decision;
  } catch (error) {
    if (baseline.changed === decision) baseline.changed = undefined;
    throw error;
  }
}

/**
 * Git observed under the run's correlation id: each cause of a failed call is written once per turn,
 * also when a window asks again at every focus. A folder that is no repository is an ordinary answer,
 * which the ledger's own line states; Git gives the same exit code for a folder of another owner, a
 * broken configuration and lost worktree data, whose causes are written.
 */
function observedTurnGit(
  run: GitProcessRunner,
  sink: ServerLogSink,
  runId: string,
  toldCauses: Set<string>,
): GitProcessRunner {
  return async (args, options) => {
    const told: Parameters<ServerLogSink["write"]>[0][] = [];
    const collect = (event: (typeof told)[number]): void => {
      told.push(event);
    };
    const observed = observedGitRunner(run, { write: collect }, runId);
    const result = await observed(args, options);
    if (args.includes("rev-parse") && foundNoRepository(result)) return result;
    for (const event of told) {
      const cause = JSON.stringify([event.op, event.extra?.subcommand, event.extra?.failureKind]);
      if (toldCauses.has(cause)) continue;
      toldCauses.add(cause);
      sink.write(event);
    }
    return result;
  };
}

function reportOutcome(sink: ServerLogSink, runId: string, seen: Observation): void {
  const { outcome, unread, thrown } = seen;
  const correlationId = correlationIdOrUnknown(runId);
  if (outcome.state === "unreadable") {
    const errorKind = unread?.gitGap === "timed-out" ? "timeout" : "internal";
    sink.write(
      activityLogEvent(
        OPERATION,
        { level: "warn", correlationId, errorKind },
        { runId, state: outcome.state, ...unread, ...thrown },
      ),
    );
    return;
  }
  const { commit, ...counts } = outcome;
  sink.write(
    activityLogEvent(
      OPERATION,
      { level: "info", correlationId },
      { runId, ...counts, committed: commit !== undefined },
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
    const toldCauses = new Set<string>();
    let root: string | undefined;
    try {
      root = this.ports.root(runId);
      return root === undefined ? undefined : await this.note(runId, root, toldCauses);
    } catch (error) {
      reportOutcome(this.sink(), runId, failed(error));
      return { root: root ?? "", toldCauses };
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
    const seen = await observe(
      this.ports,
      this.git(runId, baseline.toldCauses),
      runId,
      baseline,
    ).catch(failed);
    this.record(runId, baseline, seen);
    return seen.outcome;
  }

  /** The run ended: what its last turn changed is decided now, not when a window first asks. */
  public settled(runId: string): void {
    const baseline = this.baselines.get(runId);
    if (baseline === undefined) return;
    void this.outcome(runId).then(() => {
      baseline.readAtEnd = true;
    });
  }

  private async note(
    runId: string,
    root: string,
    toldCauses: Set<string>,
  ): Promise<TurnBaseline | undefined> {
    const git = this.git(runId, toldCauses);
    const tree = await workTreeTop(git, root);
    if (tree === "no-repository") {
      this.recordNoRepository(runId);
      return undefined;
    }
    if (typeof tree === "string")
      return { root, toldCauses, missing: { reason: "baseline-repository", gitGap: tree } };
    const { top } = tree;
    const listing = await dirtyPaths(git, root);
    if (typeof listing === "string" && listing !== "too-long")
      return { root, toldCauses, missing: { reason: "baseline-status", gitGap: listing } };
    const commitSha = succeededSha(this.ports.commitReceipt(runId));
    const dirty = typeof listing === "string" ? undefined : await stamps(top, listing);
    return { root, toldCauses, before: { top, dirty, commitSha } };
  }

  // Why such a turn has no line at all.
  private recordNoRepository(runId: string): void {
    this.sink().write(
      activityLogEvent(
        OPERATION,
        { level: "info", correlationId: correlationIdOrUnknown(runId) },
        { runId, state: "no-repository" },
      ),
    );
  }

  private git(runId: string, toldCauses: Set<string>): GitProcessRunner {
    const run = this.ports.git ?? defaultGitProcessRunner;
    return observedTurnGit(run, this.sink(), runId, toldCauses);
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
  });
}
