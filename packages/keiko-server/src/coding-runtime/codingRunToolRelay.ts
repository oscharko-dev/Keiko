// One Keiko-owned MCP server per Coding run, served through Keiko's managed MCP relay: the
// shared machinery behind the Knowledge Pods and MemoriaViva recall servers. Each run gets its own
// host with fixed read tools, bound to the run's authority and lifetime. OpenCode sees an ordinary
// MCP server: nothing here depends on its internals.
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type {
  ExternalMcpConnection,
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  createManagedMcpHost,
  createMcpRelayEndpoint,
  ManagedMcpError,
  noEffectError,
} from "@oscharko-dev/keiko-mcp";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { CODING_MAX_LIVE_RUNS } from "./codingRunCeilings.js";
import { bindPodRelayLifetime, createPodRelayDisposer } from "./connector-pod-relay.js";
import {
  keepBasePrewarm,
  type CodingJiraConnections,
  type CodingJiraRunAuthority,
} from "./codingJiraPodMcp.js";

export type CodingRunToolAuthority = Pick<
  CodingJiraRunAuthority,
  "runId" | "signal" | "currentScopes"
>;

/**
 * Work a tool call defers until its result is actually handed to the run: a receipt that the
 * result was used (a memory recall's use record, for example) must not be written for a result the
 * relay then discards because the run stopped or lost its authority while the call was in flight.
 * Each call gets its own; the relay settles it after its final admission check.
 */
export interface CodingRunToolDelivery {
  /**
   * `possible` runs instead of `commit` when the response carrying the result ended unfinished
   * after the result may have left: delivery is then neither confirmed nor ruled out.
   */
  defer(commit: () => void, possible?: () => void): void;
  /**
   * Holds the result to `check` up to its final send: the transport asks it again right before the
   * response carrying the result writes its headers and each chunk, and ends the response when it
   * fails (a memory forgotten or switched off while the answer was on its way, for example).
   */
  holdUntilSend(check: () => boolean): void;
}

// Outside a relay call nothing is ever handed to a run, so nothing deferred is ever recorded.
const UNDELIVERED: CodingRunToolDelivery = Object.freeze({
  defer: (): void => undefined,
  holdUntilSend: (): void => undefined,
});

/** What every invocation of a run's tool carries beside the managed host's own context. */
export interface CodingRunToolInvocationContext extends ManagedMcpInvocationContext {
  readonly delivery: CodingRunToolDelivery;
}

/** What a run was bound to; a different digest for the same run is refused. */
export interface CodingRunToolBinding {
  readonly digest: string;
}

/**
 * What the relay itself reads from the server's dependencies: its diagnostic sink and Activity Log.
 * A server whose tools need more names a wider type; one that needs no more is typed as this, so a
 * caller passes only what is read, never a cast of the whole dependency graph.
 */
export type CodingRunToolRelayDeps = Pick<UiHandlerDeps, "diagnostics" | "activityLog">;

export interface CodingRunToolRelayOptions<
  Binding extends CodingRunToolBinding,
  Context extends CodingRunToolInvocationContext,
  Deps extends CodingRunToolRelayDeps = UiHandlerDeps,
> {
  readonly serverName: string;
  readonly tools: Readonly<Record<string, "read">>;
  readonly createTools: (deps: Deps) => readonly ManagedMcpTool<Context>[];
  /** The invocation context a tool call of this run carries. */
  readonly invocation: (
    binding: Binding,
    authority: CodingRunToolAuthority,
    context: CodingRunToolInvocationContext & {
      readonly signal: AbortSignal;
      readonly beforeEffect: () => boolean;
    },
  ) => Context;
  readonly log: ServerLogSink | undefined;
  /** The operation and source a failed delivery receipt of this server is reported under. */
  readonly receiptDiagnostic: { readonly operation: string; readonly source: string };
}

type ReceiptGuard = (receipt: () => void, correlationId: string) => () => void;

type Host<Context extends ManagedMcpInvocationContext> = ReturnType<
  typeof createManagedMcpHost<Context>
>;

export interface CodingRunToolConnections extends CodingJiraConnections {
  /** The fixed catalog admitted for this run, without an invocation or close capability. */
  readonly readCatalog: (runId: string) => Promise<Pick<ExternalMcpConnection, "signal" | "tools">>;
}

interface Entry<Binding, Context extends ManagedMcpInvocationContext> {
  readonly binding: Binding;
  readonly lifetime: AbortController;
  readonly host: Host<Context>;
  readonly connection: ExternalMcpConnection;
  readonly endpoint: ReturnType<typeof createMcpRelayEndpoint>;
}

/** The managed server a bound run sees; its configuration digest moves with the binding. */
export function codingRunToolServerDefinition(
  serverName: string,
  tools: Readonly<Record<string, "read">>,
  binding: CodingRunToolBinding,
): McpServerDefinition {
  return {
    name: serverName,
    description: undefined,
    enabled: true,
    credentialGeneration: binding.digest.slice(0, 16),
    transport: { kind: "remote", url: `https://${serverName}.invalid/mcp` },
    tools,
  };
}

