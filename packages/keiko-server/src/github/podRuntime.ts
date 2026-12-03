import { randomUUID } from "node:crypto";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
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
  type GitHubRepositoryPageResponse,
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
import { createGitHubPodStore, MAX_GITHUB_PODS, type GitHubStoredPod } from "./podStore.js";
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
  readonly create: (
    request: GitHubPodCreateRequest,
    context: OperationContext,
  ) => Promise<GitHubPodSaveResponse>;
  readonly update: (
    podId: string,
    request: GitHubPodUpdateRequest,
    context: OperationContext,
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
    detach: () => void,
  ) => void;
  /** Finishes removals an earlier request started; returns how many it completed. */
  readonly finishRemovals: (ownerDigest: string, detach: (podId: string) => void) => number;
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
  readonly activityLog: GitHubPodRuntime["activityLog"];

  constructor(options: RuntimeOptions) {
    this.#options = options;
    this.#store = createGitHubPodStore(options.configPath);
    this.activityLog = options.connections.activityLog;
  }

  #connection(identity: GitHubConnectionIdentity): ReturnType<GitHubConnectionRuntime["read"]> {
    const connection = this.#options.connections.read(identity);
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
    return this.#store
      .read()
      .filter((pod) => pod.ownerDigest === ownerDigest)
      .map((pod) => this.#view(pod));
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
    const result = await listGitHubRepositoryCandidates(
      this.#options.connections,
      connection,
      context,
      page,
    );
    return context.current() ? result : { status: "failed", reason: "authorization-changed" };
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
  ): GitHubPodSaveResponse {
    return this.#options.connections.withPodWriteLease(() => {
      assertCurrent(context);
      if (original !== undefined) this.#original(original.id, original.revision, context);
      const pods = this.#store.read();
      if (original === undefined && pods.length >= MAX_GITHUB_PODS)
        throw new GitHubPodError("limit");
      const changesBinding = original?.generation !== record.generation;
      if (changesBinding && this.#connection(record.connection) === undefined)
        return { status: "failed", reason: "target-refused" };
      this.#store.write([...pods.filter(({ id }) => id !== record.id), record]);
      return { status: "saved", pod: this.#view(record) };
    });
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

  // The intent to remove is durable before the Chats are detached. A Pod whose removal was started
  // is no longer offered or resolved, and a removal that stopped half-way is finished by a retry
  // with the same revision or by `finishRemovals`, so a Pod never survives without its bindings.
  remove(podId: string, revision: number, context: OperationContext, detach: () => void): void {
    this.#options.connections.withPodWriteLease(() => {
      assertCurrent(context);
      const started = this.#store
        .removals()
        .find((pod) => pod.id === podId && pod.ownerDigest === context.ownerDigest);
      if (started === undefined) {
        this.#original(podId, revision, context);
        this.#store.startRemoval(podId);
      } else if (started.revision !== revision) throw new GitHubPodError("changed");
      detach();
      this.#store.finishRemoval(podId);
    });
  }

  finishRemovals(ownerDigest: string, detach: (podId: string) => void): number {
    if (!isGitHubPodOwner(ownerDigest)) return 0;
    return this.#options.connections.withPodWriteLease(() => {
      const started = this.#store.removals().filter((pod) => pod.ownerDigest === ownerDigest);
      for (const { id } of started) {
        detach(id);
        this.#store.finishRemoval(id);
      }
      return started.length;
    });
  }
}

export function createGitHubPodRuntime(options: RuntimeOptions): GitHubPodRuntime {
  return new PodRuntime(options);
}
