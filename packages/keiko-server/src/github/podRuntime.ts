import { randomUUID } from "node:crypto";
import {
  GitHubConnectionCustodyError,
  githubConnectionEndpoints,
} from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  githubRepositorySlug,
  type GitHubReadBinding,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  MAX_GITHUB_POD_REPOSITORIES,
  type GitHubConnectionIdentity,
  type GitHubPodAddRepositoryRequest,
  type GitHubPodCreateRequest,
  type GitHubPodSaveResponse,
  type GitHubPodSelection,
  type GitHubPodUpdateRequest,
  type GitHubPodView,
  type GitHubRepositoryLookupResponse,
  type GitHubRepositoryPageResponse,
  type GitHubTokenRotationResponse,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  DEFAULT_GITHUB_TEMPLATE_SOURCE,
  hasValidGitHubScope,
  isGitHubPodOwner,
} from "./podData.js";
import {
  createGitHubRepositoryProbe,
  listGitHubRepositoryCandidates,
  proveGitHubRepositories,
  proveGitHubRepository,
} from "./podRepositories.js";
import {
  createGitHubPodStore,
  MAX_GITHUB_PODS,
  type GitHubStoredPod,
  type LoadedPods,
} from "./podStore.js";
import { createGitHubRotationStore } from "./rotationStore.js";
import { GitHubTokenRotation, type GitHubTokenRotationSteps } from "./tokenRotation.js";
import type { GitHubConnectionRuntime } from "./wiring.js";

type Context = Parameters<GitHubConnectionRuntime["request"]>[2];
type OperationContext = Context & { readonly ownerDigest: string };

export class GitHubPodError extends Error {
  constructor(readonly code: "authorization-changed" | "changed" | "limit" | "invalid-scope") {
    super(`GitHub Pod operation failed (${code})`);
  }
}

export interface ResolvedGitHubPod {
  readonly pod: GitHubPodView;
  readonly binding: GitHubReadBinding;
}

/**
 * What a Pod removal reports while it runs under the write lease. Each step is called when it has
 * happened, so a failure of a later step cannot hide an earlier one.
 */
export interface GitHubPodRemovalSteps {
  /** Detach the Pod from its Chats; called before the Pod's row is dropped. */
  readonly detach: (podId: string) => void;
  /** The last Pod of a connection took its stored token along. */
  readonly connectionRetired: () => void;
  /** The Pod's row is gone. */
  readonly finished: () => void;
  /**
   * A started removal could not be finished while others had their turn. The first such failure
   * is thrown to the caller; every further one is reported here, so none is lost.
   */
  readonly failed: (error: unknown) => void;
}

function reportRemovalFailure(steps: GitHubPodRemovalSteps, error: unknown): void {
  steps.failed(error);
}

/** What a Pod update reports about the connection a new binding left without a Pod. */
export interface GitHubRebindSteps {
  /** The connection the Pod left took its stored token along. */
  readonly connectionRetired: () => void;
  /** Its token could not be removed; the update is saved all the same. */
  readonly cleanupFailed: (error: unknown) => void;
}

function reportCleanupFailure(steps: GitHubRebindSteps | undefined, error: unknown): void {
  steps?.cleanupFailed(error);
}

