// Knowledge Pods in a native Coding run. The human picks local Knowledge Pods (capsules or capsule
// sets) for the run; the run reads exactly those through Keiko's read-only Knowledge documents tool,
// served by Keiko's managed MCP relay like the Jira and GitHub Pods. OpenCode sees an ordinary MCP
// server: nothing here depends on its internals.
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { CodingWorkbenchKnowledgeScope } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type {
  ExternalMcpConnection,
  ManagedMcpInvocationContext,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  createManagedMcpHost,
  createMcpRelayEndpoint,
  ManagedMcpError,
  noEffectError,
} from "@oscharko-dev/keiko-mcp";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { createKnowledgeDocumentsTool } from "../knowledgeDocumentsTool.js";
import { openKnowledgeStoreForDeps } from "../local-knowledge-store-open.js";
import { knowledgeScopesAvailable, type RequirementScopeQuery } from "../requirement-inventory.js";
import { KNOWLEDGE_DOCUMENTS_TOOL } from "../requirementsToolName.js";
import type { RequirementsToolContext } from "../requirementsTool.js";
import { bindPodRelayLifetime, createPodRelayDisposer } from "./connector-pod-relay.js";
import type { CodingJiraConnections, CodingJiraRunAuthority } from "./codingJiraPodMcp.js";

export const CODING_KNOWLEDGE_SERVER_NAME = "knowledge";
/**
 * The Chat id a Coding run's Knowledge reads carry: no Chat exists and the run's selection decides
 * the scope; one id per run, so no chat-keyed state can be shared between runs.
 */
function codingKnowledgeReader(runId: string): string {
  return `coding-run:${runId}`;
}
const MAX_LIVE_RUNS = 32;
const TOOLS: Readonly<Record<string, "read">> = Object.freeze({
  [KNOWLEDGE_DOCUMENTS_TOOL]: "read",
});

/** The Knowledge Pods a run was started with, canonical order, and their digest. */
export interface CodingKnowledgePodBinding {
  readonly scopes: readonly CodingWorkbenchKnowledgeScope[];
  readonly digest: string;
}

export type CodingKnowledgeRunAuthority = Pick<
  CodingJiraRunAuthority,
  "runId" | "signal" | "currentScopes"
>;

export type CodingKnowledgeBindOutcome =
  "completed" | "unsupported-runtime" | "pod-unavailable" | "confirmation-unconfirmed";

export interface CodingKnowledgePods {
  readonly attach: (deps: UiHandlerDeps) => void;
  /** The run's binding when every selected Pod still exists and holds no refused scope. */
  readonly resolve: (
    runId: string,
    scopes: readonly CodingWorkbenchKnowledgeScope[],
  ) => CodingKnowledgePodBinding | undefined;
  readonly recordBind: (runId: string, result: CodingKnowledgeBindOutcome, count?: number) => void;
  readonly connections: (
    base: CodingJiraConnections | undefined,
    binding: CodingKnowledgePodBinding,
    authority: CodingKnowledgeRunAuthority,
  ) => CodingJiraConnections;
  readonly closeRun: (runId: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

type KnowledgeContext = RequirementsToolContext;
type Host = ReturnType<typeof createManagedMcpHost<KnowledgeContext>>;
type Endpoint = ReturnType<typeof createMcpRelayEndpoint>;

interface Entry {
  readonly binding: CodingKnowledgePodBinding;
  readonly lifetime: AbortController;
  readonly host: Host;
  readonly endpoint: Endpoint;
}

// ─── Activity Log ───────────────────────────────────────────────────────────────────────────────

const KNOWLEDGE_POD_REASONS = [
  "unsupported-runtime",
  "pod-unavailable",
  "confirmation-unconfirmed",
] as const;

const CODING_KNOWLEDGE_POD_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.knowledge-pod",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.codingKnowledgePodMcp.recordCodingKnowledgePod",
  fields: {
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["bind", "unbind"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "refused"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...KNOWLEDGE_POD_REASONS],
    },
    // How many Knowledge Pods the run was bound to; never their ids or names.
    count: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["refused"] }],
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-knowledge-pod"],
  proofIds: ["coding-runtime.knowledge-pod.body-free"],
  releaseImpact: "minor",
});

function recordCodingKnowledgePod(
  log: ServerLogSink | undefined,
  runId: string,
  action: "bind" | "unbind",
  reason: (typeof KNOWLEDGE_POD_REASONS)[number] | undefined,
  count?: number,
): void {
  log?.write(
    activityLogEvent(
      CODING_KNOWLEDGE_POD_OPERATION,
      { correlationId: runId, level: reason === undefined ? "info" : "warn" },
      {
        action,
        outcome: reason === undefined ? "completed" : "refused",
        completeness: "complete",
        loss: "none",
        ...(reason === undefined ? {} : { reason }),
        ...(count === undefined ? {} : { count }),
      },
    ),
  );
}