function denied(): ManagedMcpError {
  return new ManagedMcpError("not-admitted");
}

// The run's authority is still the one it was minted with; these are local reads, which every mode
// allows once the run is bound, so no connector scope is asked for.
function authorityCurrent(
  authority: CodingRunToolAuthority,
  correlationId: string,
  phase: "discovery" | "effect",
): boolean {
  return (
    authority.runId === correlationId &&
    authority.signal?.aborted !== true &&
    authority.currentScopes(phase) !== undefined
  );
}

function structured(
  result: NonNullable<ManagedMcpError["structuredResult"]>,
): Awaited<ReturnType<ExternalMcpConnection["call"]>> {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

/** One call's delivery: its receipts go to the relay's queue for that call, through the guard. */
function callDelivery(
  context: ManagedMcpInvocationContext,
  guard: ReceiptGuard,
): CodingRunToolDelivery {
  const onDelivered = context.onDelivered;
  if (onDelivered === undefined) return UNDELIVERED;
  const onBeforeSend = context.onBeforeSend;
  return {
    defer: (receipt, possible): void => {
      onDelivered(
        guard(receipt, context.correlationId),
        possible === undefined ? undefined : guard(possible, context.correlationId),
      );
    },
    holdUntilSend: (check): void => {
      onBeforeSend?.(check);
    },
  };
}

function nativeConnection<Context extends CodingRunToolInvocationContext>(
  host: Host<Context>,
  current: (context: ManagedMcpInvocationContext) => boolean,
  signal: AbortSignal,
  guard: ReceiptGuard,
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
        // This call's own receipt queue, settled by the relay after its last check.
        const delivery = callDelivery(context, guard);
        const invocation = { ...(context as Context), delivery };
        const result = await host.call(name, args, invocation);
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
        return structured(error.structuredResult);
      }
    },
    close: () => host.close(),
  };
}

/** The per-run hosts of one Keiko-owned MCP server. */
export class CodingRunToolRelay<
  Binding extends CodingRunToolBinding,
  Context extends CodingRunToolInvocationContext,
  Deps extends CodingRunToolRelayDeps = UiHandlerDeps,