export interface GitHubPodRuntime {
  readonly list: (ownerDigest: string) => readonly GitHubPodView[];
  readonly get: (ownerDigest: string, podId: string) => GitHubPodView | undefined;
  readonly resolve: (
    ownerDigest: string,
    podId: string,
    generation: number,
  ) => ResolvedGitHubPod | undefined;
  readonly isCurrent: (ownerDigest: string, podId: string, generation: number) => boolean;
  readonly repositories: (
    connection: GitHubConnectionIdentity,
    page: number,
    context: Context,
  ) => Promise<GitHubRepositoryPageResponse>;
  /** Proves one repository named `owner/name` with the connection's token. */
  readonly findRepository: (
    connection: GitHubConnectionIdentity,
    repository: string,
    context: Context,
  ) => Promise<GitHubRepositoryLookupResponse>;
  readonly create: (
    request: GitHubPodCreateRequest,
    context: OperationContext,
  ) => Promise<GitHubPodSaveResponse>;
  readonly update: (
    podId: string,
    request: GitHubPodUpdateRequest,
    context: OperationContext,
    steps?: GitHubRebindSteps,
  ) => Promise<GitHubPodSaveResponse>;
  readonly addRepository: (
    podId: string,
    request: GitHubPodAddRepositoryRequest,
    context: OperationContext,
  ) => Promise<GitHubPodSaveResponse>;
  readonly remove: (
    podId: string,
    revision: number,
    context: OperationContext,
    steps: GitHubPodRemovalSteps,
  ) => void;
  /** Finishes removals an earlier request started, reporting each step as it happens. */
  readonly finishRemovals: (
    ownerDigest: string,
    correlationId: string,
    steps: GitHubPodRemovalSteps,
  ) => void;
  /**
   * Removes a connection only while no Pod names it, decided under the same lease as every Pod
   * write. A connection in use is kept, whoever asks.
   */
  readonly removeUnusedConnection: (
    identity: GitHubConnectionIdentity,
    context: Pick<OperationContext, "correlationId" | "current">,
  ) => "removed" | "in-use";
  /**
   * Replaces the token of every Pod of this owner on one connection. `key` names the attempt: a
   * repeat resumes it or returns its outcome and stores no second token.
   */
  readonly rotateToken: (
    source: GitHubConnectionIdentity,
    token: unknown,
    key: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ) => Promise<GitHubTokenRotationResponse>;
  /**
   * Goes on with the paused rotation that is about `connection`, its old or its new token. The
   * token it stored is used; none is sent again.
   */
  readonly resumeRotation: (
    connection: GitHubConnectionIdentity,
    operation: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ) => Promise<GitHubTokenRotationResponse>;
  /**
   * Ends the paused rotation `operation` about `connection` without the Pods it has not moved;
   * they keep their working token.
   */
  readonly endRotation: (
    connection: GitHubConnectionIdentity,
    operation: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ) => Promise<GitHubTokenRotationResponse>;
  /** Settles rotations an earlier request started and never finished. */
  readonly finishRotations: (correlationId: string, steps: GitHubTokenRotationSteps) => void;
  /**
   * Retires the connections Pods moved away from that an earlier request could not settle, each
   * once nothing uses it any more.
   */
  readonly finishRetirements: (correlationId: string, steps: GitHubRebindSteps) => void;
  readonly activityLog: GitHubConnectionRuntime["activityLog"];
}

interface RuntimeOptions {
  readonly configPath: string;
  readonly connections: GitHubConnectionRuntime;
  readonly now?: () => number;
}

function assertCurrent(context: OperationContext): void {
  if (context.signal.aborted || !isGitHubPodOwner(context.ownerDigest) || !context.current())
    throw new GitHubPodError("authorization-changed");
}

function nextGeneration(value: number): number {
  const next = value + 1;
  if (!Number.isSafeInteger(next)) throw new GitHubPodError("limit");
  return next;
}

function compareScope(left: GitHubStoredPod, right: GitHubStoredPod): boolean {
  const facts = (pod: GitHubStoredPod): string =>
    JSON.stringify([
      pod.connection.id,
      pod.connection.generation,
      pod.defaultRepositoryId,
      pod.templateSource.kind,
      pod.templateSource.directory ?? null,
      pod.templateSource.kind === "organization-repository"
        ? pod.templateSource.repositoryId
        : null,
      pod.repositories.map(({ id, owner, name }) => [id, owner.toLowerCase(), name.toLowerCase()]),
    ]);
  return facts(left) === facts(right);
}

class PodRuntime implements GitHubPodRuntime {
  readonly #options: RuntimeOptions;
  readonly #store: ReturnType<typeof createGitHubPodStore>;
  readonly #rotation: GitHubTokenRotation;
  readonly activityLog: GitHubPodRuntime["activityLog"];