// ─── Binding ────────────────────────────────────────────────────────────────────────────────────

function scopeKey(scope: CodingWorkbenchKnowledgeScope): string {
  return scope.kind === "capsule"
    ? `capsule:${scope.capsuleId}`
    : `capsule-set:${scope.capsuleSetId}`;
}

function canonicalScopes(
  scopes: readonly CodingWorkbenchKnowledgeScope[],
): readonly CodingWorkbenchKnowledgeScope[] {
  const byKey = new Map(scopes.map((scope) => [scopeKey(scope), scope] as const));
  return [...byKey]
    .sort(([left], [right]) => compareStrings(left, right))
    .map(([, scope]) => scope);
}

function scopeQuery(scope: CodingWorkbenchKnowledgeScope): RequirementScopeQuery {
  return scope.kind === "capsule"
    ? { capsuleId: scope.capsuleId as RequirementScopeQuery["capsuleId"] }
    : { capsuleSetId: scope.capsuleSetId as RequirementScopeQuery["capsuleSetId"] };
}

/** The managed server a bound run sees; its configuration digest moves with the selection. */
export function codingKnowledgeServerDefinition(
  binding: CodingKnowledgePodBinding,
): McpServerDefinition {
  return {
    name: CODING_KNOWLEDGE_SERVER_NAME,
    description: undefined,
    enabled: true,
    credentialGeneration: binding.digest.slice(0, 16),
    transport: { kind: "remote", url: "https://knowledge-pod.invalid/mcp" },
    tools: TOOLS,
  };
}

function denied(): ManagedMcpError {
  return new ManagedMcpError("not-admitted");
}

// The run's authority is still the one it was minted with; Knowledge reads are local reads, which
// every mode allows once the human selected the Pod, so no connector scope is asked for.
function authorityCurrent(
  authority: CodingKnowledgeRunAuthority,
  correlationId: string,
  phase: "discovery" | "effect",
): boolean {
  return (
    authority.runId === correlationId &&
    authority.signal?.aborted !== true &&
    authority.currentScopes(phase) !== undefined
  );
}

function nativeConnection(
  host: Host,
  current: (context: ManagedMcpInvocationContext) => boolean,
  signal: AbortSignal,
): ExternalMcpConnection {
  return {
    signal,
    get tools(): ExternalMcpConnection["tools"] {
      return host.catalog().map(({ name, descriptor }) => ({
        name,
        description: descriptor.description,
        inputSchema: descriptor.inputSchema,
        outputSchema: descriptor.resultSchema,
      }));
    },
    call: async (name, args, context): ReturnType<ExternalMcpConnection["call"]> => {
      if (!current(context)) throw noEffectError("not-admitted");
      try {
        const result = await host.call(name, args, context as KnowledgeContext);
        if (!current(context)) throw denied();
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error) {
        if (
          !(error instanceof ManagedMcpError) ||
          error.structuredResult === undefined ||
          !current(context)
        )
          throw error;
        const result = error.structuredResult;
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      }
    },
    close: () => host.close(),
  };
}

