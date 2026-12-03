import {
  GitHubConnectionCustodyError,
  newGitHubConnectionId,
  type ConnectorCredentialRetirementJournal,
} from "@oscharko-dev/keiko-connectors";
import type {
  GitHubConnectionFailure,
  GitHubConnectionIdentity,
  GitHubPodRepository,
  GitHubRepositoryIdentity,
  GitHubTokenRotationResponse,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  createGitHubRepositoryProbe,
  proveEachGitHubRepository,
  type GitHubRepositoryProof,
} from "./podRepositories.js";
import type { GitHubPodStore, GitHubStoredPod } from "./podStore.js";
import type { GitHubConnectionRuntime } from "./wiring.js";

type Context = Parameters<GitHubConnectionRuntime["request"]>[2];
type OperationContext = Context & { readonly ownerDigest: string };
type Finished = Extract<GitHubTokenRotationResponse, { readonly status: "finished" }>;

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
  readonly journal: ConnectorCredentialRetirementJournal;
  /** Throws when the request, its session or its owner is no longer the one that started. */
  readonly assertCurrent: (context: OperationContext) => void;
  /** The next revision or generation of a Pod; throws at the numeric limit. */
  readonly next: (value: number) => number;
}

// The route owns the log: a stored token that could not be removed becomes a refused line of the
// connection operation and a diagnostic there.
function reportCleanupFailure(steps: GitHubTokenRotationSteps, error: unknown): void {
  steps.cleanupFailed(error);
}

const UUID = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const GENERATION = "[1-9][0-9]{0,5}";
const INTENT = new RegExp(
  String.raw`^(${UUID})\|(${UUID})\|(${GENERATION})\|(${UUID})\|(${GENERATION})$`,
  "u",
);
const KEY = new RegExp(`^${UUID}$`, "u");
const ID_PREFIX = "github:";
/**
 * Distinct repositories proven before the Pods they complete are moved. A rate limit then costs
 * the step it interrupts and not the steps before it.
 */
export const GITHUB_ROTATION_STEP_REPOSITORIES = 250;

/** A key names one attempt; it has the shape of a random UUID. */
export function isGitHubTokenRotationKey(value: unknown): value is string {
  return typeof value === "string" && KEY.test(value);
}

/**
 * The durable record of one started rotation: its key and the exact two connections it is about,
 * each with the generation the rotation owns. A connection stored under the same id at another
 * generation holds a token this rotation never knew, and is not its to move from or to remove.
 */
interface Intent {
  readonly entry: string;
  readonly key: string;
  readonly source: GitHubConnectionIdentity;
  readonly candidate: GitHubConnectionIdentity;
}

/** The generation a connection has when it is first stored. */
const FIRST_GENERATION = 1;
/** Records kept at most; a further rotation waits until one is settled. */
const RECORDS_MAX = 64;

export function isGitHubTokenRotationIntent(value: unknown): value is string {
  return typeof value === "string" && INTENT.test(value);
}

function intentOf(key: string, source: GitHubConnectionIdentity, candidateId: string): Intent {
  const part = ({ id, generation }: GitHubConnectionIdentity): string =>
    `${id.slice(ID_PREFIX.length)}|${String(generation)}`;
  const candidate = { id: candidateId, generation: FIRST_GENERATION };
  return { entry: `${key}|${part(source)}|${part(candidate)}`, key, source, candidate };
}

function decoded(entry: string): Intent | undefined {
  const [, key, source, sourceGeneration, candidate, candidateGeneration] =
    INTENT.exec(entry) ?? [];
  if (key === undefined || source === undefined || candidate === undefined) return undefined;
  return {
    entry,
    key,
    source: { id: ID_PREFIX + source, generation: Number(sourceGeneration) },
    candidate: { id: ID_PREFIX + candidate, generation: Number(candidateGeneration) },
  };
}

type Proofs = Map<number, GitHubRepositoryProof>;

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

interface Decision {
  /** Why a Pod stays on the previous token, when one does. */
  readonly refusal?: GitHubConnectionFailure;
  /** The refusal is about the token or a rate limit: nothing further is asked. */
  readonly ended: boolean;
}

interface Attempt {
  readonly intent: Intent;
  readonly context: OperationContext;
  readonly proofs: Proofs;
}

