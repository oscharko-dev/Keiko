import { mcpChatConfigurationDigest, selectedMcpServers } from "./mcpChatSelection.js";
import type {
  ExternalMcpConnection,
  ExternalMcpTool,
  ManagedMcpConfirmationAnswer,
  ManagedMcpUnconfirmedOutcome,
  ManagedMcpInvocationContext,
  ManagedMcpProvider,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type {
  McpServerDefinition,
  McpSettingsSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { UiHandlerDeps } from "../deps.js";
import type { CatalogHandlerContext } from "../tool-catalog/catalogToolPorts.js";
import type { CatalogLifecycleLogPort } from "../tool-catalog/catalogToolLifecycle.js";
import {
  createManagedProviderCatalog,
  type ManagedProviderCatalog,
} from "../tool-catalog/managedProviderCatalog.js";
import { requireDispatch } from "../tool-catalog/catalogToolErrors.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { ManagedMcpError } from "@oscharko-dev/keiko-mcp";
import { executeMcpChatMutation } from "./mcpChatMutation.js";
import { mcpChatDeclaration, type McpChatDeclaration } from "./mcpChatDescriptors.js";
import { mcpChatCatalogRoutes, type McpChatCatalogConsumer } from "./mcpChatCatalogConsumer.js";

type Context = CatalogHandlerContext<McpChatCatalogConsumer>;
type Deps = Pick<UiHandlerDeps, "mcpSettings" | "mcpConnections">;
export interface McpChatCatalog extends ManagedProviderCatalog<McpChatCatalogConsumer> {
  readonly configurationDigest: string;
  readonly tools: readonly McpChatDeclaration[];
  /**
   * Retired: no new turn takes this catalog. A server's tool list moved (its connection drains) or
   * the settings changed. A turn that already holds the catalog keeps using its other servers.
   */
  readonly signal: AbortSignal;
  /** Revoked: the settings changed. A turn and every call in flight end at once. */
  readonly revocation: AbortSignal;
  /** One server's retirement: its new calls and its consent cards still waiting end. */
  readonly retired: (serverName: string) => AbortSignal;
  /**
   * Holds the catalog open for a turn: a retired catalog closes only after its last turn released
   * it, so a call in flight on a healthy server is never cancelled by another server's drift.
   */
  readonly retain: () => () => void;
}
export interface McpChatCatalogRuntime {
  /**
   * The catalog a Chat turn offers. `signal` is the turn's own: a Stop ends this turn's wait for
   * servers still connecting at once (no catalog), while their shared connections keep warming
   * for later turns.
   */
  readonly get: (
    correlationId: string,
    selection?: readonly string[],
    signal?: AbortSignal,
  ) => Promise<McpChatCatalog | undefined>;
  readonly close: () => Promise<void>;
}
export interface McpChatCatalogOptions {
  readonly deps: Deps;
  readonly log: CatalogLifecycleLogPort;
  /** `unconfirmed` names how the first server question in the call ended without a yes. */
  readonly executeMutation: (
    declaration: McpChatDeclaration,
    args: CatalogJsonObject,
    context: Context,
    execute: () => Promise<CatalogJsonObject>,
    unconfirmed: () => ManagedMcpUnconfirmedOutcome | undefined,
  ) => Promise<ManagedMcpToolResult>;
}
interface Discovered {
  readonly serverName: string;
  readonly connection: ExternalMcpConnection;
  readonly tools: readonly McpChatDeclaration[];
  /** Stops new calls: the server's settings generation ended or its connection retired. */
  readonly signal: AbortSignal;
  /** Ends calls in flight too: the server's settings generation ended. */
  readonly revocation: AbortSignal;
}
function catalogDiagnostic(
  correlationId: string,
  error: unknown,
): ReturnType<typeof serverDiagnosticFromError> {
  return serverDiagnosticFromError({
    correlationId,
    operation: "tool-catalog.binding-failed",
    source: "mcp-chat-catalog",
    error,
    redact: () => "server-operation-failed",
  });
}
function diagnostic(options: McpChatCatalogOptions, correlationId: string, error: unknown): void {
  emitServerDiagnostic(options.log.diagnostics, catalogDiagnostic(correlationId, error));
}
export const MCP_CHAT_PROFILE = { id: "configured-mcp-chat", version: 1 } as const;
/** The tools of a connected server a Chat offers: all when discovery is automatic, else the declared. */
export function mcpChatServerDeclarations(
  server: McpServerDefinition,
  tools: readonly ExternalMcpTool[],
): readonly McpChatDeclaration[] {
  return tools
    .filter((tool) => server.discovery === "automatic" || Object.hasOwn(server.tools, tool.name))
    .map((tool) => mcpChatDeclaration(server, tool));
}
async function discover(
  options: McpChatCatalogOptions,
  server: McpServerDefinition,
  correlationId: string,
): Promise<Discovered | undefined> {
  const { mcpSettings, mcpConnections } = options.deps;
  requireDispatch(
    mcpSettings !== undefined && mcpConnections !== undefined,
    "denied",
    "authority-invalid",
  );
  try {
    const generation = mcpSettings.generation(server, correlationId);
    const connection = await mcpConnections.connect(server.name, correlationId);
    const signal = AbortSignal.any([generation, connection.signal]);
    requireDispatch(!signal.aborted, "denied", "consumer-stale");
    const tools = mcpChatServerDeclarations(server, connection.tools);
    return { serverName: server.name, connection, tools, signal, revocation: generation };
  } catch (error) {
    emitServerDiagnostic(options.log.diagnostics, catalogDiagnostic(correlationId, error));
    return undefined;
  }
}
/**
 * A Chat turn admits the MCP servers that answered within this budget. A slower one keeps
 * connecting and joins a later turn, so one slow server never holds back the others or the turn
 * (owner decision 2026-12-12).
 */
export const MCP_CHAT_DISCOVERY_TURN_BUDGET_MS = 30_000;

function discoverWithinTurn(
  options: McpChatCatalogOptions,
  server: McpServerDefinition,
  correlationId: string,
  turnSignal: AbortSignal | undefined,
): Promise<Discovered | undefined> {
  let timer: NodeJS.Timeout | undefined;
  let stopped: (() => void) | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      diagnostic(
        options,
        correlationId,
        new ManagedMcpError("deadline-exceeded", undefined, "none"),
      );
      resolve(undefined);
    }, MCP_CHAT_DISCOVERY_TURN_BUDGET_MS);
    // A Stop ends only this turn's wait; the connection itself keeps starting for later turns.
    stopped = (): void => {
      resolve(undefined);
    };
    if (turnSignal?.aborted === true) stopped();
    else turnSignal?.addEventListener("abort", stopped, { once: true });
  });
  return Promise.race([discover(options, server, correlationId), late]).finally(() => {
    clearTimeout(timer);
    if (stopped !== undefined) turnSignal?.removeEventListener("abort", stopped);
  });
}
function providerTool(
  options: McpChatCatalogOptions,
  discovered: Discovered,
  tool: McpChatDeclaration,
): ManagedMcpTool<Context> & McpChatDeclaration {
  const { connection, signal, revocation } = discovered;
  return {
    ...tool,
    execute: async (args: CatalogJsonObject, context: Context): Promise<ManagedMcpToolResult> => {
      requireDispatch(!signal.aborted && context.beforeEffect(), "denied", "effect-denied");
      // Only a write can answer the server's own confirmation request; a read declines it.
      const ask =
        tool.risk === "write" ? context.mutationGuard.write?.confirmServerRequest : undefined;
      // Every question that ended without a yes counts: the person's own no, and any question the
      // client declined or saw outlived by its call.
      let unconfirmed: ManagedMcpUnconfirmedOutcome | undefined;
      const note = (outcome: ManagedMcpUnconfirmedOutcome): void => {
        unconfirmed ??= outcome;
      };
      const confirm: ManagedMcpInvocationContext["confirmServerRequest"] =
        ask === undefined
          ? undefined
          : async (request): Promise<ManagedMcpConfirmationAnswer> => {
              const answer = await ask(request);
              if (answer !== "accept") note(answer === "decline" ? "declined" : "cancelled");
              return answer;
            };
      const execute = (): Promise<CatalogJsonObject> =>
        connection.call(tool.toolName, args, {
          ...context,
          // A retired connection drains a call already sent (Codex review #7); only a settings
          // change, the turn's own Stop or its expiry end it.
          signal: AbortSignal.any([revocation, context.signal]),
          confirmServerRequest: confirm,
          serverRequestUnconfirmed: note,
        });
      if (tool.risk === "write")
        return options.executeMutation(tool, args, context, execute, () => unconfirmed);
      const data = await execute();
      return { data, ...(data.isError === true ? { isError: true } : {}) };
    },
  };
}
function providerTools(
  options: McpChatCatalogOptions,
  discovered: readonly Discovered[],
): readonly (ManagedMcpTool<Context> & McpChatDeclaration)[] {
  return discovered.flatMap((entry) =>
    entry.tools.map((tool) => providerTool(options, entry, tool)),
  );
}
type InitializedCatalog = Omit<McpChatCatalog, "retain">;
async function initialize(
  options: McpChatCatalogOptions,
  discovered: readonly Discovered[],
  snapshot: McpSettingsSnapshot,
  configurationDigest: string,
  correlationId: string,
): Promise<InitializedCatalog> {
  const revisionSignal = options.deps.mcpSettings?.revisionSignal(snapshot.revision, correlationId);
  requireDispatch(revisionSignal !== undefined, "denied", "authority-invalid");
  const tools = providerTools(options, discovered);
  const provider: ManagedMcpProvider<Context> = { id: "configured-mcp", tools: () => tools };
  const managed = await createManagedProviderCatalog<McpChatCatalogConsumer>({
    providers: [provider],
    routes: mcpChatCatalogRoutes(tools),
    profile: MCP_CHAT_PROFILE,
    log: options.log,
    correlationId,
    now: Date.now,
  });
  const revocation = AbortSignal.any([
    revisionSignal,
    ...discovered.map((entry) => entry.revocation),
  ]);
  const retirements = new Map(discovered.map((entry) => [entry.serverName, entry.signal]));
  const signal = AbortSignal.any([revocation, ...discovered.map((entry) => entry.signal)]);
  return {
    ...managed,
    configurationDigest,
    tools,
    signal,
    revocation,
    // A server outside this catalog has no tool here; its name falls back to the whole catalog.
    retired: (serverName: string): AbortSignal => retirements.get(serverName) ?? signal,
  };
}

