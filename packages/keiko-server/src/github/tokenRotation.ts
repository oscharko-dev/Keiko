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
const INTENT = new RegExp(String.raw`^(${UUID})\|(${UUID})\|(${UUID})$`, "u");
const KEY = new RegExp(`^${UUID}$`, "u");
const ID_PREFIX = "github:";
/** Outcomes of finished attempts kept for a repeat of the same request. */
const REMEMBERED_OUTCOMES = 64;

/** A key names one attempt; it has the shape of a random UUID. */
export function isGitHubTokenRotationKey(value: unknown): value is string {
  return typeof value === "string" && KEY.test(value);
}

/** The durable record of one started rotation: its key and the two connections it is about. */
interface Intent {
  readonly entry: string;
  readonly key: string;
  readonly source: string;
  readonly candidate: string;
}

export function isGitHubTokenRotationIntent(value: unknown): value is string {
  return typeof value === "string" && INTENT.test(value);
}

function intentOf(key: string, source: string, candidate: string): Intent {
  const bare = (id: string): string => id.slice(ID_PREFIX.length);
  return { entry: `${key}|${bare(source)}|${bare(candidate)}`, key, source, candidate };
}

function decoded(entry: string): Intent | undefined {
  const match = INTENT.exec(entry);
  const [, key, source, candidate] = match ?? [];
  if (key === undefined || source === undefined || candidate === undefined) return undefined;
  return { entry, key, source: ID_PREFIX + source, candidate: ID_PREFIX + candidate };
}

type Proofs = ReadonlyMap<number, GitHubRepositoryProof>;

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
  readonly pods: readonly GitHubStoredPod[];
  /** Why a Pod stays on the previous token, when one does. */
  readonly refusal?: GitHubConnectionFailure;
}

interface Attempt {
  readonly intent: Intent;
  readonly candidate: GitHubConnectionIdentity;
  readonly affected: readonly GitHubStoredPod[];
  readonly context: OperationContext;
  readonly steps: GitHubTokenRotationSteps;
}

/**
 * Replaces the token of every Pod of one connection, owned by the server from the first stored
 * byte to the last. The new token becomes a connection of its own, so a Pod it cannot serve keeps
 * its working one. An intent that names both connections is durable before the new token is
 * stored, the repositories of all Pods are proven once each under one bound, and the Pods that
 * passed move in a single write. A rotation that stopped anywhere is settled from what is really
 * stored: a token no Pod uses is removed, by a repeat of the request or by the next listing.
 */
export class GitHubTokenRotation {
  readonly #options: RotationOptions;
  /** The connections whose rotation is running in this process. */
  readonly #running = new Set<string>();
  readonly #outcomes = new Map<string, Finished>();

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
    const attempt = `${context.ownerDigest}|${source.id}|${key}`;
    const known = this.#outcomes.get(attempt);
    // The same attempt again, for instance after its reply was lost: its outcome, nothing new.
    if (known !== undefined) return known;
    // Two rotations of one connection would each move some of its Pods to a token of their own.
    if (this.#running.has(source.id)) throw new GitHubConnectionCustodyError("storage-busy");
    this.#running.add(source.id);
    try {
      const outcome = await this.#run(source, token, key, context, steps);
      // An outcome that left a token to remove is not kept: a repeat settles it and answers anew.
      if (outcome.status === "finished" && !outcome.unusedConnectionKept)
        this.#remember(attempt, outcome);
      return outcome;
    } finally {
      this.#running.delete(source.id);
    }
  }

  #remember(attempt: string, outcome: Finished): void {
    const [oldest] = this.#outcomes.keys();
    if (this.#outcomes.size >= REMEMBERED_OUTCOMES && oldest !== undefined)
      this.#outcomes.delete(oldest);
    this.#outcomes.set(attempt, outcome);
  }