  constructor(options: RuntimeOptions) {
    this.#options = options;
    this.#store = createGitHubPodStore(options.configPath);
    this.activityLog = options.connections.activityLog;
    this.#rotation = new GitHubTokenRotation({
      connections: options.connections,
      store: this.#store,
      records: createGitHubRotationStore(options.configPath),
      assertCurrent,
      next: nextGeneration,
    });
  }

  rotateToken(
    source: GitHubConnectionIdentity,
    token: unknown,
    key: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    return this.#rotation.rotate(source, token, key, context, steps);
  }

  resumeRotation(
    connection: GitHubConnectionIdentity,
    operation: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    return this.#rotation.resume(connection, operation, context, steps);
  }

  endRotation(
    connection: GitHubConnectionIdentity,
    operation: string,
    context: OperationContext,
    steps: GitHubTokenRotationSteps,
  ): Promise<GitHubTokenRotationResponse> {
    return this.#rotation.end(connection, operation, context, steps);
  }

  finishRotations(correlationId: string, steps: GitHubTokenRotationSteps): void {
    this.#rotation.finishStarted(correlationId, steps);
  }

  finishRetirements(correlationId: string, steps: GitHubRebindSteps): void {
    // Nothing to settle is the ordinary case and needs no write lease.
    if (this.#store.snapshot().retiring.length === 0) return;
    this.#options.connections.withPodWriteLease(() => {
      this.#settleRetiring(correlationId, steps);
    });
  }

  // A connection a Pod can use: stored at exactly this generation, not expired, not the new token
  // a replacement holds beside a full store until it moves every Pod, and not the token such a
  // replacement retires once its Pods are on the new one.
  #connection(identity: GitHubConnectionIdentity): ReturnType<GitHubConnectionRuntime["read"]> {
    const connection = this.#options.connections.read(identity);
    if (connection?.staged === true || this.#rotation.awaitsPromotion(identity.id))
      return undefined;
    const expiry = connection?.view.expiresAt;
    const now = this.#options.now ?? Date.now;
    return expiry === undefined || Date.parse(expiry) > now() ? connection : undefined;
  }

  #view({ ownerDigest: _, ...pod }: GitHubStoredPod): GitHubPodView {
    return { ...pod, connectionCurrent: this.#connection(pod.connection) !== undefined };
  }

  #find(ownerDigest: string, podId: string): GitHubStoredPod | undefined {
    return this.#store.read().find((pod) => pod.id === podId && pod.ownerDigest === ownerDigest);
  }

  list(ownerDigest: string): readonly GitHubPodView[] {
    if (!isGitHubPodOwner(ownerDigest)) return [];
    // A paused token replacement is shown on every Pod of the two connections it is about, so
    // the person can go on with it from any of them, also after a reload.
    const paused = this.#rotation.paused(ownerDigest);
    return this.#store
      .read()
      .filter((pod) => pod.ownerDigest === ownerDigest)
      .map((pod) => {
        const rotation = paused.get(pod.connection.id);
        return rotation === undefined ? this.#view(pod) : { ...this.#view(pod), rotation };
      });
  }

  get(ownerDigest: string, podId: string): GitHubPodView | undefined {
    const pod = this.#find(ownerDigest, podId);
    return pod === undefined ? undefined : this.#view(pod);
  }

  resolve(ownerDigest: string, podId: string, generation: number): ResolvedGitHubPod | undefined {
    const pod = this.#find(ownerDigest, podId);
    if (pod?.generation !== generation) return undefined;
    const connection = this.#connection(pod.connection);
    const endpoints = githubConnectionEndpoints(connection?.view.baseUrl);
    if (connection === undefined || endpoints === undefined) return undefined;
    return {
      pod: this.#view(pod),
      binding: {
        endpoints,
        scope: createGitHubRepositoryScope(pod.repositories, pod.defaultRepositoryId, generation),
        accountId: connection.accountId,
      },
    };
  }

  isCurrent(ownerDigest: string, podId: string, generation: number): boolean {
    const pod = this.#find(ownerDigest, podId);
    return pod?.generation === generation && this.#connection(pod.connection) !== undefined;
  }

  #probe(
    connection: GitHubConnectionIdentity,
    context: Context,
  ): ReturnType<typeof createGitHubRepositoryProbe> {
    return createGitHubRepositoryProbe(
      this.#options.connections,
      connection,
      this.#repositoryContext(connection, context),
    );
  }

  #repositoryContext(connection: GitHubConnectionIdentity, context: Context): Context {
    return {
      ...context,
      current: () => context.current() && this.#connection(connection) !== undefined,
    };
  }

  async repositories(
    connection: GitHubConnectionIdentity,
    page: number,
    context: Context,
  ): Promise<GitHubRepositoryPageResponse> {
    if (this.#connection(connection) === undefined)
      return { status: "failed", reason: "connection-changed" };
    const result = await listGitHubRepositoryCandidates(
      this.#options.connections,
      connection,
      context,
      page,
    );
    return context.current() ? result : { status: "failed", reason: "authorization-changed" };
  }

  async findRepository(
    connection: GitHubConnectionIdentity,
    repository: string,
    context: Context,
  ): Promise<GitHubRepositoryLookupResponse> {
    const slug = githubRepositorySlug(repository);
    if (slug === undefined) return { status: "failed", reason: "invalid-arguments" };
    if (this.#connection(connection) === undefined)
      return { status: "failed", reason: "connection-changed" };
    const proven = await proveGitHubRepository(this.#probe(connection, context), slug);
    if (!context.current()) return { status: "failed", reason: "authorization-changed" };
    if ("status" in proven) return proven;
    const { id, owner, name } = proven;
    return { status: "found", repository: { id, owner, name } };
  }

  #original(podId: string, revision: number, context: OperationContext): GitHubStoredPod {
    assertCurrent(context);
    const original = this.#find(context.ownerDigest, podId);
    if (original?.revision !== revision) throw new GitHubPodError("changed");
    return original;
  }

  #commit(
    context: OperationContext,
    record: GitHubStoredPod,
    original?: GitHubStoredPod,
    steps?: GitHubRebindSteps,
  ): GitHubPodSaveResponse {
    return this.#options.connections.withPodWriteLease(() => {
      assertCurrent(context);
      if (original !== undefined) this.#original(original.id, original.revision, context);
      // The active rows and the started removals come from one validated snapshot; an unreadable
      // file refuses the write instead of replacing it without its removal intents.
      const snapshot = this.#store.snapshot();
      const { active: pods, removals } = snapshot;
      // A removal that is still being finished holds its row: both count against the store's
      // bound, so a full store answers with the limit and not with a failed write.
      if (original === undefined && pods.length + removals.length >= MAX_GITHUB_PODS)
        throw new GitHubPodError("limit");
      const changesBinding = original?.generation !== record.generation;
      if (changesBinding && this.#connection(record.connection) === undefined)
        return { status: "failed", reason: "target-refused" };
      const left = leftConnection(original, record);
      // The connection a Pod moves away from is on record in the same write as the move, so it
      // is retired even when this request stops before it gets there.
      this.#store.write({
        ...snapshot,
        active: [...pods.filter(({ id }) => id !== record.id), record],
        ...(left === undefined ? {} : { retiring: withRetiring(snapshot.retiring, left) }),
      });
      if (left !== undefined) this.#settleRetiring(context.correlationId, steps);
      return { status: "saved", pod: this.#view(record) };
    });
  }

  /** Under the write lease: whether a Pod other than `except`, active or being removed, uses it. */
  #shared(connectionId: string, except?: string): boolean {
    const { active, removals } = this.#store.snapshot();
    return [...active, ...removals].some(
      (pod) => pod.id !== except && pod.connection.id === connectionId,
    );
  }

  // Under the write lease: every connection a Pod moved away from takes its stored token along
  // once no Pod uses it any more, as the last Pod's removal would. One that stays in use, one saved
  // again since and one a rotation still holds are kept, and their entries go. A token that cannot
  // be removed stays on record, and the next listing tries again.
  #settleRetiring(correlationId: string, steps: GitHubRebindSteps | undefined): void {
    const { retiring } = this.#store.snapshot();
    const remaining = retiring.filter((left) => !this.#retireLeft(left, correlationId, steps));
    if (remaining.length !== retiring.length)
      this.#store.write({ ...this.#store.snapshot(), retiring: remaining });
  }

  // Under the write lease: whether the connection a Pod left is settled. Only the exact generation
  // the Pod used goes; a token saved under that connection since stays. A token that cannot be
  // removed is reported and stays on record; the moved Pod is saved all the same.
  #retireLeft(
    left: GitHubConnectionIdentity,
    correlationId: string,
    steps: GitHubRebindSteps | undefined,
  ): boolean {
    try {
      // An expired token goes too: no Pod can use it again.
      if (this.#shared(left.id) || this.#options.connections.read(left) === undefined) return true;
      // A rotation that is not finished settles its own tokens, both of them, against the Pods.
      if (this.#rotation.holds(left.id)) return true;
      if (this.#options.connections.retireWithinPodWriteLease(left.id, correlationId))
        steps?.connectionRetired();
      return true;
    } catch (error) {
      reportCleanupFailure(steps, error);
      return false;
    }
  }

  async #selection(
    selection: GitHubPodSelection,
    context: OperationContext,
    prior: GitHubStoredPod["templateSource"] = DEFAULT_GITHUB_TEMPLATE_SOURCE,
  ): Promise<
    | Pick<
        GitHubStoredPod,
        "connection" | "repositories" | "defaultRepositoryId" | "templateSource"
      >
    | Extract<GitHubPodSaveResponse, { status: "failed" }>
  > {
    assertCurrent(context);
    const { connection, defaultRepositoryId } = selection;
    const templateSource = selection.templateSource ?? prior;
    if (!hasValidGitHubScope(selection.repositories, defaultRepositoryId, templateSource))
      throw new GitHubPodError("invalid-scope");
    // A connection no Pod can use is refused before GitHub is asked anything with it.
    if (this.#connection(connection) === undefined)
      return { status: "failed", reason: "target-refused" };
    const result = await proveGitHubRepositories(
      this.#probe(connection, context),
      selection.repositories,
    );
    assertCurrent(context);
    if ("status" in result) return result;
    const repositories = [...result].sort((a, b) => a.id - b.id);
    return { connection, repositories, defaultRepositoryId, templateSource };
  }

  async create(
    request: GitHubPodCreateRequest,
    context: OperationContext,
  ): Promise<GitHubPodSaveResponse> {
    const selection = await this.#selection(request, context);
    if ("status" in selection) return selection;
    return this.#commit(context, {
      ...selection,
      id: randomUUID(),
      ownerDigest: context.ownerDigest,
      displayName: request.displayName,
      generation: 1,
      revision: 1,
    });
  }

  async update(
    podId: string,
    request: GitHubPodUpdateRequest,
    context: OperationContext,
    steps?: GitHubRebindSteps,
  ): Promise<GitHubPodSaveResponse> {
    const original = this.#original(podId, request.expectedRevision, context);
    const selection =
      request.connection === undefined
        ? undefined
        : await this.#selection(request, context, original.templateSource);
    if (selection !== undefined && "status" in selection) return selection;
    const record = {
      ...original,
      ...selection,
      displayName: request.displayName ?? original.displayName,
    };
    const changed = !compareScope(original, record);
    if (!changed && record.displayName === original.displayName)
      return {
        status: "saved",
        pod: this.#view(this.#original(podId, request.expectedRevision, context)),
      };
    return this.#commit(
      context,
      {
        ...record,
        revision: nextGeneration(original.revision),
        generation: changed ? nextGeneration(original.generation) : original.generation,
      },
      original,
      steps,
    );
  }

  async addRepository(
    podId: string,
    request: GitHubPodAddRepositoryRequest,
    context: OperationContext,
  ): Promise<GitHubPodSaveResponse> {
    const original = this.#original(podId, request.expectedRevision, context);
    const slug = githubRepositorySlug(request.repository);
    if (slug === undefined) throw new GitHubPodError("invalid-scope");
    if (original.repositories.some(({ owner, name }) => `${owner}/${name}`.toLowerCase() === slug))
      return { status: "saved", pod: this.#view(original) };
    if (original.repositories.length >= MAX_GITHUB_POD_REPOSITORIES)
      throw new GitHubPodError("limit");
    const repository = await proveGitHubRepository(this.#probe(original.connection, context), slug);
    assertCurrent(context);
    if ("status" in repository) return repository;
    if (original.repositories.some(({ id }) => id === repository.id))
      throw new GitHubPodError("changed");
    const repositories = [...original.repositories, repository].sort((a, b) => a.id - b.id);
    return this.#commit(
      context,
      {
        ...original,
        repositories,
        revision: nextGeneration(original.revision),
        generation: nextGeneration(original.generation),
      },
      original,
    );
  }

  // Under the write lease: a connection has no page of its own, so the last Pod that used it takes
  // its stored token along. Another Pod on the same connection, also one whose own removal is
  // still pending, keeps it. The retirement is reported the moment it happened, so it is on record
  // even when a later step of the removal fails and only a replay finishes it.
  #retireIfUnused(removed: GitHubStoredPod, correlationId: string, retired: () => void): void {
    if (this.#shared(removed.connection.id, removed.id)) return;
    // Only the generation the Pod used goes: a token saved under that connection since is one
    // the Pod never used.
    if (this.#options.connections.read(removed.connection) === undefined) return;
    if (this.#options.connections.retireWithinPodWriteLease(removed.connection.id, correlationId))
      retired();
  }

  // The intent to remove is durable before the Chats are detached. A Pod whose removal was started
  // is no longer offered or resolved, and a removal that stopped half-way is finished by a retry
  // with the same revision or by `finishRemovals`, so a Pod never survives without its bindings.
  remove(
    podId: string,
    revision: number,
    context: OperationContext,
    steps: GitHubPodRemovalSteps,
  ): void {
    this.#options.connections.withPodWriteLease(() => {
      assertCurrent(context);
      const pending = (): GitHubStoredPod | undefined =>
        this.#store
          .removals()
          .find((pod) => pod.id === podId && pod.ownerDigest === context.ownerDigest);
      const started = pending();
      if (started === undefined) {
        this.#original(podId, revision, context);
        this.#store.startRemoval(podId);
      } else if (started.revision !== revision) throw new GitHubPodError("changed");
      const removed = started ?? pending();
      steps.detach(podId);
      if (removed !== undefined)
        this.#retireIfUnused(removed, context.correlationId, steps.connectionRetired);
      this.#store.finishRemoval(podId);
      steps.finished();
    });
  }

  finishRemovals(ownerDigest: string, correlationId: string, steps: GitHubPodRemovalSteps): void {
    if (!isGitHubPodOwner(ownerDigest)) return;
    const started = (): readonly GitHubStoredPod[] =>
      this.#store.removals().filter((pod) => pod.ownerDigest === ownerDigest);
    // Nothing to finish is the ordinary case and needs no write lease.
    if (started().length === 0) return;
    this.#options.connections.withPodWriteLease(() => {
      // One removal that cannot be finished does not hold the others back: each is tried. The
      // first failure is thrown once every other removal had its turn, and each further one is
      // reported as it happens.
      const failures: unknown[] = [];
      for (const pod of started()) {
        try {
          steps.detach(pod.id);
          this.#retireIfUnused(pod, correlationId, steps.connectionRetired);
          this.#store.finishRemoval(pod.id);
          steps.finished();
        } catch (error) {
          if (failures.length > 0) reportRemovalFailure(steps, error);
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
    });
  }

  removeUnusedConnection(
    identity: GitHubConnectionIdentity,
    context: Pick<OperationContext, "correlationId" | "current">,
  ): "removed" | "in-use" {
    return this.#options.connections.withPodWriteLease(() => {
      if (!context.current()) throw new GitHubConnectionCustodyError("authorization-changed");
      const { active, removals } = this.#store.snapshot();
      if ([...active, ...removals].some((pod) => pod.connection.id === identity.id))
        return "in-use";
      // A replacement's staged token is the replacement's to settle.
      const stored = this.#options.connections.read(identity);
      if (stored === undefined || stored.staged === true)
        throw new GitHubConnectionCustodyError("changed");
      this.#options.connections.retireWithinPodWriteLease(identity.id, context.correlationId);
      return "removed";
    });
  }
}

/** The connection an update moves a Pod away from, when it moves it to another one. */
function leftConnection(
  original: GitHubStoredPod | undefined,
  record: GitHubStoredPod,
): GitHubConnectionIdentity | undefined {
  return original !== undefined && original.connection.id !== record.connection.id
    ? original.connection
    : undefined;
}

// One entry per connection: the generation a Pod left last is the one to retire.
function withRetiring(
  retiring: LoadedPods["retiring"],
  left: GitHubConnectionIdentity,
): LoadedPods["retiring"] {
  return [...retiring.filter(({ id }) => id !== left.id), left].slice(-MAX_GITHUB_PODS);
}

export function createGitHubPodRuntime(options: RuntimeOptions): GitHubPodRuntime {
  return new PodRuntime(options);
}