/**
 * Replaces the token of every Pod of one connection, owned by the server from the first stored
 * byte to the last. The new token becomes a connection of its own, so a Pod it cannot serve keeps
 * its working one. A record that names both connections is durable before the new token is
 * stored. The repositories of the Pods are proven once each under one bound and in steps; the
 * Pods a step completes move in a single write, so a rate limit costs the step it interrupts and
 * moves no Pod of it. Once Pods are on the new token, the record stays as the receipt of the
 * attempt: a repeat with its key goes on where it stopped, with the stored token, and is answered
 * from the Pods as they are stored. A rotation that stopped anywhere is settled the same way: a
 * token no Pod uses is removed, by a repeat of the request or by the next listing.
 */
export class GitHubTokenRotation {
  readonly #options: RotationOptions;
  /** The connections whose rotation is running in this process. */
  readonly #running = new Set<string>();

  constructor(options: RotationOptions) {
    this.#options = options;
  }

  async rotate(
    source: GitHubConnectionIdentity,
    token: unknown,
    key: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    this.#options.assertCurrent(context);
    // A repeat may come from a Pod that already moved: its card names the new connection. The
    // attempt this key names is then about the connection that token replaced.
    const subject = this.#replacedBy(source, key) ?? source;
    // Two rotations of one connection would each move some of its Pods to a token of their own.
    if (this.#running.has(subject.id)) throw new GitHubConnectionCustodyError("storage-busy");
    this.#running.add(subject.id);
    try {
      return await this.#run(subject, token, key, context, steps);
    } finally {
      this.#running.delete(subject.id);
    }
  }

  /** The connection whose token the attempt of this key replaced with `candidate`, if any. */
  #replacedBy(
    candidate: GitHubConnectionIdentity,
    key: string,
  ): GitHubConnectionIdentity | undefined {
    return this.#entries().find(
      (entry) =>
        entry.key === key &&
        entry.candidate.id === candidate.id &&
        entry.candidate.generation === candidate.generation,
    )?.source;
  }

  /**
   * Settles every rotation that left something to remove, except one running right now. Each is
   * decided from the Pods as they are stored, so it is safe to call at any time. A listing that
   * finds nothing to remove takes no write lease.
   */
  finishStarted(correlationId: string, steps: GitHubTokenRotationSteps): void {
    const open = this.#entries().filter(
      (entry) => !this.#running.has(entry.source.id) && this.#unsettled(entry),
    );
    if (open.length === 0) return;
    this.#options.connections.withPodWriteLease(() => {
      for (const entry of open) this.#settle(entry, correlationId, steps);
    });
  }

  #entries(): readonly Intent[] {
    return this.#options.journal.list().flatMap((entry) => decoded(entry) ?? []);
  }

  #used(connectionId: string): boolean {
    const { active, removals } = this.#options.store.snapshot();
    return [...active, ...removals].some((pod) => pod.connection.id === connectionId);
  }

  /** Whether the connection is stored at exactly the generation this rotation owns. */
  #owned(identity: GitHubConnectionIdentity): boolean {
    return this.#options.connections.read(identity) !== undefined;
  }

  // Whether an attempt left a stored token that no Pod uses: the new one when no Pod took it,
  // the replaced one when its Pods are all on the new one and it is still the token replaced.
  #unsettled(entry: Intent): boolean {
    if (!this.#used(entry.candidate.id)) return true;
    return !this.#used(entry.source.id) && this.#owned(entry.source);
  }

  // Under the write lease. A stored token no Pod uses is removed; one that cannot be removed is
  // reported and left for the next attempt, with its record.
  #retire(
    identity: GitHubConnectionIdentity,
    correlationId: string,
    steps: GitHubTokenRotationSteps,
  ): boolean {
    try {
      const { connections } = this.#options;
      // A connection stored under this id at another generation holds a token saved since. It
      // is not this rotation's to remove, and nothing of this rotation is left under the id.
      if (!this.#owned(identity)) return true;
      if (connections.retireWithinPodWriteLease(identity.id, correlationId))
        steps.connectionRetired();
      return true;
    } catch (error) {
      reportCleanupFailure(steps, error);
      return false;
    }
  }

  // Under the write lease: what the stored Pods say about an attempt. A new token no Pod took is
  // removed, and with it the record: nothing of the attempt is left, a repeat starts anew. Once
  // Pods are on the new token the record stays as the attempt's receipt, and the replaced token
  // goes when no Pod is left on it. A receipt lives as long as a Pod uses its token: when that
  // token is rotated or its Pods are removed, no Pod uses it and the receipt goes with it, so
  // there are never more receipts than stored tokens. False while a token that should go is
  // still stored.
  #settle(entry: Intent, correlationId: string, steps: GitHubTokenRotationSteps): boolean {
    if (this.#used(entry.candidate.id))
      return this.#used(entry.source.id) || this.#retire(entry.source, correlationId, steps);
    const gone = this.#retire(entry.candidate, correlationId, steps);
    if (gone) this.#options.journal.remove(entry.entry);
    return gone;
  }

  // This request holds the connection, so every record of it is from an attempt that is not
  // running. What those attempts left is settled first, and a new token none of its Pods took
  // must be gone before another one is stored. The record of this key, when Pods are on its
  // token, is the attempt to go on with.
  #resume(
    source: GitHubConnectionIdentity,
    key: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Intent | undefined {
    const entries = this.#entries();
    // A key names one attempt on one connection at one generation; it cannot be spent on another.
    const other = ({ id, generation }: GitHubConnectionIdentity): boolean =>
      id !== source.id || generation !== source.generation;
    if (entries.some((entry) => entry.key === key && other(entry.source)))
      throw new GitHubConnectionCustodyError("changed");
    const earlier = entries.filter((entry) => entry.source.id === source.id);
    if (earlier.length === 0) return undefined;
    const settled = this.#options.connections.withPodWriteLease(() =>
      earlier.map((entry) => this.#settle(entry, context.correlationId, steps)),
    );
    const adopted = earlier.map((entry) => this.#used(entry.candidate.id));
    if (earlier.some((_, index) => settled[index] !== true && adopted[index] !== true))
      throw new GitHubConnectionCustodyError("storage-busy");
    return earlier.find((entry, index) => entry.key === key && adopted[index] === true);
  }

  #pending(context: OperationContext, sourceId: string): readonly GitHubStoredPod[] {
    return this.#options.store
      .read()
      .filter((pod) => pod.ownerDigest === context.ownerDigest && pod.connection.id === sourceId);
  }

  async #run(
    source: GitHubConnectionIdentity,
    token: unknown,
    key: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    const { connections, journal, assertCurrent } = this.#options;
    const receipt = this.#resume(source, key, context, steps);
    this.finishStarted(context.correlationId, steps);
    // The attempt this key names already moved Pods: it goes on with the token it stored.
    if (receipt !== undefined) return this.#advance(receipt, context, steps);
    const replaced = connections.read(source);
    if (replaced === undefined) throw new GitHubConnectionCustodyError("changed");
    // No Pod uses this connection any more: there is nothing to move a new token to.
    if (this.#pending(context, source.id).length === 0)
      return { status: "finished", moved: 0, total: 0, unusedConnectionKept: false };
    if (this.#entries().length >= RECORDS_MAX)
      throw new GitHubConnectionCustodyError("storage-busy");
    const intent = intentOf(key, source, newGitHubConnectionId());
    // Durable before the token is: a stop after this line leaves a record that names the token.
    connections.withPodWriteLease(() => {
      assertCurrent(context);
      journal.add(intent.entry);
    });
    try {
      const { baseUrl } = replaced.view;
      const saved = await connections.custody.save(
        baseUrl,
        token,
        undefined,
        context,
        intent.candidate.id,
      );
      if (saved.status === "failed") {
        this.#abandon(intent, context.correlationId, steps);
        return saved;
      }
      steps.connectionStored();
      // A Pod keeps the GitHub account it reads as. A token of another account with the same
      // repository access would silently change whose reviews and review queue a Chat sees.
      if (connections.read(intent.candidate)?.accountId !== replaced.accountId) {
        this.#abandon(intent, context.correlationId, steps);
        return { status: "refused", reason: "different-account" };
      }
      return await this.#advance(intent, context, steps);
    } catch (error) {
      // Whatever stopped the rotation, a token it stored and no Pod took does not stay behind.
      this.#abandon(intent, context.correlationId, steps);
      throw error;
    }
  }

  #abandon(intent: Intent, correlationId: string, steps: GitHubTokenRotationSteps): void {
    try {
      this.#options.connections.withPodWriteLease(() => {
        this.#settle(intent, correlationId, steps);
      });
    } catch (error) {
      // The record is still stored, so the next listing or attempt settles it.
      reportCleanupFailure(steps, error);
    }
  }

  // Moves the Pods that are still on the replaced connection, step by step, and answers from the
  // Pods as they are stored afterwards. It serves a new attempt and the repeat of an earlier one.
  async #advance(
    intent: Intent,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<Finished> {
    const refusal = this.#owned(intent.candidate)
      ? await this.#steps(
          { intent, context, proofs: new Map() },
          this.#pending(context, intent.source.id),
        )
      : undefined;
    const settled = this.#options.connections.withPodWriteLease(() =>
      this.#settle(intent, context.correlationId, steps),
    );
    const mine = this.#options.store
      .read()
      .filter((pod) => pod.ownerDigest === context.ownerDigest);
    const moved = mine.filter((pod) => pod.connection.id === intent.candidate.id).length;
    const left = mine.filter((pod) => pod.connection.id === intent.source.id).length;
    return {
      status: "finished",
      moved,
      total: moved + left,
      ...(refusal === undefined ? {} : { refusal }),
      unusedConnectionKept: !settled,
    };
  }

  // One step after the other: prove the repositories of the next Pods, move the Pods that
  // passed, go on. A refusal about the token or a rate limit ends it there and is the reason
  // returned; otherwise the first Pod that had to stay names the reason.
  async #steps(
    attempt: Attempt,
    pending: readonly GitHubStoredPod[],
    refusal?: GitHubConnectionFailure,
  ): Promise<GitHubConnectionFailure | undefined> {
    if (pending.length === 0) return refusal;
    const proven = new Set(attempt.proofs.keys());
    const step = takeGitHubRotationStep(pending, proven, GITHUB_ROTATION_STEP_REPOSITORIES);
    const failure = await this.#prove(attempt, step);
    const decided = this.#commit(attempt, step, failure);
    if (decided.ended) return decided.refusal ?? refusal;
    return this.#steps(attempt, pending.slice(step.length), refusal ?? decided.refusal);
  }

  // Each distinct repository is asked once in a rotation, a bounded number at a time. A refusal
  // about the token or a rate limit is returned and ends the rotation's verification.
  async #prove(
    attempt: Attempt,
    step: readonly GitHubStoredPod[],
  ): Promise<GitHubConnectionFailure | undefined> {
    const { connections } = this.#options;
    const { context, proofs } = attempt;
    const { candidate } = attempt.intent;
    const repositories = distinctRepositories(step).filter(({ id }) => !proofs.has(id));
    const probe = createGitHubRepositoryProbe(connections, candidate, {
      ...context,
      current: () => context.current() && connections.read(candidate) !== undefined,
    });
    const fresh = await proveEachGitHubRepository(probe, repositories);
    if ("status" in fresh) return fresh;
    for (const [index, { id }] of repositories.entries()) {
      const proof = fresh[index];
      if (proof !== undefined) proofs.set(id, proof);
    }
    return undefined;
  }

  // The Pods of a step as they are to be stored on the new token, and the reason the first one
  // that has to stay names. A Pod that changed since the step was read is left as it is.
  #passed(
    attempt: Attempt,
    step: readonly GitHubStoredPod[],
    active: readonly GitHubStoredPod[],
  ): { readonly moved: Map<string, GitHubStoredPod>; readonly refusal?: GitHubConnectionFailure } {
    const { next } = this.#options;
    const moved = new Map<string, GitHubStoredPod>();
    let refusal: GitHubConnectionFailure | undefined;
    for (const original of step) {
      const current = active.find(({ id }) => id === original.id);
      if (current?.revision !== original.revision) continue;
      const repositories = provenRepositories(current, attempt.proofs);
      if ("status" in repositories) refusal ??= repositories;
      else
        moved.set(current.id, {
          ...current,
          connection: attempt.intent.candidate,
          repositories,
          revision: next(current.revision),
          generation: next(current.generation),
        });
    }
    return refusal === undefined ? { moved } : { moved, refusal };
  }

  // Under the write lease: the Pods of one step that passed move in one write, so a reader never
  // sees half of a step. A Pod that changed since the step was read is left as it is, and a step
  // whose verification was refused as a whole moves none.
  #commit(
    attempt: Attempt,
    step: readonly GitHubStoredPod[],
    failure: GitHubConnectionFailure | undefined,
  ): Decision {
    const { connections, store, assertCurrent } = this.#options;
    return connections.withPodWriteLease(() => {
      assertCurrent(attempt.context);
      const { source, candidate } = attempt.intent;
      // Another token was saved under the replaced connection while this rotation was proving
      // repositories. Its Pods are that connection's now; moving them would end with the newer
      // token unused.
      if (!this.#owned(source)) throw new GitHubConnectionCustodyError("changed");
      if (failure !== undefined) return { refusal: failure, ended: true };
      // The new token was removed again while its repositories were being proven.
      if (!this.#owned(candidate)) return { ended: true };
      const { active, removals } = store.snapshot();
      const { moved, refusal } = this.#passed(attempt, step, active);
      if (moved.size > 0)
        store.write(
          active.map((pod) => moved.get(pod.id) ?? pod),
          removals,
        );
      return refusal === undefined ? { ended: false } : { refusal, ended: false };
    });
  }
}
