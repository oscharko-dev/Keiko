import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { bindPodRelayLifetime, createPodRelayDisposer } from "./connector-pod-relay.js";
import {
  createGitHubReadProvider,
  githubPodReadOperations,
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
} from "@oscharko-dev/keiko-mcp";
import { localConnectorPodOwnerDigest } from "../connector-pod-lifecycle.js";
import { recordGitHubPodBinding } from "../github/podActivity.js";
import type { GitHubPodRuntime, ResolvedGitHubPod } from "../github/podRuntime.js";
import { recordGitHubRead } from "../github/readActivity.js";
import type { GitHubConnectionRuntime } from "../github/wiring.js";
import type { CodingJiraConnections, CodingJiraRunAuthority } from "./codingJiraPodMcp.js";

export const CODING_GITHUB_SERVER_NAME = "keiko-github";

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
}

type RunAuthority = Pick<CodingJiraRunAuthority, "runId" | "signal" | "currentScopes">;
type Host = ReturnType<typeof createManagedMcpHost<ManagedMcpInvocationContext>>;
type Endpoint = ReturnType<typeof createMcpRelayEndpoint>;

interface Entry {
  readonly binding: CodingGitHubPodBinding;
  readonly lifetime: AbortController;
  readonly host: Host;
  readonly endpoint: Endpoint;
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
    authority: RunAuthority,
  ) => CodingJiraConnections;
  readonly closeRun: (runId: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

const MAX_LIVE_PODS = 32;
const TOOLS = Object.freeze(
  Object.fromEntries(githubPodReadOperations().map(({ tool }) => [tool, "read" as const])),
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
  authority: RunAuthority,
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
    authority: RunAuthority,
  ): CodingJiraConnections {
    // Once the relay observes a run's generation, a later close cannot re-open that generation.
    let entry: Entry | undefined;
    const runEntry = (): Entry => (entry ??= this.#entry(binding, authority));
    return {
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
      serve: (name, request, context): Promise<Response> => {
        if (name === CODING_GITHUB_SERVER_NAME)
          return this.#serve(binding, authority, runEntry, request, context);
        if (base === undefined) return Promise.reject(denied());
        return base.serve(name, request, context);
      },
    };
  }

  async #serve(
    binding: CodingGitHubPodBinding,
    authority: RunAuthority,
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
    return entry.endpoint.fetch(request, {
      ...context,
      signal: AbortSignal.any([context.signal, entry.lifetime.signal]),
      beforeEffect,
    });
  }

  #entry(binding: CodingGitHubPodBinding, authority: RunAuthority): Entry {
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
    authority: RunAuthority,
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
    const host = this.#host(binding, dependencies, current);
    const endpoint = createMcpRelayEndpoint(
      {
        signal: lifetime.signal,
        get tools(): ExternalMcpConnection["tools"] {
          return nativeTools(host);
        },
        call: async (name, args, context) => {
          if (current(context) === undefined) throw denied();
          const result = await host.call(name, args, context);
          if (current(context) === undefined) throw denied();
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          };
        },
        close: () => host.close(),
      },
      TOOLS,
    );
    return { binding, lifetime, host, endpoint };
  }

  #host(
    binding: CodingGitHubPodBinding,
    dependencies: GitHubConnectionRuntime,
    current: (context: ManagedMcpInvocationContext) => ResolvedGitHubPod | undefined,
  ): Host {
    const log = this.#log ?? dependencies.activityLog;
    return createManagedMcpHost<ManagedMcpInvocationContext>({
      providers: [
        createGitHubReadProvider({
          binding: (context) => current(context)?.binding,
          maxTextBytes: () => 12_000,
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
            recordRead: (correlationId, operation, observation): void => {
              recordGitHubRead(log, correlationId, operation, observation);
            },
          },
        }),
      ],
      log,
    });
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
