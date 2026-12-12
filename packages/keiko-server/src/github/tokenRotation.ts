import { currentProcessId, isProcessAlive } from "@oscharko-dev/keiko-security/process-scope";
import {
  GitHubConnectionCustodyError,
  newGitHubConnectionId,
} from "@oscharko-dev/keiko-connectors";
import type {
  GitHubConnectionFailure,
  GitHubConnectionIdentity,
  GitHubPodRepository,
  GitHubRepositoryIdentity,
  GitHubTokenRotationResponse,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { VERIFIED_GITHUB_POD_PERMISSIONS } from "./podData.js";
import {
  createGitHubRepositoryProbe,
  proveEachGitHubRepository,
  type GitHubRepositoryProof,
} from "./podRepositories.js";
import type { GitHubPodStore, GitHubStoredPod } from "./podStore.js";
import {
  MAX_GITHUB_ROTATION_RECORDS,
  type GitHubRotationPod,
  type GitHubRotationRecord,
  type GitHubRotationStore,
} from "./rotationStore.js";
import type { GitHubConnectionRuntime } from "./wiring.js";

type Context = Parameters<GitHubConnectionRuntime["request"]>[2];
type OperationContext = Context & { readonly ownerDigest: string };
type Settled = Extract<GitHubTokenRotationResponse, { readonly moved: number }>;

/** What a rotation reports while it runs, so each stored change is on record when it happened. */
export interface GitHubTokenRotationSteps {
  /** The new token was stored as a connection of its own. */
  readonly connectionStored: () => void;
  /** A connection no Pod uses any more was removed with its token. */
  readonly connectionRetired: () => void;
  /** A stored token that should have been removed is still there; the rotation went on. */
  readonly cleanupFailed: (error: unknown) => void;
}

interface RotationOptions {
  readonly connections: GitHubConnectionRuntime;
  readonly store: GitHubPodStore;
  readonly records: GitHubRotationStore;
  /** Throws when the request, its session or its owner is no longer the one that started. */
  readonly assertCurrent: (context: OperationContext) => void;
  /** The next revision or generation of a Pod; throws at the numeric limit. */
  readonly next: (value: number) => number;
  /** Milliseconds since the epoch; the clock a full store's kept proofs are dated by. */
  readonly now?: () => number;
}

// The route owns the log: a stored token that could not be removed becomes a refused line of the
// connection operation and a diagnostic there.
function reportCleanupFailure(steps: GitHubTokenRotationSteps, error: unknown): void {
  steps.cleanupFailed(error);
}

/**
 * Distinct repositories proven before the Pods they complete are moved. A rate limit then costs
 * the step it interrupts and not the steps before it.
 */
export const GITHUB_ROTATION_STEP_REPOSITORIES = 250;
/**
 * How long a repository a full store's rotation proved stands for what GitHub answers: one window
 * of GitHub's primary rate limit, so a rotation that limit paused goes on after the steps it
 * proved. Each batch keeps the time it was proven at; an older one is asked again, because a
 * repository may have been renamed, moved or closed to the new token since. No Pod moves on a
 * proof older than this.
 */
export const GITHUB_ROTATION_PROOF_LIFETIME_MS = 60 * 60 * 1000;
/** Refusals that pass: a rotation they stop pauses and can go on with the token it stored. */
const PAUSING: ReadonlySet<string> = new Set([
  "primary-rate-limit",
  "secondary-rate-limit",
  "github-unavailable",
  "unreachable",
]);
/** The generation a connection has when it is first stored. */
const FIRST_GENERATION = 1;
/** Why a rotation stopped when it recorded no reason of its own. */
const UNREACHABLE: GitHubConnectionFailure = { status: "failed", reason: "unreachable" };
/** Finished records whose token is gone are dropped from this number of records on. */
const RECORDS_BEFORE_PRUNING = MAX_GITHUB_ROTATION_RECORDS / 2;

/**
 * The replaced connections whose rotation runs in this process, in any runtime it holds. A
 * running record whose owner is this process and whose connection is not here was left by a
 * runtime that stopped.
 */
const WORKING = new Set<string>();

/** Whether the process a running rotation names is still at work on it. */
function live(record: GitHubRotationRecord): boolean {
  if (record.state !== "running" || record.owner === undefined) return false;
  const { pid } = record.owner;
  return pid === currentProcessId() ? WORKING.has(record.source.id) : isProcessAlive(pid);
}

/** Whether another process is at work on the rotation; this process guards its own runtimes. */
function runningElsewhere(record: GitHubRotationRecord): boolean {
  return record.owner !== undefined && record.owner.pid !== currentProcessId() && live(record);
}

function same(left: GitHubConnectionIdentity, right: GitHubConnectionIdentity): boolean {
  return left.id === right.id && left.generation === right.generation;
}

/** Whether a request that names `connection` is about this rotation: its old or its new token. */
function names(record: GitHubRotationRecord, connection: GitHubConnectionIdentity): boolean {
  return same(record.source, connection) || same(record.candidate, connection);
}

function count(record: GitHubRotationRecord, outcome: GitHubRotationPod["outcome"]): number {
  return record.pods.filter((pod) => pod.outcome === outcome).length;
}

/** The public view of a rotation that can go on: how far it got. */
export interface GitHubPausedRotation {
  readonly moved: number;
  readonly total: number;
  /**
   * The durable rotation this is. Going on with it or ending it names it, so a stale view cannot
   * act on a later rotation of the same connection.
   */
  readonly operation: string;
}

type Proofs = Map<number, GitHubRepositoryProof>;
/** When GitHub was asked for each proof a full store's rotation holds, by repository id. */
type Ages = Map<number, number>;

/**
 * The leading Pods whose repositories without a proof yet number at most `limit`: what one step
 * proves and then moves. A step always takes at least one Pod.
 */
export function takeGitHubRotationStep(
  pods: readonly GitHubStoredPod[],
  proven: ReadonlySet<number>,
  limit: number,
): readonly GitHubStoredPod[] {
  const fresh = new Set<number>();
  let count = 0;
  for (const pod of pods) {
    for (const { id } of pod.repositories) if (!proven.has(id)) fresh.add(id);
    if (count > 0 && fresh.size > limit) break;
    count += 1;
  }
  return pods.slice(0, count);
}

/** The distinct repositories of the Pods: one proof serves every Pod that names the repository. */
function distinctRepositories(pods: readonly GitHubStoredPod[]): GitHubRepositoryIdentity[] {
  const distinct = new Map<number, GitHubRepositoryIdentity>();
  for (const { repositories } of pods) {
    for (const { id, owner, name } of repositories) {
      if (!distinct.has(id)) distinct.set(id, { id, owner, name });
    }
  }
  return [...distinct.values()];
}

// A Pod moves only with every one of its repositories proven. The first one the new token cannot
// serve is the reason the Pod stays.
function provenRepositories(
  pod: GitHubStoredPod,
  proofs: Proofs,
): GitHubConnectionFailure | readonly GitHubPodRepository[] {
  const proven: GitHubPodRepository[] = [];
  for (const { id } of pod.repositories) {
    const proof = proofs.get(id);
    if (proof === undefined) return { status: "failed", reason: "repository-unavailable" };
    if ("status" in proof) return proof;
    proven.push(proof);
  }
  return proven.sort((left, right) => left.id - right.id);
}

/** What a full store's rotation proved before it paused and still holds. */
interface Recorded {
  readonly proofs: Proofs;
  readonly ages: Ages;
  /** A proof the pending Pods need had grown too old and has to be asked again. */
  readonly expired: boolean;
}

// The repositories a full store's rotation proved before it paused, as the Pods name them, batch
// by batch while each batch is recent. A proof holds only when the name GitHub reported is the one
// the Pod stores, so the Pod's entry is it; a Pod changed since stays anyway.
function recordedProofs(
  record: GitHubRotationRecord,
  pending: readonly GitHubStoredPod[],
  now: number,
): Recorded {
  const needed = new Map(distinctRepositories(pending).map((entry) => [entry.id, entry]));
  const proofs: Proofs = new Map();
  const ages: Ages = new Map();
  let expired = false;
  for (const { at, ids } of record.proven ?? []) {
    const named = ids.flatMap((id) => {
      const repository = needed.get(id);
      return repository === undefined ? [] : [repository];
    });
    if (now - at > GITHUB_ROTATION_PROOF_LIFETIME_MS) {
      expired ||= named.length > 0;
      continue;
    }
    for (const repository of named) {
      proofs.set(repository.id, { ...repository, permissions: VERIFIED_GITHUB_POD_PERMISSIONS });
      ages.set(repository.id, at);
    }
  }
  return { proofs, ages, expired };
}

interface Attempt {
  readonly key: string;
  readonly context: OperationContext;
  readonly steps: GitHubTokenRotationSteps;
  readonly proofs: Proofs;
  readonly ages: Ages;
}

interface StepEnd {
  /** The rotation cannot go on now: it paused, or its new token is gone. */
  readonly ended: boolean;
  /** Why the first Pod of the step that stayed did. */
  readonly denial?: GitHubConnectionFailure;
}

/**
 * Replaces the token of every Pod of one connection, owned by the server from the first stored
 * byte to the last. The new token becomes a connection of its own, so a Pod it cannot serve keeps
 * its working one.
 *
 * Every attempt has a durable record, written before the new token is stored. It names both
 * connections with the generation the rotation owns, the Pods admitted when it started and what
 * became of each. The repositories are proven once each under one bound and in steps; the Pods a
 * step completes move in one write and are recorded as moved, and a Pod the new token cannot
 * serve is recorded as kept. A rate limit or an unreachable GitHub pauses the rotation: the
 * steps before it are written, the Pods after it stay pending. A refusal of the new token itself
 * ends it, and the Pods still pending keep their working token. A paused rotation goes on with the
 * stored token and only for the Pods still pending. A finished one is terminal: a repeat is
 * answered from its record and changes nothing. When the store was full at the start, the
 * rotation holds one connection more than the store keeps and moves every admitted Pod or none.
 */
export class GitHubTokenRotation {
  readonly #options: RotationOptions;

  constructor(options: RotationOptions) {
    this.#options = options;
  }

  /** Starts the attempt this key names, or goes on with it, or answers what it came to. */
  rotate(
    source: GitHubConnectionIdentity,
    token: unknown,
    key: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    this.#options.assertCurrent(context);
    // A rotation whose process stopped is settled first: it is then a paused one, or gone.
    this.finishStarted(context.correlationId, steps);
    const record = this.#records().find(
      (entry) => entry.key === key && entry.ownerDigest === context.ownerDigest,
    );
    if (record === undefined)
      return this.#leased(source.id, () => this.#start(source, token, key, context, steps));
    // A key names one attempt on one connection; it cannot be spent on another.
    if (!names(record, source)) throw new GitHubConnectionCustodyError("changed");
    return this.#continue(record, context, steps);
  }

  /** Goes on with the open rotation `operation` of this owner that names `connection`. */
  resume(
    connection: GitHubConnectionIdentity,
    operation: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    return this.#continue(this.#open(connection, operation, context, steps), context, steps);
  }

  /**
   * Ends the paused rotation `operation` without the Pods it has not moved: they keep their
   * working token, a token no Pod uses any more is removed, and the connection can be given a
   * further token. Nothing is asked of GitHub.
   */
  end(
    connection: GitHubConnectionIdentity,
    operation: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    const open = this.#open(connection, operation, context, steps);
    return this.#leased(open.source.id, () =>
      Promise.resolve(this.#ended(open.key, context, steps)),
    );
  }

  // Under no lease yet: ends the rotation in one write.
  #ended(key: string, context: OperationContext, steps: GitHubTokenRotationSteps): Settled {
    return this.#options.connections.withPodWriteLease(() => {
      this.#options.assertCurrent(context);
      const record = this.#record(key);
      if (record.state === "finished") return this.#answer(record);
      // One whose process is gone was settled before: a running one is at work somewhere.
      if (record.state === "running") throw new GitHubConnectionCustodyError("storage-busy");
      // The owner ended it: why it paused is no longer why the rest stays.
      const { refusal: _paused, ...ending } = record;
      const ended = this.#conclude(this.#reconciled(ending), context.correlationId, steps);
      return this.#answer(ended);
    });
  }

  // The open rotation of this owner a request names by its operation and one of its connections.
  #open(
    connection: GitHubConnectionIdentity,
    operation: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): GitHubRotationRecord {
    this.#options.assertCurrent(context);
    this.finishStarted(context.correlationId, steps);
    const record = this.#records().find(
      (entry) =>
        entry.key === operation &&
        entry.ownerDigest === context.ownerDigest &&
        entry.state !== "finished" &&
        names(entry, connection),
    );
    if (record === undefined) throw new GitHubConnectionCustodyError("changed");
    return record;
  }

  /**
   * Whether a rotation that is not finished names the connection: it still owns that token, and
   * whatever no Pod uses of it is settled by the rotation, not removed under it.
   */
  holds(connectionId: string): boolean {
    return this.#records().some(
      (record) =>
        record.state !== "finished" &&
        (record.source.id === connectionId || record.candidate.id === connectionId),
    );
  }

  /**
   * Whether the connection is the one a full store's rotation replaces while its Pods are already
   * on the staged new token: no Pod may be bound to it until that token is promoted, because the
   * store has room for only one of the two and the promotion retires this one.
   */
  awaitsPromotion(connectionId: string): boolean {
    return this.#records().some(
      (record) =>
        record.source.id === connectionId &&
        this.#options.connections.read(record.candidate)?.staged === true &&
        this.#used(record.candidate.id),
    );
  }

  /** The rotations of an owner that can go on, by each connection they are about. */
  paused(ownerDigest: string): ReadonlyMap<string, GitHubPausedRotation> {
    const open = new Map<string, GitHubPausedRotation>();
    for (const record of this.#records()) {
      if (record.ownerDigest !== ownerDigest || record.state !== "paused") continue;
      const progress = {
        moved: count(record, "moved"),
        total: record.pods.length,
        operation: record.key,
      };
      open.set(record.source.id, progress);
      open.set(record.candidate.id, progress);
    }
    return open;
  }

  /**
   * Settles what earlier rotations left, except one a live process is running, in this runtime,
   * another one or another process on the same state: a rotation whose process stopped becomes a
   * paused one or is undone, and a finished one loses the token no Pod uses. Each is decided from
   * the Pods as they are stored. A listing with nothing to settle takes no write lease.
   */
  finishStarted(correlationId: string, steps: GitHubTokenRotationSteps): void {
    const open = this.#records().filter((record) => !live(record) && this.#unsettled(record));
    if (open.length === 0) return;
    this.#options.connections.withPodWriteLease(() => {
      for (const { key } of open) {
        // Read again under the lease: another process may have taken it up or settled it since.
        const current = this.#records().find((entry) => entry.key === key);
        if (current !== undefined && !live(current)) this.#recover(key, correlationId, steps);
      }
    });
  }

  #records(): readonly GitHubRotationRecord[] {
    return this.#options.records.list();
  }

  #record(key: string): GitHubRotationRecord {
    const record = this.#records().find((entry) => entry.key === key);
    // The record of a running rotation is only removed by that rotation.
    if (record === undefined) throw new GitHubConnectionCustodyError("changed");
    return record;
  }

  /**
   * Under the write lease: the record of a rotation this process runs. A rotation stays running,
   * and this process's, until the request that runs it wrote how it ended, so no other process can
   * take it up in between; anything else means it was taken up or settled elsewhere, and this
   * request writes nothing more of it.
   */
  #mine(key: string): GitHubRotationRecord {
    const record = this.#record(key);
    if (record.state !== "running" || record.owner?.pid !== currentProcessId())
      throw new GitHubConnectionCustodyError("storage-busy");
    return record;
  }

  /**
   * Under the write lease: stores the record in place of the one with its key. A running one names
   * this process as its owner; any other state names none.
   */
  #save(record: GitHubRotationRecord): void {
    // Only `#work` saves a running record, after it refused one another live process runs: the
    // rotation is this process's from then on. A recovery saves it paused or finished.
    const { owner: _owner, ...rest } = record;
    const stored: GitHubRotationRecord =
      record.state === "running" ? { ...rest, owner: { pid: currentProcessId() } } : rest;
    const others = this.#records().filter((entry) => entry.key !== record.key);
    this.#options.records.write([...others, stored]);
  }

  /** Under the write lease. */
  #drop(key: string): void {
    this.#options.records.write(this.#records().filter((entry) => entry.key !== key));
  }

  // Two rotations of one connection would each move some of its Pods to a token of their own. The
  // claim holds for every runtime of this process; the record's owner holds it across processes.
  async #leased<T>(sourceId: string, work: () => Promise<T>): Promise<T> {
    if (WORKING.has(sourceId)) throw new GitHubConnectionCustodyError("storage-busy");
    WORKING.add(sourceId);
    try {
      return await work();
    } finally {
      WORKING.delete(sourceId);
    }
  }

  #used(connectionId: string): boolean {
    const { active, removals } = this.#options.store.snapshot();
    return [...active, ...removals].some((pod) => pod.connection.id === connectionId);
  }

  /** Whether the connection is stored at exactly the generation this rotation owns. */
  #owned(identity: GitHubConnectionIdentity): boolean {
    return this.#options.connections.read(identity) !== undefined;
  }

  // The tokens of a finished rotation that no Pod uses and that are still stored: the new one when
  // no Pod is on it, the replaced one when no Pod is left on it, both when the Pods went
  // elsewhere. A connection stored under the same id at another generation holds a token saved
  // since and is not this rotation's. An open rotation keeps both of its tokens.
  #leftovers(record: GitHubRotationRecord): readonly GitHubConnectionIdentity[] {
    if (record.state !== "finished") return [];
    return [record.candidate, record.source].filter(
      (spare) => !this.#used(spare.id) && this.#owned(spare),
    );
  }

  // A full store's new token that Pods use while it is still staged: the request that moved them
  // stopped before it promoted it.
  #stagedInUse(record: GitHubRotationRecord): boolean {
    const { candidate } = record;
    return (
      record.state === "finished" &&
      this.#options.connections.read(candidate)?.staged === true &&
      this.#used(candidate.id)
    );
  }

  // An open rotation whose replaced connection holds a token saved since, or whose new token is
  // gone, can never go on: it would move Pods away from the newer token or onto none.
  #orphaned(record: GitHubRotationRecord): boolean {
    return !this.#owned(record.source) || !this.#owned(record.candidate);
  }

  // A paused rotation that has no Pod left to decide, because its Pods were removed or bound to
  // another connection meanwhile, is settled like one that cannot go on: no card would show it.
  #unsettled(record: GitHubRotationRecord): boolean {
    if (record.state === "running") return true;
    if (record.state === "paused")
      return this.#orphaned(record) || count(this.#reconciled(record), "pending") === 0;
    return this.#leftovers(record).length > 0 || this.#stagedInUse(record);
  }

  // Under the write lease: a full store's new token becomes an ordinary connection, and the
  // replaced one goes in the same write once no Pod is left on it. Custody keeps a token saved
  // under it since only while the store has room for it.
  #promote(
    record: GitHubRotationRecord,
    correlationId: string,
    steps: GitHubTokenRotationSteps,
  ): void {
    const { source, candidate } = record;
    const retiring = this.#used(source.id) ? undefined : source;
    if (this.#options.connections.promoteWithinPodWriteLease(candidate, retiring, correlationId))
      steps.connectionRetired();
  }

  // Under the write lease. False while a token that should go is still stored.
  #settle(
    record: GitHubRotationRecord,
    correlationId: string,
    steps: GitHubTokenRotationSteps,
  ): boolean {
    try {
      if (this.#stagedInUse(record)) this.#promote(record, correlationId, steps);
      const { connections } = this.#options;
      for (const spare of this.#leftovers(record)) {
        if (connections.retireWithinPodWriteLease(spare.id, correlationId))
          steps.connectionRetired();
      }
      return true;
    } catch (error) {
      reportCleanupFailure(steps, error);
      return false;
    }
  }

  // What the stored Pods say about the Pods a rotation has not decided yet. A Pod that is on the
  // new token moved, also when the process stopped before that was recorded. A Pod that is gone,
  // changed since it was admitted or is on another connection stays where it is for good.
  #reconciled(record: GitHubRotationRecord): GitHubRotationRecord {
    const { active } = this.#options.store.snapshot();
    const pods = record.pods.map((pod): GitHubRotationPod => {
      if (pod.outcome !== "pending") return pod;
      const current = active.find(({ id }) => id === pod.id);
      if (current?.connection.id === record.candidate.id) return { ...pod, outcome: "moved" };
      const untouched =
        current?.revision === pod.revision && current.connection.id === record.source.id;
      return untouched ? pod : { ...pod, outcome: "kept" };
    });
    return { ...record, pods };
  }

  // Under the write lease: a rotation whose process stopped, or one that can no longer go on. With
  // Pods on its token it is a paused rotation that can go on, or a finished one when it cannot.
  // Without, nothing of it is left but the token it stored, which goes together with the record.
  // A finished one only loses what no Pod uses.
  #recover(key: string, correlationId: string, steps: GitHubTokenRotationSteps): void {
    const stored = this.#record(key);
    // An undone attempt whose token could not be removed: it goes once its token is gone.
    if (stored.state === "finished" && count(stored, "pending") > 0) {
      this.#discard(stored, correlationId, steps);
      return;
    }
    const record = this.#reconciled(stored);
    if (record.state === "finished") {
      this.#settle(record, correlationId, steps);
      return;
    }
    if (count(record, "moved") === 0) this.#discard(record, correlationId, steps);
    else if (count(record, "pending") > 0 && !this.#orphaned(record))
      this.#save({ ...record, state: "paused" });
    else this.#conclude(record, correlationId, steps);
  }

  // Under the write lease: a stopped rotation with Pods on its token that has nothing left to do,
  // or cannot do it any more. The Pods it did not decide stay on the token they have.
  #conclude(
    record: GitHubRotationRecord,
    correlationId: string,
    steps: GitHubTokenRotationSteps,
  ): GitHubRotationRecord {
    const pods = record.pods.map((pod): GitHubRotationPod =>
      pod.outcome === "pending" ? { ...pod, outcome: "kept" } : pod,
    );
    const { proven: _proven, ...rest } = record;
    const finished = { ...rest, pods, state: "finished" as const };
    this.#save(finished);
    this.#settle(finished, correlationId, steps);
    return finished;
  }

  // Under the write lease: undoes a rotation no Pod took part in. Its token is removed, and the
  // record goes only when the token is gone, so a token is never left without a record.
  #discard(
    record: GitHubRotationRecord,
    correlationId: string,
    steps: GitHubTokenRotationSteps,
  ): void {
    const done = { ...record, state: "finished" as const };
    if (this.#settle(done, correlationId, steps)) this.#drop(record.key);
    else this.#save(done);
  }

  // A repeat of an attempt. A finished one is answered from its record and changes nothing. A
  // paused one goes on, and so does one whose process stopped.
  #continue(
    record: GitHubRotationRecord,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    if (record.state === "finished") return Promise.resolve(this.#answer(record));
    return this.#leased(record.source.id, () => this.#work(record.key, context, steps));
  }

  #admitted(context: OperationContext, sourceId: string): readonly GitHubStoredPod[] {
    return this.#options.store
      .read()
      .filter((pod) => pod.ownerDigest === context.ownerDigest && pod.connection.id === sourceId);
  }

  // Under the write lease: a paused rotation of the connection that no Pod took part in gives way
  // to a new attempt, which may come with another token. Its stored token goes with it.
  #yield(
    source: GitHubConnectionIdentity,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): void {
    for (const entry of this.#records()) {
      const idle = entry.state === "paused" && count(entry, "moved") === 0;
      const own = entry.ownerDigest === context.ownerDigest && entry.source.id === source.id;
      if (idle && own) this.#discard(entry, context.correlationId, steps);
    }
  }

  // Under the write lease, before a record is added. One open rotation per connection: a second
  // token for it would split its Pods. Finished records whose token is gone only serve repeats;
  // the oldest go once many records exist.
  #admit(record: GitHubRotationRecord): void {
    const touched = new Set([record.source.id, record.candidate.id]);
    const records = this.#records();
    // An open rotation, or a token of an earlier one that could not be removed yet: a further
    // token would only add to what is left over.
    const blocking = records.filter(
      (entry) => entry.state !== "finished" || this.#leftovers(entry).length > 0,
    );
    if (blocking.some((entry) => touched.has(entry.source.id) || touched.has(entry.candidate.id)))
      throw new GitHubConnectionCustodyError("storage-busy");
    // A record whose token could not be removed yet is the only thing that names that token.
    const spent = records.filter(
      (entry) =>
        entry.state === "finished" &&
        !this.#used(entry.candidate.id) &&
        this.#leftovers(entry).length === 0,
    );
    const excess = Math.max(0, records.length + 1 - RECORDS_BEFORE_PRUNING);
    const dropped = new Set(spent.slice(0, excess).map(({ key }) => key));
    const kept = records.filter((entry) => !dropped.has(entry.key));
    if (kept.length >= MAX_GITHUB_ROTATION_RECORDS)
      throw new GitHubConnectionCustodyError("storage-busy");
    this.#options.records.write([...kept, record]);
  }

  async #start(
    source: GitHubConnectionIdentity,
    token: unknown,
    key: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    const { connections, assertCurrent } = this.#options;
    const { correlationId, ownerDigest } = context;
    const replaced = connections.read(source);
    if (replaced === undefined) throw new GitHubConnectionCustodyError("changed");
    const admitted = this.#admitted(context, source.id);
    // No Pod uses this connection any more: there is nothing to move a new token to.
    if (admitted.length === 0)
      return { status: "finished", moved: 0, total: 0, unusedConnectionKept: false };
    const record: GitHubRotationRecord = {
      key,
      ownerDigest,
      source,
      candidate: { id: newGitHubConnectionId(), generation: FIRST_GENERATION },
      state: "running",
      // Whether the store is full is decided when the new token is stored.
      atomic: false,
      pods: admitted.map(({ id, revision }) => ({ id, revision, outcome: "pending" })),
      owner: { pid: currentProcessId() },
    };
    // Durable before the token is: a stop after this line leaves a record that names the token.
    connections.withPodWriteLease(() => {
      assertCurrent(context);
      this.#yield(source, context, steps);
      this.#admit(record);
    });
    try {
      // A Pod keeps the GitHub account it reads as. A token of another account with the same
      // repository access would silently change whose reviews and review queue a Chat sees, so
      // custody compares the account before it stores anything.
      const saved = await connections.custody.saveReplacement(
        replaced.view.baseUrl,
        token,
        context,
        {
          id: record.candidate.id,
          accountId: replaced.accountId,
          addressClass: replaced.addressClass,
        },
      );
      if (saved.status !== "saved") return this.#refused(record, saved, context, steps);
      steps.connectionStored();
      if (saved.staged) this.#stage(key, context);
      return await this.#work(key, context, steps);
    } catch (error) {
      this.#interrupted(key, correlationId, steps);
      throw error;
    }
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  // The store was full when the new token was stored, also when it filled while the token was
  // verified: the new token is staged as the one connection over, and the rotation moves every Pod
  // or none. No further connection can be added while the store is over.
  #stage(key: string, context: OperationContext): void {
    this.#options.connections.withPodWriteLease(() => {
      this.#options.assertCurrent(context);
      this.#save({ ...this.#mine(key), atomic: true });
    });
  }

  // The new token was refused before anything was stored: only the record goes.
  #refused(
    record: GitHubRotationRecord,
    refusal: Exclude<GitHubTokenRotationResponse, Settled>,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): GitHubTokenRotationResponse {
    this.#options.connections.withPodWriteLease(() => {
      this.#discard(record, context.correlationId, steps);
    });
    return refusal;
  }

  // Whatever stopped the rotation: with Pods on its token it stays as a paused one, without it
  // is undone. When even that fails, the record is still stored and the next listing settles it.
  #interrupted(key: string, correlationId: string, steps: GitHubTokenRotationSteps): void {
    try {
      this.#options.connections.withPodWriteLease(() => {
        const entry = this.#records().find((record) => record.key === key);
        // Another process took it up meanwhile: it is that process's to settle.
        if (entry !== undefined && !runningElsewhere(entry))
          this.#recover(key, correlationId, steps);
      });
    } catch (error) {
      reportCleanupFailure(steps, error);
    }
  }

  // Decides the Pods that are still pending, in steps, and answers what the rotation came to.
  async #work(
    key: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<Settled> {
    const { connections, store } = this.#options;
    const record = connections.withPodWriteLease(() => {
      this.#options.assertCurrent(context);
      const stored = this.#record(key);
      // Another process on the same state is waiting on GitHub for it: going on here would move
      // the same Pods twice and settle it under that process.
      if (runningElsewhere(stored)) throw new GitHubConnectionCustodyError("storage-busy");
      const current = this.#reconciled({ ...stored, state: "running" });
      this.#save(current);
      return current;
    });
    const waiting = new Set(
      record.pods.filter((pod) => pod.outcome === "pending").map(({ id }) => id),
    );
    const pending = store.read().filter((pod) => waiting.has(pod.id));
    const { proofs, ages, expired } = recordedProofs(record, pending, this.#now());
    const attempt = { key, context, steps, proofs, ages };
    const denial = record.atomic
      ? await this.#together(attempt, pending, expired)
      : await this.#steps(attempt, pending);
    return connections.withPodWriteLease(() => this.#finish(key, denial, context, steps));
  }

  // Under the write lease: a rotation with no Pod left to decide is finished, and what it came
  // to is recorded for good. One that paused keeps its Pods pending and both of its tokens.
  #finish(
    key: string,
    denial: GitHubConnectionFailure | undefined,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Settled {
    // The pause, or the end, is written once, by the request that runs the rotation.
    const record = this.#mine(key);
    const { refusal: _paused, proven: _proven, renewed: _renewed, ...decided } = record;
    const finished: GitHubRotationRecord = {
      ...decided,
      state: "finished",
      ...(denial === undefined ? {} : { refusal: denial }),
    };
    const result =
      count(record, "pending") === 0 ? finished : { ...record, state: "paused" as const };
    this.#save(result);
    const settled = this.#settle(result, context.correlationId, steps);
    // A finished rotation that moved no Pod leaves nothing but its record: the answer to a repeat.
    return this.#answer(result, !settled);
  }

  #answer(record: GitHubRotationRecord, kept = this.#leftovers(record).length > 0): Settled {
    return {
      status: record.state === "finished" ? "finished" : "paused",
      moved: count(record, "moved"),
      total: record.pods.length,
      ...(record.refusal === undefined ? {} : { refusal: record.refusal }),
      unusedConnectionKept: kept,
    };
  }

  // One step after the other: prove the repositories of the next Pods, move the Pods that
  // passed, go on. A refusal about the token or a rate limit ends or pauses the rotation there. The
  // reason the first Pod that had to stay names is returned.
  async #steps(
    attempt: Attempt,
    pending: readonly GitHubStoredPod[],
    denial?: GitHubConnectionFailure,
  ): Promise<GitHubConnectionFailure | undefined> {
    if (pending.length === 0) return denial;
    const proven = new Set(attempt.proofs.keys());
    const step = takeGitHubRotationStep(pending, proven, GITHUB_ROTATION_STEP_REPOSITORIES);
    const end = this.#commit(attempt, step, await this.#prove(attempt, step));
    if (end.ended) return denial ?? end.denial;
    return this.#steps(attempt, pending.slice(step.length), denial ?? end.denial);
  }

  // A full store: the repositories are proven in the same steps, and the Pods are written once,
  // all of them or none. A rate limit pauses the rotation with every Pod still pending. Every proof
  // must still stand when the Pods move: one that grew too old is asked again, once.
  async #together(
    attempt: Attempt,
    pending: readonly GitHubStoredPod[],
    expired: boolean,
  ): Promise<GitHubConnectionFailure | undefined> {
    if (expired && !this.#renew(attempt)) return this.#lapse(attempt);
    const failure = await this.#proveAll(attempt, pending);
    if (failure !== undefined) return this.#commit(attempt, [], failure).denial;
    if (this.#dropStale(attempt)) return this.#together(attempt, pending, true);
    return this.#commit(attempt, pending, undefined).denial;
  }

  // The repositories of the Pods that are not proven yet, step by step; each step's proofs are
  // kept with the record before the next step asks GitHub.
  async #proveAll(
    attempt: Attempt,
    unproven: readonly GitHubStoredPod[],
  ): Promise<GitHubConnectionFailure | undefined> {
    if (unproven.length === 0) return undefined;
    const proven = new Set(attempt.proofs.keys());
    const step = takeGitHubRotationStep(unproven, proven, GITHUB_ROTATION_STEP_REPOSITORIES);
    const failure = await this.#prove(attempt, step);
    if (failure !== undefined) return failure;
    this.#keepProofs(attempt);
    return this.#proveAll(attempt, unproven.slice(step.length));
  }

  // Drops the proofs that grew too old while the rest were proven; true when there was one.
  #dropStale(attempt: Attempt): boolean {
    const now = this.#now();
    const stale = [...attempt.ages]
      .filter(([, at]) => now - at > GITHUB_ROTATION_PROOF_LIFETIME_MS)
      .map(([id]) => id);
    for (const id of stale) {
      attempt.proofs.delete(id);
      attempt.ages.delete(id);
    }
    return stale.length > 0;
  }

  // Under no lease: records that this rotation asks GitHub again for proofs that grew too old.
  // False when it did so before.
  #renew(attempt: Attempt): boolean {
    return this.#options.connections.withPodWriteLease(() => {
      this.#options.assertCurrent(attempt.context);
      const record = this.#mine(attempt.key);
      if (record.renewed === true) return false;
      this.#save({ ...record, renewed: true });
      return true;
    });
  }

  // Under no lease: a full store's rotation whose proofs grew too old a second time cannot move
  // its Pods inside the time a proof stands for. Every Pod stays on its working token, and the
  // rotation ends for the reason it paused.
  #lapse(attempt: Attempt): GitHubConnectionFailure {
    return this.#options.connections.withPodWriteLease(() => {
      this.#options.assertCurrent(attempt.context);
      const record = this.#mine(attempt.key);
      const refusal = record.refusal ?? UNREACHABLE;
      const pods = record.pods.map((pod): GitHubRotationPod =>
        pod.outcome === "pending" ? { ...pod, outcome: "kept" } : pod,
      );
      this.#save({ ...record, pods, refusal });
      return refusal;
    });
  }

  // What a full store's rotation proved is kept with its record, batch by batch with the time each
  // was proven at, so a rotation a rate limit paused goes on after the last step it proved, not
  // from the first Pod, and never takes an old proof for a recent one. No Pod moves before every
  // one is proven, so nothing of it is published yet.
  #keepProofs(attempt: Attempt): void {
    const batches = new Map<number, number[]>();
    for (const [id, at] of attempt.ages) {
      const proof = attempt.proofs.get(id);
      if (proof === undefined || "status" in proof) continue;
      batches.set(at, [...(batches.get(at) ?? []), id]);
    }
    const ordered = [...batches];
    ordered.sort(([left], [right]) => left - right);
    const proven = ordered.map(([at, ids]) => {
      ids.sort((left, right) => left - right);
      return { at, ids };
    });
    this.#options.connections.withPodWriteLease(() => {
      this.#options.assertCurrent(attempt.context);
      this.#save({ ...this.#mine(attempt.key), proven });
    });
  }

  // Each distinct repository is asked once in a request, a bounded number at a time. A refusal
  // about the token or a rate limit is returned and ends the verification.
  async #prove(
    attempt: Attempt,
    step: readonly GitHubStoredPod[],
  ): Promise<GitHubConnectionFailure | undefined> {
    const { connections } = this.#options;
    const { context, proofs, ages } = attempt;
    const { candidate } = this.#record(attempt.key);
    const repositories = distinctRepositories(step).filter(({ id }) => !proofs.has(id));
    const probe = createGitHubRepositoryProbe(connections, candidate, {
      ...context,
      current: () => context.current() && connections.read(candidate) !== undefined,
    });
    // A proof is dated by when GitHub was asked, so its age is never understated.
    const at = this.#now();
    const fresh = await proveEachGitHubRepository(probe, repositories);
    if ("status" in fresh) return fresh;
    for (const [index, { id }] of repositories.entries()) {
      const proof = fresh[index];
      if (proof === undefined) continue;
      proofs.set(id, proof);
      ages.set(id, at);
    }
    return undefined;
  }

  // The Pods of a step as they are to be stored on the new token, what became of each, and the
  // reason the first one that has to stay names. A Pod that changed since it was admitted stays.
  #decided(
    record: GitHubRotationRecord,
    step: readonly GitHubStoredPod[],
    proofs: Proofs,
  ): {
    readonly moved: Map<string, GitHubStoredPod>;
    readonly kept: Set<string>;
    readonly denial?: GitHubConnectionFailure;
  } {
    const { next, store } = this.#options;
    const { active } = store.snapshot();
    const moved = new Map<string, GitHubStoredPod>();
    const kept = new Set<string>();
    let denial: GitHubConnectionFailure | undefined;
    for (const { id } of step) {
      const admitted = record.pods.find((pod) => pod.id === id);
      const current = active.find((pod) => pod.id === id);
      // A Pod that is gone or changed since it was admitted stays, with no reason to name.
      if (current === undefined || current.revision !== admitted?.revision) {
        kept.add(id);
        continue;
      }
      const repositories = provenRepositories(current, proofs);
      if ("status" in repositories) {
        kept.add(id);
        denial ??= repositories;
        continue;
      }
      moved.set(id, {
        ...current,
        connection: record.candidate,
        repositories,
        revision: next(current.revision),
        generation: next(current.generation),
      });
    }
    return denial === undefined ? { moved, kept } : { moved, kept, denial };
  }

  // Under the write lease: the verification of a step was refused as a whole. A refusal that
  // passes pauses the rotation. One about the new token itself, such as a revoked token, ends it:
  // every Pod still pending stays on its working token, so no rotation waits for good. Either way
  // the rotation stays running, and this process's, until `#finish` writes how it ended.
  #stopped(record: GitHubRotationRecord, failure: GitHubConnectionFailure): StepEnd {
    if (PAUSING.has(failure.reason)) {
      this.#save({ ...record, refusal: failure });
      return { ended: true };
    }
    const pods = record.pods.map((pod): GitHubRotationPod =>
      pod.outcome === "pending" ? { ...pod, outcome: "kept" } : pod,
    );
    this.#save({ ...record, pods });
    return { ended: true, denial: failure };
  }

  // Under the write lease: whether a Pod, active or being removed, would still use the replaced
  // connection once these Pods moved off it.
  #retained(record: GitHubRotationRecord, moved: ReadonlyMap<string, GitHubStoredPod>): boolean {
    const { active, removals } = this.#options.store.snapshot();
    return [...active, ...removals].some(
      (pod) => pod.connection.id === record.source.id && !moved.has(pod.id),
    );
  }

  // Under the write lease: the Pods of one step that passed move in one write, and the record
  // says what became of each Pod of the step. A step whose verification was refused as a whole
  // pauses the rotation and moves none. A full store moves all of its Pods or none.
  #commit(
    attempt: Attempt,
    step: readonly GitHubStoredPod[],
    failure: GitHubConnectionFailure | undefined,
  ): StepEnd {
    const { connections, assertCurrent } = this.#options;
    return connections.withPodWriteLease(() => {
      assertCurrent(attempt.context);
      const record = this.#mine(attempt.key);
      // Another token was saved under the replaced connection while this rotation was proving
      // repositories. Its Pods are that connection's now; moving them would end with the newer
      // token unused.
      if (!this.#owned(record.source)) throw new GitHubConnectionCustodyError("changed");
      if (failure !== undefined) return this.#stopped(record, failure);
      const decided = this.#decided(record, step, attempt.proofs);
      const none = this.#blocked(record, decided);
      this.#move(record, step, none ? new Map() : decided.moved, attempt);
      return decided.denial === undefined
        ? { ended: none }
        : { ended: none, denial: decided.denial };
    });
  }

  // Under the write lease: the new token was removed again meanwhile, or the store is full and a
  // Pod has to stay, or a Pod the rotation did not admit would keep the replaced token: the store
  // would stay over.
  #blocked(
    record: GitHubRotationRecord,
    decided: { readonly moved: ReadonlyMap<string, GitHubStoredPod>; readonly kept: Set<string> },
  ): boolean {
    if (!this.#owned(record.candidate)) return true;
    return record.atomic && (decided.kept.size > 0 || this.#retained(record, decided.moved));
  }

  // Under the write lease: the Pods move in one write, the record says what became of each Pod of
  // the step, and a full store's new token is promoted with the Pods it now serves while the
  // replaced one goes in the same write.
  #move(
    record: GitHubRotationRecord,
    step: readonly GitHubStoredPod[],
    moved: ReadonlyMap<string, GitHubStoredPod>,
    attempt: Attempt,
  ): void {
    const { store } = this.#options;
    if (moved.size > 0) {
      const snapshot = store.snapshot();
      store.write({ ...snapshot, active: snapshot.active.map((pod) => moved.get(pod.id) ?? pod) });
    }
    const ids = new Set(step.map(({ id }) => id));
    const outcome = (id: string): GitHubRotationPod["outcome"] =>
      moved.has(id) ? "moved" : "kept";
    const decided = {
      ...record,
      pods: record.pods.map((pod) =>
        ids.has(pod.id) ? { ...pod, outcome: outcome(pod.id) } : pod,
      ),
    };
    this.#save(decided);
    if (record.atomic && moved.size > 0)
      this.#promote(decided, attempt.context.correlationId, attempt.steps);
  }
}
