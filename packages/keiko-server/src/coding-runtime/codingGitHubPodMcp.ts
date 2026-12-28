import {
  recordEverydayGitHubWrite,
  recordGitHubReviewAudit,
} from "@oscharko-dev/keiko-connector-runtime";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { bindPodRelayLifetime, createPodRelayDisposer } from "./connector-pod-relay.js";
import {
  createGitHubReadProvider,
  GITHUB_REVIEW_WORKFLOW,
  GITHUB_RESOLVE_THREAD,
  githubPodReadOperations,
  type GitHubReadProviderOptions,
  type GitHubTemplateSourceOptions,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type {
  ExternalMcpConnection,
  ManagedMcpInvocationContext,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  createManagedMcpHost,
  createMcpRelayEndpoint,
  ManagedMcpError,
  noEffectError,
} from "@oscharko-dev/keiko-mcp";
import { localConnectorPodOwnerDigest } from "../connector-pod-lifecycle.js";
import { recordGitHubPodBinding } from "../github/podActivity.js";
import type { GitHubPodRuntime, ResolvedGitHubPod } from "../github/podRuntime.js";
import { recordGitHubRead } from "../github/readActivity.js";
import { gitHubTemplateOptions, recordGitHubReviewFacts } from "../github/reviewActivity.js";
import type { GitHubConnectionRuntime } from "../github/wiring.js";
import { recordMcpRelay } from "../mcp/mcpCredentialRelay.js";
import type { UiStore } from "../store/types.js";
import {
  keepBasePrewarm,
  type CodingJiraConnections,
  type CodingJiraRunAuthority,
} from "./codingJiraPodMcp.js";
import type { CodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import {
  createCodingGitHubReviews,
  type CodingGitHubManagedContext,
  type CodingGitHubReviewAdmission,
} from "./codingGitHubReviews.js";

import {
  bindGitHubNativeCall,
  CODING_GITHUB_SERVER_NAME,
  gitHubNativeCallIdentity,
} from "./codingGitHubNativeCall.js";

export { CODING_GITHUB_SERVER_NAME };

export interface CodingGitHubPodBinding {
  readonly podId: string;
  readonly podGeneration: number;
  readonly connectionId: string;
  readonly connectionGeneration: number;
}

interface Deps {
  readonly serverPrincipal?: (() => string | undefined) | undefined;
  readonly githubPods?: GitHubPodRuntime | undefined;
  readonly githubConnections?: GitHubConnectionRuntime | undefined;
  readonly store?: UiStore | undefined;
  readonly codingRuntimeSnapshotStore?: CodingRuntimeSnapshotStore | undefined;
}

export type CodingGitHubRunAuthority = Pick<
  CodingJiraRunAuthority,
  "runId" | "signal" | "currentScopes" | "currentInputAuthority"
>;
type Host = ReturnType<typeof createManagedMcpHost<CodingGitHubManagedContext>>;
type Reviews = ReturnType<typeof createCodingGitHubReviews>;
type Endpoint = ReturnType<typeof createMcpRelayEndpoint>;

interface Entry {
  readonly binding: CodingGitHubPodBinding;
  readonly lifetime: AbortController;
  readonly host: Host;
  readonly endpoint: Endpoint;
  readonly reviews: Reviews | undefined;
}

type CodingGitHubBindOutcome =
  "completed" | "unsupported-runtime" | "pod-unavailable" | "confirmation-unconfirmed";

export interface CodingGitHubPods {
  readonly attach: (deps: Deps) => void;
  readonly resolve: (podId: string) => CodingGitHubPodBinding | undefined;
  readonly recordBind: (runId: string, result: CodingGitHubBindOutcome) => void;
  readonly connections: (
    base: CodingJiraConnections | undefined,
    binding: CodingGitHubPodBinding,
    authority: CodingGitHubRunAuthority,
  ) => CodingJiraConnections;
  readonly reviewAdmission?: (
    binding: CodingGitHubPodBinding,
    authority: CodingGitHubRunAuthority,
  ) => CodingGitHubReviewAdmission;
  readonly closeRun: (runId: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

const MAX_LIVE_PODS = 32;
const TOOLS = Object.freeze(
  Object.fromEntries([
    ...githubPodReadOperations().map(({ tool }) => [tool, "read" as const] as const),
    [GITHUB_RESOLVE_THREAD.name, GITHUB_RESOLVE_THREAD.risk] as const,
    ...GITHUB_REVIEW_WORKFLOW.map(({ name, risk }) => [name, risk] as const),
    ["github.review-templates", "read"] as const,
    ["github.review-summary", "read"] as const,
    ["github.review-audit", "read"] as const,
  ]),
);

export function codingGitHubServerDefinition(binding: CodingGitHubPodBinding): McpServerDefinition {
  return {
    name: CODING_GITHUB_SERVER_NAME,
    description: undefined,
    enabled: true,
    credentialGeneration: `${String(binding.podGeneration)}.${String(binding.connectionGeneration)}`,
    transport: { kind: "remote", url: `https://github-pod.invalid/pods/${binding.podId}` },
    tools: TOOLS,
  };
}

function denied(): ManagedMcpError {
  return new ManagedMcpError("not-admitted");
}

function scopesCurrent(
  authority: CodingGitHubRunAuthority,
  correlationId: string,
  phase: "discovery" | "effect",
): boolean {
  return (
    authority.runId === correlationId &&
    authority.signal?.aborted !== true &&
    authority.currentScopes(phase)?.includes("source-control.read") === true
  );
}

function sameBinding(left: CodingGitHubPodBinding, right: CodingGitHubPodBinding): boolean {
  return (
    left.podId === right.podId &&
    left.podGeneration === right.podGeneration &&
    left.connectionId === right.connectionId &&
    left.connectionGeneration === right.connectionGeneration
  );
}

function nativeTools(host: Host): ExternalMcpConnection["tools"] {
  return host.catalog().map(({ name, descriptor }) => ({
    name,
    description: descriptor.description,
    inputSchema: descriptor.inputSchema,
    outputSchema: descriptor.resultSchema,
  }));
}

function nativeConnection(
  host: Host,
  reviews: Reviews | undefined,
  current: (context: ManagedMcpInvocationContext) => ResolvedGitHubPod | undefined,
  signal: AbortSignal,
): ExternalMcpConnection {
  return {
    localProvider: "github",
    signal,
    get tools(): ExternalMcpConnection["tools"] {
      return nativeTools(host);
    },
    call: async (name, args, context): ReturnType<ExternalMcpConnection["call"]> => {
      if (current(context) === undefined) throw noEffectError("not-admitted");
      const identity =
        "githubNativeCall" in context
          ? gitHubNativeCallIdentity(context.githubNativeCall)
          : undefined;
      const githubWrite =
        TOOLS[name] === "write" ? reviews?.consume(name, args, identity) : undefined;
      if (TOOLS[name] === "write" && githubWrite === undefined) throw noEffectError("not-admitted");
      return githubCall(
        host,
        name,
        args,
        { ...context, ...(githubWrite === undefined ? {} : { githubWrite }) },
        current,
      );
    },
    close: () => host.close(),
  };
}

async function githubCall(
  host: Host,
  name: string,
  args: Parameters<Host["call"]>[1],
  context: CodingGitHubManagedContext,
  current: (context: ManagedMcpInvocationContext) => ResolvedGitHubPod | undefined,
): Promise<Awaited<ReturnType<ExternalMcpConnection["call"]>>> {
  try {
    const result = await host.call(name, args, context);
    if (current(context) === undefined) throw denied();
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  } catch (error) {
    if (
      !(error instanceof ManagedMcpError) ||
      error.structuredResult === undefined ||
      current(context) === undefined
    )
      throw error;
    const result = error.structuredResult;
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    };
  }
}

class CodingGitHubPodService implements CodingGitHubPods {
  readonly #log: ServerLogSink | undefined;
  readonly #runs = new Map<string, Entry>();
  readonly #dispose = createPodRelayDisposer(async (entry: Entry): Promise<void> => {
    try {
      await entry.endpoint.close();
    } finally {
      await entry.host.close();
    }
  });
  readonly #bound = new Set<string>();
  #deps: Deps | undefined;
  #closed = false;

  constructor(log: ServerLogSink | undefined) {
    this.#log = log;
  }

  attach(deps: Deps): void {
    this.#deps = deps;
  }

  resolve(podId: string): CodingGitHubPodBinding | undefined {
    const deps = this.#deps;
    if (this.#closed || deps?.githubConnections === undefined) return undefined;
    const owner = localConnectorPodOwnerDigest(deps);
    if (owner === undefined) return undefined;
    const pod = deps.githubPods?.get(owner, podId);
    if (pod?.connectionCurrent !== true) return undefined;
    return {
      podId: pod.id,
      podGeneration: pod.generation,
      connectionId: pod.connection.id,
      connectionGeneration: pod.connection.generation,
    };
  }

  #current(binding: CodingGitHubPodBinding): ResolvedGitHubPod | undefined {
    const deps = this.#deps;
    if (deps === undefined || this.#closed) return undefined;
    const owner = localConnectorPodOwnerDigest(deps);
    if (owner === undefined) return undefined;
    const resolved = deps.githubPods?.resolve(owner, binding.podId, binding.podGeneration);
    const connection = resolved?.pod.connection;
    return connection?.id === binding.connectionId &&
      connection.generation === binding.connectionGeneration
      ? resolved
      : undefined;
  }

  recordBind(runId: string, result: CodingGitHubBindOutcome): void {
    const completed = result === "completed";
    if (completed) {
      if (this.#bound.has(runId)) return;
      this.#bound.add(runId);
    }
    recordGitHubPodBinding(
      this.#log,
      runId,
      "bind",
      completed ? "completed" : "refused",
      completed ? undefined : result,
    );
  }

  connections(
    base: CodingJiraConnections | undefined,
    binding: CodingGitHubPodBinding,
    authority: CodingGitHubRunAuthority,
  ): CodingJiraConnections {
    // Once the relay observes a run's generation, a later close cannot re-open that generation.
    let entry: Entry | undefined;
    const runEntry = (): Entry => (entry ??= this.#entry(binding, authority));
    return keepBasePrewarm(base, CODING_GITHUB_SERVER_NAME, {
      generation: (server, correlationId): AbortSignal => {
        if (server.name !== CODING_GITHUB_SERVER_NAME)
          return base?.generation(server, correlationId) ?? AbortSignal.abort();
        if (
          !scopesCurrent(authority, correlationId, "discovery") ||
          this.#current(binding) === undefined
        )
          return AbortSignal.abort();
        return runEntry().lifetime.signal;
      },
      serve: (name, request, context, checkCatalog): Promise<Response> => {
        if (name === CODING_GITHUB_SERVER_NAME)
          return this.#serve(binding, authority, runEntry, request, context);
        if (base === undefined) return Promise.reject(denied());
        return base.serve(name, request, context, checkCatalog);
      },
    });
  }

  reviewAdmission(
    binding: CodingGitHubPodBinding,
    authority: CodingGitHubRunAuthority,
  ): CodingGitHubReviewAdmission {
    const reviews = (): Reviews | undefined => {
      if (
        authority.currentScopes("effect")?.includes("source-control.write") !== true ||
        this.#current(binding) === undefined
      )
        return undefined;
      return this.#entry(binding, authority).reviews;
    };
    return {
      previewThread: (args) => reviews()?.previewThread(args),
      describeThread: (args, signal) =>
        reviews()?.describeThread(args, signal) ?? Promise.resolve(undefined),
      preview: (tool, args, signal) =>
        reviews()?.preview(tool, args, signal) ??
        Promise.resolve({ reason: "confirmation-required" }),
      authorize: (request) => reviews()?.authorize(request) === true,
    };
  }

  async #serve(
    binding: CodingGitHubPodBinding,
    authority: CodingGitHubRunAuthority,
    runEntry: () => Entry,
    request: Request,
    context: ManagedMcpInvocationContext,
  ): Promise<Response> {
    const beforeEffect = (): boolean =>
      context.beforeEffect() &&
      scopesCurrent(authority, context.correlationId, "discovery") &&
      this.#current(binding) !== undefined;
    if (!beforeEffect()) throw denied();
    const entry = runEntry();
    await entry.host.admit(context.correlationId);
    const nativeCall = await bindGitHubNativeCall(request, () => {
      recordMcpRelay(this.#log, context.correlationId, {
        action: "request",
        method: "POST",
        outcome: "refused",
        reason: "invalid-json",
      });
    });
    const invocation: CodingGitHubManagedContext = {
      ...context,
      ...(nativeCall.identity === undefined ? {} : { githubNativeCall: nativeCall.identity }),
      signal: AbortSignal.any([context.signal, entry.lifetime.signal]),
      beforeEffect,
    };
    return entry.endpoint.fetch(nativeCall.request, invocation);
  }

  #entry(binding: CodingGitHubPodBinding, authority: CodingGitHubRunAuthority): Entry {
    const existing = this.#runs.get(authority.runId);
    if (existing !== undefined) {
      if (!sameBinding(existing.binding, binding) || existing.lifetime.signal.aborted)
        throw denied();
      return existing;
    }
    if (this.#closed || authority.signal?.aborted || this.#runs.size >= MAX_LIVE_PODS)
      throw denied();
    const dependencies = this.#deps?.githubConnections;
    if (dependencies === undefined) throw denied();
    const entry = this.#open(binding, authority, dependencies);
    this.#runs.set(authority.runId, entry);
    return entry;
  }

  #open(
    binding: CodingGitHubPodBinding,
    authority: CodingGitHubRunAuthority,
    dependencies: GitHubConnectionRuntime,
  ): Entry {
    const lifetime = bindPodRelayLifetime(authority.signal);
    const current = (context: ManagedMcpInvocationContext): ResolvedGitHubPod | undefined => {
      if (
        lifetime.signal.aborted ||
        context.signal.aborted ||
        !context.beforeEffect() ||
        !scopesCurrent(authority, context.correlationId, "effect")
      )
        return undefined;
      return this.#current(binding);
    };
    const store = this.#deps?.store;
    const reviews =
      store === undefined
        ? undefined
        : createCodingGitHubReviews({
            store,
            snapshots: this.#deps?.codingRuntimeSnapshotStore,
            binding,
            authority,
            transport: dependencies,
            current: () => (lifetime.signal.aborted ? undefined : this.#current(binding)?.binding),
          });
    const host = this.#host(binding, dependencies, current, reviews, lifetime);
    const endpoint = createMcpRelayEndpoint(
      nativeConnection(host, reviews, current, lifetime.signal),
      TOOLS,
    );
    return { binding, lifetime, host, endpoint, reviews };
  }

  #host(
    binding: CodingGitHubPodBinding,
    dependencies: GitHubConnectionRuntime,
    current: (context: ManagedMcpInvocationContext) => ResolvedGitHubPod | undefined,
    reviews: Reviews | undefined,
    lifetime: AbortController,
  ): Host {
    const log = this.#log ?? dependencies.activityLog;
    return createManagedMcpHost<CodingGitHubManagedContext>({
      providers: [
        createGitHubReadProvider({
          reserveSearch: dependencies.reserveSearch,
          binding: (context) => current(context)?.binding,
          maxTextBytes: () => 12_000,
          ...(reviews === undefined
            ? {}
            : { writeSurface: "resolve-thread" as const, everydayWrite: reviews.resolveThread }),
          ...this.#reviewTools(reviews, current, log, lifetime),
          request: (_binding, operation, context) =>
            dependencies.request(
              { id: binding.connectionId, generation: binding.connectionGeneration },
              operation,
              {
                correlationId: context.correlationId,
                signal: context.signal,
                current: () => current(context) !== undefined,
              },
            ),
          activity: {
            recordWrite: (id, tool, outcome, reason, otherGitHub): void => {
              recordEverydayGitHubWrite(log, id, tool, outcome, reason, otherGitHub);
            },
            recordRead: (correlationId, operation, observation): void => {
              recordGitHubRead(log, correlationId, operation, observation);
            },
          },
        }),
      ],
      log,
    });
  }

  #reviewTools(
    reviews: Reviews | undefined,
    current: (context: ManagedMcpInvocationContext) => ResolvedGitHubPod | undefined,
    log: ServerLogSink,
    lifetime: AbortController,
  ): Pick<
    GitHubReadProviderOptions<CodingGitHubManagedContext>,
    | "reviewSnapshotOwner"
    | "recordReviewFacts"
    | "recordReviewAudit"
    | "reviewTemplates"
    | "reviewSession"
  > {
    if (reviews === undefined) return {};
    return {
      reviewSnapshotOwner: () => lifetime,
      recordReviewFacts: (correlationId, observation): void => {
        recordGitHubReviewFacts(log, correlationId, observation);
      },
      recordReviewAudit: (correlationId, observation): void => {
        recordGitHubReviewAudit(log, correlationId, observation);
      },
      reviewTemplates: (context): GitHubTemplateSourceOptions => {
        const source = current(context)?.pod.templateSource;
        return source === undefined
          ? {}
          : gitHubTemplateOptions(
              source,
              log,
              context.correlationId,
              this.#deps?.store?.markdownSkills.githubReviewTemplates,
            );
      },
      reviewSession: reviews.session,
    };
  }

  async closeRun(runId: string): Promise<void> {
    const wasBound = this.#bound.delete(runId);
    const entry = this.#runs.get(runId);
    try {
      if (entry !== undefined) {
        const disposal = this.#dispose(entry);
        entry.lifetime.abort();
        try {
          await disposal;
        } finally {
          if (this.#runs.get(runId) === entry) this.#runs.delete(runId);
        }
      }
    } finally {
      if (wasBound) recordGitHubPodBinding(this.#log, runId, "unbind", "completed");
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const runIds = new Set([...this.#bound, ...this.#runs.keys()]);
    await Promise.all([...runIds].map((runId) => this.closeRun(runId)));
  }
}

export function createCodingGitHubPods(log: ServerLogSink | undefined): CodingGitHubPods {
  return new CodingGitHubPodService(log);
}