/**
 * Counts the turns holding a catalog. A retired catalog closes once none holds it; a revoked one
 * closes at once (Codex review #7).
 */
function leasedCatalog(catalog: InitializedCatalog, close: () => void): McpChatCatalog {
  let holders = 0;
  let closed = false;
  const closeOnce = (): void => {
    if (closed) return;
    closed = true;
    close();
  };
  const closeWhenIdle = (): void => {
    if (holders === 0 || catalog.revocation.aborted) closeOnce();
  };
  if (catalog.signal.aborted) closeWhenIdle();
  else catalog.signal.addEventListener("abort", closeWhenIdle, { once: true });
  return {
    ...catalog,
    retain: (): (() => void) => {
      holders += 1;
      let released = false;
      return (): void => {
        if (released) return;
        released = true;
        holders -= 1;
        if (catalog.signal.aborted) closeWhenIdle();
      };
    },
  };
}

/**
 * Holds a catalog for a turn from the moment the turn takes it (Codex review #7): `open` builds the
 * turn; a turn that fails to open releases at once. The hold ends when the turn finishes, or when
 * its own signal ends (Stop, deadline, settings change) for a turn that never ran a model call.
 */
export async function holdMcpChatCatalog<
  Turn extends { readonly signal: AbortSignal; onFinished: (listener: () => void) => void },