class CodingKnowledgePodService implements CodingKnowledgePods {
  readonly #log: ServerLogSink | undefined;
  readonly #runs = new Map<string, Entry>();
  readonly #bound = new Set<string>();
  readonly #dispose = createPodRelayDisposer(async (entry: Entry): Promise<void> => {
    try {
      await entry.endpoint.close();
    } finally {
      await entry.host.close();
    }
  });
  #deps: UiHandlerDeps | undefined;
  #closed = false;

  constructor(log: ServerLogSink | undefined) {
    this.#log = log;
  }

  attach(deps: UiHandlerDeps): void {
    this.#deps = deps;
  }

  resolve(
    runId: string,
    scopes: readonly CodingWorkbenchKnowledgeScope[],
  ): CodingKnowledgePodBinding | undefined {
    const deps = this.#deps;
    if (this.#closed || deps === undefined || scopes.length === 0) return undefined;
    const canonical = canonicalScopes(scopes);
    if (!this.#available(deps, canonical, runId)) return undefined;
    return { scopes: canonical, digest: sha256Hex(JSON.stringify(canonical.map(scopeKey))) };
  }

  #available(
    deps: UiHandlerDeps,
    scopes: readonly CodingWorkbenchKnowledgeScope[],
    runId: string,
  ): boolean {
    let session: ReturnType<typeof openKnowledgeStoreForDeps> | undefined;
    try {
      session = openKnowledgeStoreForDeps(deps, { recover: false });
      return knowledgeScopesAvailable(session.store, scopes.map(scopeQuery));
    } catch (error) {
      // An unreadable Knowledge store binds nothing; `recordBind` records the refusal itself.
      emitServerDiagnostic(
        deps.diagnostics,
        serverDiagnosticFromError({
          correlationId: correlationIdOrUnknown(runId),
          operation: "coding-runtime.knowledge-pod",
          source: "coding-knowledge-pod",
          error,
          redact: () => "server-operation-failed",
        }),
      );
      return false;
    } finally {
      session?.close();
    }
  }

  recordBind(runId: string, result: CodingKnowledgeBindOutcome, count?: number): void {
    if (result !== "completed") {
      recordCodingKnowledgePod(this.#log, runId, "bind", result);
      return;
    }
    if (this.#bound.has(runId)) return;
    this.#bound.add(runId);
    recordCodingKnowledgePod(this.#log, runId, "bind", undefined, count);
  }

  connections(
    base: CodingJiraConnections | undefined,
    binding: CodingKnowledgePodBinding,
    authority: CodingKnowledgeRunAuthority,
  ): CodingJiraConnections {
    let entry: Entry | undefined;
    const runEntry = (): Entry => (entry ??= this.#entry(binding, authority));
    return {
      generation: (server, correlationId): AbortSignal => {
        if (server.name !== CODING_KNOWLEDGE_SERVER_NAME)
          return base?.generation(server, correlationId) ?? AbortSignal.abort();
        if (!authorityCurrent(authority, correlationId, "discovery") || this.#closed)
          return AbortSignal.abort();
        return runEntry().lifetime.signal;
      },
      serve: (name, request, context): Promise<Response> => {
        if (name === CODING_KNOWLEDGE_SERVER_NAME)
          return this.#serve(binding, authority, runEntry, request, context);
        if (base === undefined) return Promise.reject(denied());
        return base.serve(name, request, context);
      },
    };
  }

  async #serve(
    binding: CodingKnowledgePodBinding,
    authority: CodingKnowledgeRunAuthority,
    runEntry: () => Entry,
    request: Request,
    context: ManagedMcpInvocationContext,
  ): Promise<Response> {
    const beforeEffect = (): boolean =>
      context.beforeEffect() &&
      !this.#closed &&
      authorityCurrent(authority, context.correlationId, "discovery");
    if (!beforeEffect()) throw denied();
    const entry = runEntry();
    await entry.host.admit(context.correlationId);
    const invocation: KnowledgeContext = {
      ...context,
      chatId: codingKnowledgeReader(authority.runId),
      knowledgeScopes: binding.scopes.map(scopeQuery),
      signal: AbortSignal.any([context.signal, entry.lifetime.signal]),
      beforeEffect,
    };
    return entry.endpoint.fetch(request, invocation);
  }

  #entry(binding: CodingKnowledgePodBinding, authority: CodingKnowledgeRunAuthority): Entry {
    const existing = this.#runs.get(authority.runId);
    if (existing !== undefined) {
      if (existing.binding.digest !== binding.digest || existing.lifetime.signal.aborted)
        throw denied();
      return existing;
    }
    const deps = this.#deps;
    if (deps === undefined || !this.#admitsNewRun(authority)) throw denied();
    const created = this.#open(deps, binding, authority);
    this.#runs.set(authority.runId, created);
    return created;
  }

  #admitsNewRun(authority: CodingKnowledgeRunAuthority): boolean {
    return !this.#closed && authority.signal?.aborted !== true && this.#runs.size < MAX_LIVE_RUNS;
  }

  #open(
    deps: UiHandlerDeps,
    binding: CodingKnowledgePodBinding,
    authority: CodingKnowledgeRunAuthority,
  ): Entry {
    const lifetime = bindPodRelayLifetime(authority.signal);
    const current = (context: ManagedMcpInvocationContext): boolean =>
      !lifetime.signal.aborted &&
      !context.signal.aborted &&
      context.beforeEffect() &&
      authorityCurrent(authority, context.correlationId, "effect");
    // One tool for the host's lifetime: the host refuses a provider whose tools change identity.
    const tools = [createKnowledgeDocumentsTool<KnowledgeContext>(deps)];
    const host = createManagedMcpHost<KnowledgeContext>({
      providers: [Object.freeze({ id: "knowledge", tools: () => tools })],
      log: this.#log ?? deps.activityLog ?? { write: (): void => undefined },
    });
    const endpoint = createMcpRelayEndpoint(
      nativeConnection(host, current, lifetime.signal),
      TOOLS,
    );
    return { binding, lifetime, host, endpoint };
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
      if (wasBound) recordCodingKnowledgePod(this.#log, runId, "unbind", undefined);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const runIds = new Set([...this.#bound, ...this.#runs.keys()]);
    await Promise.all([...runIds].map((runId) => this.closeRun(runId)));
  }
}

export function createCodingKnowledgePods(log: ServerLogSink | undefined): CodingKnowledgePods {
  return new CodingKnowledgePodService(log);
}