  /**
   * Settles every rotation that started and never finished, except one running right now. Each
   * is decided from the Pods as they are stored, so it is safe to call at any time.
   */
  finishStarted(correlationId: string, steps: GitHubTokenRotationSteps): void {
    const stale = this.#intents().filter(({ source }) => !this.#running.has(source));
    if (stale.length === 0) return;
    this.#options.connections.withPodWriteLease(() => {
      for (const intent of stale) this.#settle(intent, correlationId, steps);
    });
  }

  #intents(): readonly Intent[] {
    return this.#options.journal.list().flatMap((entry) => decoded(entry) ?? []);
  }

  #used(connectionId: string): boolean {
    const { active, removals } = this.#options.store.snapshot();
    return [...active, ...removals].some((pod) => pod.connection.id === connectionId);
  }

  // Under the write lease. A stored token no Pod uses is removed; one that cannot be removed is
  // reported and left for the next attempt, with its intent.
  #retire(connectionId: string, correlationId: string, steps: GitHubTokenRotationSteps): boolean {
    try {
      const { connections } = this.#options;
      if (connections.retireWithinPodWriteLease(connectionId, correlationId))
        steps.connectionRetired();
      return true;
    } catch (error) {
      reportCleanupFailure(steps, error);
      return false;
    }
  }

  // Under the write lease: what the stored Pods say about a started rotation. A new token no Pod
  // took is removed. The replaced token goes once its Pods are all on the new one. The intent is
  // dropped only when nothing is left to remove.
  #settle(intent: Intent, correlationId: string, steps: GitHubTokenRotationSteps): boolean {
    const adopted = this.#used(intent.candidate);
    const obsolete = adopted ? intent.source : intent.candidate;
    const settled = this.#used(obsolete) || this.#retire(obsolete, correlationId, steps);
    if (settled) this.#options.journal.remove(intent.entry);
    return settled;
  }

  // This request holds the connection, so every record of it is from an attempt that stopped.
  // What those attempts left is settled first. When Pods are on the new token of the attempt
  // this key names, the attempt is answered from them and no second token is stored.
  #resume(
    source: GitHubConnectionIdentity,
    key: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Finished | undefined {
    const intents = this.#intents();
    // A key names one attempt on one connection; it cannot be spent on another.
    if (intents.some((intent) => intent.key === key && intent.source !== source.id))
      throw new GitHubConnectionCustodyError("changed");
    const stopped = intents.filter((intent) => intent.source === source.id);
    if (stopped.length === 0) return undefined;
    const settled = this.#options.connections.withPodWriteLease(() =>
      stopped.map((intent) => this.#settle(intent, context.correlationId, steps)),
    );
    const mine = this.#options.store
      .read()
      .filter((pod) => pod.ownerDigest === context.ownerDigest);
    const on = (id: string): number => mine.filter((pod) => pod.connection.id === id).length;
    for (const [index, intent] of stopped.entries()) {
      const moved = intent.key === key ? on(intent.candidate) : 0;
      if (moved > 0)
        return {
          status: "finished",
          moved,
          total: moved + on(source.id),
          unusedConnectionKept: settled[index] !== true,
        };
    }
    return undefined;
  }

  async #run(
    source: GitHubConnectionIdentity,
    token: unknown,
    key: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    const { connections, store, journal, assertCurrent } = this.#options;
    const resumed = this.#resume(source, key, context, steps);
    if (resumed !== undefined) return resumed;
    this.finishStarted(context.correlationId, steps);
    const replaced = connections.read(source);
    if (replaced === undefined) throw new GitHubConnectionCustodyError("changed");
    const affected = store
      .read()
      .filter((pod) => pod.ownerDigest === context.ownerDigest && pod.connection.id === source.id);
    // No Pod uses this connection any more: there is nothing to move a new token to.
    if (affected.length === 0)
      return { status: "finished", moved: 0, total: 0, unusedConnectionKept: false };
    const intent = intentOf(key, source.id, newGitHubConnectionId());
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
        intent.candidate,
      );
      if (saved.status === "failed") {
        this.#abandon(intent, context.correlationId, steps);
        return saved;
      }
      steps.connectionStored();
      const { id, generation } = saved.connection;
      const attempt = { intent, candidate: { id, generation }, affected, context, steps };
      return this.#commit(attempt, await this.#prove(attempt));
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
      // The intent is still stored, so the next listing or attempt settles it.
      reportCleanupFailure(steps, error);
    }
  }

  // One verification for the whole rotation: each distinct repository is asked once, a bounded
  // number at a time, and a refusal about the token or a rate limit ends it for every Pod.
  async #prove(attempt: Attempt): Promise<GitHubConnectionFailure | Proofs> {
    const { connections } = this.#options;
    const { candidate, affected, context } = attempt;
    const repositories = distinctRepositories(affected);
    const probe = createGitHubRepositoryProbe(connections, candidate, {
      ...context,
      current: () => context.current() && connections.read(candidate) !== undefined,
    });
    const proofs = await proveEachGitHubRepository(probe, repositories);
    if ("status" in proofs) return proofs;
    const byRepository = new Map<number, GitHubRepositoryProof>();
    for (const [index, { id }] of repositories.entries()) {
      const proof = proofs[index];
      if (proof !== undefined) byRepository.set(id, proof);
    }
    return byRepository;
  }

  // The Pods that passed move in one write, so a reader never sees half of a rotation. A Pod that
  // changed since the rotation started is left as it is.
  #moved(
    attempt: Attempt,
    proofs: GitHubConnectionFailure | Proofs,
    active: readonly GitHubStoredPod[],
  ): Decision {
    const { next, connections } = this.#options;
    // A refusal about the token or a rate limit moves no Pod, and neither does a new token that
    // was removed again while its repositories were being proven.
    if ("status" in proofs) return { pods: [], refusal: proofs };
    if (connections.read(attempt.candidate) === undefined) return { pods: [] };
    const pods: GitHubStoredPod[] = [];
    let refusal: GitHubConnectionFailure | undefined;
    for (const original of attempt.affected) {
      const current = active.find(({ id }) => id === original.id);
      if (current?.revision !== original.revision) continue;
      const repositories = provenRepositories(current, proofs);
      if ("status" in repositories) {
        refusal ??= repositories;
        continue;
      }
      pods.push({
        ...current,
        connection: attempt.candidate,
        repositories,
        revision: next(current.revision),
        generation: next(current.generation),
      });
    }
    return refusal === undefined ? { pods } : { pods, refusal };
  }

  #commit(attempt: Attempt, proofs: GitHubConnectionFailure | Proofs): Finished {
    const { connections, store, assertCurrent } = this.#options;
    const { intent, affected, context, steps } = attempt;
    return connections.withPodWriteLease(() => {
      assertCurrent(context);
      // One snapshot decides which Pods move and is the one the write replaces.
      const { active, removals } = store.snapshot();
      const { pods, refusal } = this.#moved(attempt, proofs, active);
      if (pods.length > 0) {
        const moved = new Map(pods.map((pod) => [pod.id, pod] as const));
        store.write(
          active.map((pod) => moved.get(pod.id) ?? pod),
          removals,
        );
      }
      const settled = this.#settle(intent, context.correlationId, steps);
      return {
        status: "finished",
        moved: pods.length,
        total: affected.length,
        ...(refusal === undefined ? {} : { refusal }),
        unusedConnectionKept: !settled,
      };
    });
  }
}