>(catalog: McpChatCatalog, open: () => Promise<Turn> | Turn): Promise<Turn> {
  const release = catalog.retain();
  let turn: Turn;
  try {
    turn = await open();
  } catch (error) {
    release();
    throw error;
  }
  turn.onFinished(release);
  if (turn.signal.aborted) release();
  else turn.signal.addEventListener("abort", release, { once: true });
  return turn;
}

/** One shared catalog per live discovered generation; turns never own a protocol transport. */
class McpChatCatalogManager implements McpChatCatalogRuntime {
  private readonly catalogs = new Map<string, Promise<McpChatCatalog>>();
  private closed = false;
  constructor(private readonly options: McpChatCatalogOptions) {}
  private isOpen(): boolean {
    return !this.closed;
  }
  private remember(key: string, pending: Promise<McpChatCatalog>, correlationId: string): void {
    this.catalogs.set(key, pending);
    void pending.then(
      (catalog) => {
        // A retired catalog leaves the cache at once; leasedCatalog closes it when idle.
        const evict = (): void => {
          if (this.catalogs.get(key) === pending) this.catalogs.delete(key);
        };
        if (catalog.signal.aborted) evict();
        else catalog.signal.addEventListener("abort", evict, { once: true });
      },
      (error: unknown) => {
        if (this.catalogs.get(key) === pending) this.catalogs.delete(key);
        diagnostic(this.options, correlationId, error);
      },
    );
  }
  async get(
    correlationId: string,
    selection?: readonly string[],
    signal?: AbortSignal,
  ): Promise<McpChatCatalog | undefined> {
    requireDispatch(this.isOpen(), "failed", "handler-unavailable");
    const settings = this.options.deps.mcpSettings;
    if (settings === undefined || this.options.deps.mcpConnections === undefined) return undefined;
    const snapshot = settings.read(correlationId);
    const results = await Promise.all(
      selectedMcpServers(snapshot.servers, selection).map((server) =>
        discoverWithinTurn(this.options, server, correlationId, signal),
      ),
    );
    // A stopped turn takes no catalog: it ends without a model call, and nothing waits for it.
    if (signal?.aborted === true) return undefined;
    const discovered = results.filter((entry): entry is Discovered => entry !== undefined);
    requireDispatch(
      this.isOpen() && settings.read(correlationId).revision === snapshot.revision,
      "denied",
      "consumer-stale",
    );
    const tools = discovered.flatMap((entry) => entry.tools);
    if (tools.length === 0) return undefined;
    const configurationDigest = mcpChatConfigurationDigest(snapshot.revision, selection);
    const key = sha256Hex(canonicalise({ configurationDigest, tools }));
    let pending = this.catalogs.get(key);
    if (pending === undefined) {
      pending = initialize(
        this.options,
        discovered,
        snapshot,
        configurationDigest,
        correlationId,
      ).then((catalog) =>
        leasedCatalog(catalog, () => {
          void catalog.close().catch((error: unknown) => {
            diagnostic(this.options, correlationId, error);
          });
        }),
      );
      this.remember(key, pending, correlationId);
    }
    const catalog = await pending;
    requireDispatch(this.isOpen() && !catalog.signal.aborted, "denied", "consumer-stale");
    return catalog;
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(
      [...this.catalogs.values()].map(async (pending) => (await pending).close()),
    );
    this.catalogs.clear();
  }
}
export function createMcpChatCatalogRuntime(options: McpChatCatalogOptions): McpChatCatalogRuntime {
  return new McpChatCatalogManager(options);
}

export function installMcpChatCatalogRuntime(
  deps: UiHandlerDeps,
  log: CatalogLifecycleLogPort,
): UiHandlerDeps {
  const runtime = createMcpChatCatalogRuntime({
    deps,
    log,
    executeMutation: (declaration, args, context, execute, unconfirmed) =>
      executeMcpChatMutation(deps, declaration, args, context, execute, unconfirmed),
  });
  const previousDispose = deps.dispose;
  return Object.assign(deps, {
    mcpChatCatalog: runtime,
    dispose: async (): Promise<void> => {
      try {
        await runtime.close();
      } finally {
        await previousDispose?.();
      }
    },
  });
}