> {
  readonly #options: CodingRunToolRelayOptions<Binding, Context, Deps>;
  readonly #runs = new Map<string, Entry<Binding, Context>>();
  readonly #dispose = createPodRelayDisposer(
    async (entry: Entry<Binding, Context>): Promise<void> => {
      try {
        await entry.endpoint.close();
      } finally {
        await entry.host.close();
      }
    },
  );
  #deps: Deps | undefined;
  #closed = false;

  constructor(options: CodingRunToolRelayOptions<Binding, Context, Deps>) {
    this.#options = options;
  }

  get deps(): Deps | undefined {
    return this.#closed ? undefined : this.#deps;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get liveRunIds(): readonly string[] {
    return [...this.#runs.keys()];
  }

  attach(deps: Deps): void {
    this.#deps = deps;
  }

  connections(
    base: CodingJiraConnections | undefined,
    binding: Binding,
    authority: CodingRunToolAuthority,
  ): CodingRunToolConnections {
    const name = this.#options.serverName;
    let entry: Entry<Binding, Context> | undefined;
    const runEntry = (): Entry<Binding, Context> => (entry ??= this.#entry(binding, authority));
    const managed = keepBasePrewarm(base, name, {
      generation: (server, correlationId): AbortSignal => {
        if (server.name !== name)
          return base?.generation(server, correlationId) ?? AbortSignal.abort();
        if (!authorityCurrent(authority, correlationId, "discovery") || this.#closed)
          return AbortSignal.abort();
        return runEntry().lifetime.signal;
      },
      serve: (server, request, context, checkCatalog): Promise<Response> => {
        if (server === name)
          return this.#serve(binding, authority, runEntry, request, context, checkCatalog);
        if (base === undefined) return Promise.reject(denied());
        return base.serve(server, request, context, checkCatalog);
      },
    });
    return {
      ...managed,
      readCatalog: async (runId): Promise<Pick<ExternalMcpConnection, "signal" | "tools">> => {
        if (this.#closed || !authorityCurrent(authority, runId, "discovery")) throw denied();
        const { host, connection } = runEntry();
        await host.admit(runId);
        if (connection.signal.aborted || !authorityCurrent(authority, runId, "discovery"))
          throw denied();
        return { tools: connection.tools, signal: connection.signal };
      },
    };
  }

  async #serve(
    binding: Binding,
    authority: CodingRunToolAuthority,
    runEntry: () => Entry<Binding, Context>,
    request: Request,
    context: ManagedMcpInvocationContext,
    checkCatalog: Parameters<CodingJiraConnections["serve"]>[3],
  ): Promise<Response> {
    const beforeEffect = (): boolean =>
      context.beforeEffect() &&
      !this.#closed &&
      authorityCurrent(authority, context.correlationId, "discovery");
    if (!beforeEffect()) throw denied();
    const entry = runEntry();
    await entry.host.admit(context.correlationId);
    checkCatalog?.(entry.connection);
    const invocation = this.#options.invocation(binding, authority, {
      ...context,
      signal: AbortSignal.any([context.signal, entry.lifetime.signal]),
      beforeEffect,
      delivery: UNDELIVERED,
    });
    return entry.endpoint.fetch(request, invocation);
  }

  #entry(binding: Binding, authority: CodingRunToolAuthority): Entry<Binding, Context> {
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

  #admitsNewRun(authority: CodingRunToolAuthority): boolean {
    return (
      !this.#closed && authority.signal?.aborted !== true && this.#runs.size < CODING_MAX_LIVE_RUNS
    );
  }

  #open(deps: Deps, binding: Binding, authority: CodingRunToolAuthority): Entry<Binding, Context> {
    const lifetime = bindPodRelayLifetime(authority.signal);
    const current = (context: ManagedMcpInvocationContext): boolean =>
      !lifetime.signal.aborted &&
      !context.signal.aborted &&
      context.beforeEffect() &&
      authorityCurrent(authority, context.correlationId, "effect");
    // One tool list for the host's lifetime: the host refuses a provider whose tools change identity.
    const tools = this.#options.createTools(deps);
    const host = createManagedMcpHost<Context>({
      providers: [Object.freeze({ id: this.#options.serverName, tools: () => tools })],
      catalogMode: "fixed",
      log: this.#options.log ?? deps.activityLog ?? { write: (): void => undefined },
    });
    const connection = nativeConnection(host, current, lifetime.signal, this.#receiptGuard(deps));
    const endpoint = createMcpRelayEndpoint(connection, this.#options.tools);
    return { binding, lifetime, host, connection, endpoint };
  }

  /**
   * Every receipt of every Keiko-owned run server runs through this guard: the result it records
   * was already delivered, so a receipt that throws is reported and never changes the call's outcome.
   */
  #receiptGuard(deps: CodingRunToolRelayDeps): ReceiptGuard {
    const { operation, source } = this.#options.receiptDiagnostic;
    return (receipt, correlationId) => (): void => {
      try {
        receipt();
      } catch (error) {
        emitServerDiagnostic(
          deps.diagnostics,
          serverDiagnosticFromError({
            correlationId: correlationIdOrUnknown(correlationId),
            operation,
            source,
            error,
            redact: () => "server-operation-failed",
          }),
        );
      }
    };
  }

  /** Ends one run's host; `true` when the run had one. */
  async closeRun(runId: string): Promise<boolean> {
    const entry = this.#runs.get(runId);
    if (entry === undefined) return false;
    const disposal = this.#dispose(entry);
    entry.lifetime.abort();
    try {
      await disposal;
    } finally {
      if (this.#runs.get(runId) === entry) this.#runs.delete(runId);
    }
    return true;
  }

  markClosed(): void {
    this.#closed = true;
  }
}

/**
 * Ends one run's host for a Pod service and records its unbind once, after the host is gone, even
 * when closing the host failed.
 */
export async function closeBoundRun(
  relay: { readonly closeRun: (runId: string) => Promise<boolean> },
  bound: Set<string>,
  runId: string,
  recordUnbind: () => void,
): Promise<void> {
  const wasBound = bound.delete(runId);
  try {
    await relay.closeRun(runId);
  } finally {
    if (wasBound) recordUnbind();
  }
}

/** Refuses new runs, then ends every bound or live run of a Pod service. */
export async function closeAllRuns(
  relay: { readonly markClosed: () => void; readonly liveRunIds: readonly string[] },
  bound: ReadonlySet<string>,
  closeRun: (runId: string) => Promise<void>,
): Promise<void> {
  relay.markClosed();
  const runIds = new Set([...bound, ...relay.liveRunIds]);
  await Promise.all([...runIds].map((runId) => closeRun(runId)));
}

/** The outcome and completeness fields every run-tool Pod's activity-log line carries. */
export const CODING_RUN_TOOL_LOG_OUTCOME_FIELDS = {
  outcome: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: ["completed", "refused"],
  },
  completeness: { type: "string", dataClass: "completeness-state", required: true },
  loss: { type: "string", dataClass: "loss-state", required: true },
} as const;

/** How every run-tool Pod's activity-log line is read: one end line, a refusal is diagnostic. */
export const CODING_RUN_TOOL_LOG_SHAPE = {
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["refused"] }],
  analyzerProjection: "timeline",
  releaseImpact: "minor",
} as const;
