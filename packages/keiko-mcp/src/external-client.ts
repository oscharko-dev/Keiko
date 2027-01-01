import { WindowsStdioTransport } from "./windows-stdio-transport.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { posix, win32 } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
  SSEClientTransport, // NOSONAR typescript:S1874 -- ADR-0181 explicitly supports opt-in legacy SSE; the SDK documents coexistence during migration.
  SseError,
  type Transport,
} from "@modelcontextprotocol/client";
import {
  DEFAULT_INHERITED_ENV_VARS,
  StdioClientTransport,
} from "@modelcontextprotocol/client/stdio";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ExternalMcpConnection,
  ExternalMcpRefusedTool,
  ExternalMcpTool,
  ManagedMcpInvocationContext,
  ManagedMcpLogPort,
  ManagedMcpFailure,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { isMcpLocalAbsolutePath } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { deepFreeze } from "@oscharko-dev/keiko-contracts/runtime/deep-freeze";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  isLocalDeadlineError,
  localDeadlineError,
  ManagedMcpError,
  noEffectError,
} from "./definitions.js";
import { recordManagedMcp, type ManagedMcpLineDetails } from "./activity.js";
import {
  admitCatalog,
  captured,
  listingFingerprint,
  type AdmittedCatalog,
  type AdmittedTool,
} from "./external-catalog.js";
import { connectCause, failureReason } from "./external-failure.js";
import {
  externalToolValidator,
  installExternalMetadataAdmission,
  type ExternalToolValidator,
} from "./external-metadata.js";
import {
  answerConfirmation,
  type ExternalConfirmationOutcome,
  type ExternalConfirmationResult,
} from "./external-confirmation.js";
import {
  ownedStdioLaunch,
  isNativeMcpLocalAbsolutePath,
  type McpNativeStdioOwner,
  type OwnedStdioLaunch,
} from "./owned-stdio.js";

export type ExternalMcpTransportOptions =
  | {
      readonly kind: "remote";
      readonly url: string;
      readonly transport: "streamable-http" | "sse";
      /** Server composition owns target admission, credential materialization, TLS and egress. */
      readonly fetch: (
        request: RequestInfo | URL,
        init?: RequestInit,
        context?: ManagedMcpInvocationContext,
      ) => Promise<Response>;
    }
  | {
      readonly kind: "local";
      readonly command: readonly [string, ...string[]];
      readonly cwd: string;
      /** Explicit process environment, supplied only after the server admits the launch. */
      readonly environment: Readonly<Record<string, string>>;
      readonly nativeOwner?: McpNativeStdioOwner;
    };
export interface ExternalMcpClientOptions {
  readonly transport: ExternalMcpTransportOptions;
  readonly log: ManagedMcpLogPort;
  readonly correlationId: string;
  readonly signal: AbortSignal;
  /** The tool names the registry allows; a larger server catalog is narrowed to them. */
  readonly allowedTools?: readonly string[] | undefined;
  /** Digest of the server's name: a join key for the lifecycle lines that carries no name. */
  readonly serverDigest?: string | undefined;
}
// Customer MCP servers (Confluence, databases, documentation) answer from seconds to many minutes at
// peak hours, and a slow server is not a broken one (owner decision 2026-12-12): Keiko waits for it
// as it waits for a slow model, and the person can cancel at any time. The bounds below only end a
// server that has clearly gone away, never one that is merely slow.
/**
 * The handshake and first tool listing together, for a server that may be slow to start or to
 * answer: one deadline across both, never one per phase.
 */
export const MCP_EXTERNAL_CONNECT_TIMEOUT_MS = 120_000;
const CONNECT_TIMEOUT_MS = MCP_EXTERNAL_CONNECT_TIMEOUT_MS;
/** The declaration re-check before a call has its own deadline, apart from the call's. */
export const MCP_EXTERNAL_LIST_TIMEOUT_MS = 60_000;
const LIST_TIMEOUT_MS = MCP_EXTERNAL_LIST_TIMEOUT_MS;
/**
 * Calls on one connection re-check the declarations one at a time. A call waits at most this long
 * for the checks ahead of it, then ends with no effect; its own check and its execution allowance
 * start only after that wait, so queueing never eats into the call's thirty minutes.
 */
export const MCP_EXTERNAL_DECLARATION_QUEUE_MAX_MS = 300_000;
const DECLARATION_QUEUE_MAX_MS = MCP_EXTERNAL_DECLARATION_QUEUE_MAX_MS;
/**
 * A call fails after this long without an answer or a progress notification: the same fifteen
 * minutes the model gateway waits for a silent provider (`GATEWAY_SILENCE_FLOOR_MS`)...
 */
export const MCP_EXTERNAL_CALL_IDLE_MS = 900_000;
const CALL_IDLE_TIMEOUT_MS = MCP_EXTERNAL_CALL_IDLE_MS;
/** ...and never runs longer than this, whatever progress it reports: thirty minutes. */
export const MCP_EXTERNAL_CALL_MAX_MS = 1_800_000;
const CALL_MAX_MS = MCP_EXTERNAL_CALL_MAX_MS;
/**
 * A closing connection (a changed server description, a reconnect) lets its running calls finish
 * for up to five minutes before it closes, so a reconnect never waits for a slow call's full budget.
 */
export const MCP_EXTERNAL_DRAIN_MAX_MS = 300_000;
/** The largest result delivered to a model. Larger ones are refused whole, never truncated. */
const RESULT_MAX_BYTES = 1024 * 1024;
/**
 * The largest single stdio frame the transport buffers. It sits far above the result bound on
 * purpose: an oversized line makes the SDK close the shared connection for every consumer, so a
 * result between the two bounds must arrive intact and be refused by `capturedResult` instead.
 */
const STDIO_FRAME_MAX_BYTES = 16 * 1024 * 1024;

function admittedLocalPath(value: string): boolean {
  return isNativeMcpLocalAbsolutePath(value);
}

/**
 * A tool call's HTTP request ends with its call: the SDK's request signal and the connection's own
 * signal end it as before, and the invocation's cancellation and deadline end it too, so a stopped
 * call never keeps a request open on a connection other turns still share.
 */
function boundInit(init: RequestInit | undefined, call: AbortSignal | undefined): RequestInit {
  if (call === undefined) return init ?? {};
  const own = init?.signal ?? undefined;
  return { ...init, signal: own === undefined ? call : AbortSignal.any([own, call]) };
}

interface ConnectAttempt {
  readonly signal: AbortSignal;
  readonly deadline: number;
}

function connectTimeRemaining({ signal, deadline }: ConnectAttempt): number {
  if (signal.aborted) throw noEffectError(failureReason(undefined, signal));
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw noEffectError("deadline-exceeded");
  return remaining;
}

interface TransportAttempt extends ConnectAttempt {
  readonly reportFrameFailure: () => void;
}

function transportFor(
  options: ExternalMcpTransportOptions,
  contexts: AsyncLocalStorage<ManagedMcpInvocationContext>,
  callSignals: AsyncLocalStorage<AbortSignal>,
  stdio: OwnedStdioLaunch | undefined,
  attempt: TransportAttempt,
): Transport {
  if (options.kind === "remote") {
    if (!URL.canParse(options.url)) throw new ManagedMcpError("not-admitted");
    const url = new URL(options.url);
    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.searchParams.has("access_token")
    )
      throw new ManagedMcpError("not-admitted");
    const fetch: typeof globalThis.fetch = (request, init) =>
      options.fetch(request, boundInit(init, callSignals.getStore()), contexts.getStore());
    if (options.transport === "sse") {
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- Explicit compatibility with existing HTTP+SSE MCP servers; new connections default to Streamable HTTP.
      return new SSEClientTransport(url, { fetch }); // NOSONAR typescript:S1874 -- only the explicitly selected legacy transport; Streamable HTTP remains the default.
    }
    return new StreamableHTTPClientTransport(url, {
      fetch,
      reconnectionOptions: {
        maxRetries: 0,
        maxReconnectionDelay: 0,
        initialReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });
  }
  if (stdio === undefined) throw new ManagedMcpError("not-admitted");
  return guardedStdioTransport(stdio, options.cwd, attempt);
}

function guardedStdioTransport(
  stdio: OwnedStdioLaunch,
  cwd: string,
  attempt: TransportAttempt,
): Transport {
  const parameters = {
    command: stdio.command,
    args: stdio.args,
    env: stdio.env,
    cwd,
    stderr: "ignore" as const,
    maxBufferSize: STDIO_FRAME_MAX_BYTES,
  };
  if (stdio.startTree !== undefined) {
    return new WindowsStdioTransport({
      ...parameters,
      launch: stdio,
      reportFrameFailure: attempt.reportFrameFailure,
      admit: (): void => {
        connectTimeRemaining(attempt);
      },
    });
  }
  const transport = new StdioClientTransport(parameters);
  // Keep the SDK's base transport so negotiation still uses its disposable probe sibling. The
  // original transport starts later, after the probe, and must prove its admission again.
  const start = transport.start.bind(transport);
  transport.start = async (): Promise<void> => {
    connectTimeRemaining(attempt);
    await start();
  };
  return transport;
}

function stdioLaunchFor(
  { transport, correlationId }: ExternalMcpClientOptions,
  signal: AbortSignal,
): Promise<OwnedStdioLaunch> | undefined {
  if (transport.kind !== "local") return undefined;
  if (!admittedLocalPath(transport.command[0]) || !admittedLocalPath(transport.cwd))
    throw new ManagedMcpError("not-admitted");
  return ownedStdioLaunch(transport.command, mcpStdioEnvironment(transport), transport.cwd, {
    nativeOwner: transport.nativeOwner,
    correlationId,
    signal,
  });
}

/** Explicit local defaults keep sibling launchers usable without inheriting ambient credentials. */
export function mcpStdioEnvironment(
  options: Extract<ExternalMcpTransportOptions, { readonly kind: "local" }>,
  platform: NodeJS.Platform = process.platform,
  systemRoot: string | undefined = process.env.SYSTEMROOT ?? process.env.SystemRoot,
): Record<string, string> {
  // The SDK merges ambient defaults even with explicit env. Override every inherited key.
  const cleared = Object.fromEntries(DEFAULT_INHERITED_ENV_VARS.map((key) => [key, ""]));
  const home = options.cwd;
  if (platform !== "win32")
    return {
      ...cleared,
      HOME: home,
      TMPDIR: home,
      PATH: [posix.dirname(options.command[0]), "/usr/bin", "/bin"].join(":"),
      ...options.environment,
    };
  if (!isMcpLocalAbsolutePath(systemRoot) || !/^[A-Za-z]:/u.test(systemRoot))
    throw new ManagedMcpError("not-admitted");
  const entries = Object.entries(options.environment);
  const explicit = Object.fromEntries(entries.map(([key, value]) => [key.toUpperCase(), value]));
  if (Object.keys(explicit).length !== entries.length) throw new ManagedMcpError("not-admitted");
  const system32 = win32.join(systemRoot, "System32");
  return {
    ...cleared,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TEMP: home,
    TMP: home,
    SYSTEMROOT: systemRoot,
    WINDIR: systemRoot,
    COMSPEC: win32.join(system32, "cmd.exe"),
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    PATH: [win32.dirname(options.command[0]), system32, systemRoot].join(";"),
    ...explicit,
  };
}

/**
 * One in-flight call's bookkeeping: whether its `tools/call` frame passed the dispatch gate, and
 * how a server confirmation request during it ended.
 */
interface Flight {
  dispatched: boolean;
  /** `pending` from the moment a question arrives, so a second one is declined even before. */
  confirmation?: ExternalConfirmationOutcome | "pending";
  /** The first reason this call's write is not confirmed; a later answer never clears it. */
  unconfirmed?: Exclude<ExternalConfirmationOutcome, "accepted">;
  /** Aborts when the call ends for any reason: a question never outlives its call. */
  readonly ended: AbortController;
  /** The server's idle budget; it rests while the person answers the server's question. */
  idle?: IdleDeadline;
  /** The call's cancellation and deadline together: its `tools/call` request is bound to it. */
  called?: AbortSignal;
}
/**
 * A question this call cannot own alone (a second one, or a legacy one while other calls run):
 * no question can confirm its write any more.
 */
function declineQuestionFor(
  invocation: ManagedMcpInvocationContext,
  flight: Flight,
): ExternalConfirmationResult {
  if (flight.confirmation !== "pending") flight.confirmation = "declined";
  noteUnconfirmed(invocation, flight, "unsupported");
  return { action: "decline" };
}
/** Settlement and the lifecycle line both keep the first reason the write is not confirmed. */
function noteUnconfirmed(
  invocation: ManagedMcpInvocationContext,
  flight: Flight,
  outcome: Exclude<ExternalConfirmationOutcome, "accepted">,
): void {
  flight.unconfirmed ??= outcome;
  invocation.serverRequestUnconfirmed?.(outcome);
}
/** The person answers the call's one question; Keiko's idle budget rests while they read it. */
async function askPerson(
  params: unknown,
  invocation: ManagedMcpInvocationContext,
  flight: Flight,
  signal: AbortSignal,
): Promise<ExternalConfirmationResult> {
  flight.confirmation = "pending";
  flight.idle?.pause();
  try {
    const answered = await answerConfirmation(
      params,
      invocation,
      AbortSignal.any([signal, flight.ended.signal]),
    );
    // A call that already ended counted its open question; a late answer changes nothing.
    if (flight.ended.signal.aborted) return answered.result;
    flight.confirmation = answered.outcome;
    if (answered.outcome !== "accepted") noteUnconfirmed(invocation, flight, answered.outcome);
    return answered.result;
  } finally {
    if (!flight.ended.signal.aborted) flight.idle?.restart();
  }
}
/** The call ended, by a reply or a failure, while the person still had its question: no yes. */
function settleOpenQuestion(invocation: ManagedMcpInvocationContext, flight: Flight): void {
  if (flight.confirmation !== "pending") return;
  flight.confirmation = "cancelled";
  noteUnconfirmed(invocation, flight, "cancelled");
}
function endedDetails(
  details: ManagedMcpLineDetails,
  started: number,
  flight: Flight,
): ManagedMcpLineDetails {
  // A write that lost its confirmation stays unconfirmed in the evidence, whatever came after.
  const confirmation = flight.unconfirmed ?? flight.confirmation;
  return {
    ...details,
    durationMs: Date.now() - started,
    ...(confirmation === undefined ? {} : { confirmation: settledOutcome(confirmation) }),
  };
}

/**
 * The server's idle budget for one call. Progress restarts it; a question the person is answering
 * pauses it, since the server is waiting for the person, not hanging.
 */
class IdleDeadline {
  readonly #controller = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  constructor(private readonly ms: number) {
    this.restart();
  }
  get signal(): AbortSignal {
    return this.#controller.signal;
  }
  restart(): void {
    this.pause();
    this.#timer = setTimeout(() => {
      this.#controller.abort(new ManagedMcpError("deadline-exceeded"));
    }, this.ms);
  }
  pause(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
/** The call's hard cap: armed once at dispatch, never restarted by progress or a question. */
class CallCap {
  readonly #controller = new AbortController();
  readonly #timer: NodeJS.Timeout;
  constructor(ms: number) {
    this.#timer = setTimeout(() => {
      this.#controller.abort(new ManagedMcpError("deadline-exceeded"));
    }, ms);
  }
  get signal(): AbortSignal {
    return this.#controller.signal;
  }
  clear(): void {
    clearTimeout(this.#timer);
  }
}
/** A server asks at most once per call; a second request in the same call is declined. */
const CONFIRMATION_MAX_ROUNDS = 2;
/** How long a person may take to answer a server's confirmation, as long as a Chat approval lives. */
const CONFIRMATION_WAIT_MAX_MS = 3_600_000;

/** Reject when `signal` aborts first; the wait itself never outlives the call it belongs to. */
async function abortable<T>(wait: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void wait.catch(() => undefined);
    throw noEffectError(failureReason(undefined, signal));
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      reject(noEffectError(failureReason(undefined, signal)));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([wait, aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

// Each internal timer has a distinct closed reason. AbortSignal.any retains the first
// one even when the caller cancels during SDK cleanup.
function deadlineWon(combined: AbortSignal, ...timers: readonly AbortSignal[]): boolean {
  return (
    combined.aborted &&
    timers.some((timer) => timer.aborted && Object.is(combined.reason, timer.reason))
  );
}

/** The bounded admission phase of a call: its wait for the declaration checks ahead of it. */
async function awaitDeclarationTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  const queue = new AbortController();
  const timer = setTimeout(() => {
    queue.abort(new ManagedMcpError("deadline-exceeded"));
  }, DECLARATION_QUEUE_MAX_MS);
  const waiting = AbortSignal.any([signal, queue.signal]);
  try {
    await abortable(previous, waiting);
  } catch (error) {
    // The queue's own deadline: the server was never asked, so it is no evidence that it hangs.
    if (deadlineWon(waiting, queue.signal)) throw localDeadlineError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

class ExternalClient implements ExternalMcpConnection {
  /** `#installDispatchGate` consults `beforeDispatch` before a `tools/call` frame leaves. */
  readonly dispatchGate = true as const;
  readonly #contexts = new AsyncLocalStorage<ManagedMcpInvocationContext>();
  /** Set only while a `tools/call` frame is sent, so no other frame inherits a call's signal. */
  readonly #callSignals = new AsyncLocalStorage<AbortSignal>();
  readonly #client = new Client(
    { name: "keiko", version: "1" },
    {
      // A server may ask the person a yes/no question before it writes (an MCP elicitation). Keiko
      // answers only inside a call whose caller can ask the person, and declines every other one.
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: "auto", probe: { maxRetries: 0 } },
      inputRequired: { autoFulfill: true, maxRounds: CONFIRMATION_MAX_ROUNDS },
      listMaxPages: 4,
    },
  );
  readonly #transport: Transport;
  readonly #allowed: ReadonlySet<string> | undefined;
  readonly #validators = new Map<string, ExternalToolValidator>();
  /** In-flight calls by their invocation context, for a confirmation request to find its call. */
  readonly #flights = new Map<ManagedMcpInvocationContext, Flight>();
  #tools: readonly AdmittedTool[] = [];
  #refused: readonly ExternalMcpRefusedTool[] = [];
  #digest = sha256Hex("[]");
  #fingerprint = "";
  /** Aborts only when the connection is closed: it is what in-flight calls are bound to. */
  readonly #lifetime = new AbortController();
  /** Aborts as soon as consumers must stop using the connection, including on descriptor drift. */
  readonly #retired = new AbortController();
  #closed = false;
  /** The SDK owns the transport only once its handshake attached it; before that, Keiko does. */
  #connected = false;
  #drifted = false;
  #inflight = 0;
  readonly #drainWaiters: (() => void)[] = [];
  #closing: Promise<void> | undefined;
  #sdkConnect: Promise<void> | undefined;
  #ownerRelease: Promise<void> | undefined;
  readonly #releaseOwner: OwnedStdioLaunch["releaseOwner"];
  #metadataTail: Promise<void> = Promise.resolve();
  readonly #abort = (): void => {
    void this.close().catch(() => undefined);
  };
  constructor(
    private readonly options: ExternalMcpClientOptions,
    stdio: OwnedStdioLaunch | undefined,
    private readonly attempt: ConnectAttempt,
  ) {
    this.#releaseOwner = stdio?.releaseOwner;
    this.#transport = transportFor(options.transport, this.#contexts, this.#callSignals, stdio, {
      ...attempt,
      signal: this.attemptSignal,
      reportFrameFailure: (): void => {
        this.line("failed", "protocol-error");
      },
    });
    this.#allowed = options.allowedTools === undefined ? undefined : new Set(options.allowedTools);
    installExternalMetadataAdmission(
      this.#transport,
      (error) => {
        this.#abortAll(error);
        void this.close().catch(() => undefined);
      },
      (refused) => {
        this.#refused = deepFreeze(refused);
      },
    );
    this.#client.onerror = (error): void => {
      // The legacy EventSource otherwise reconnects with stale session/catalog state.
      // A POST rejection is not a stream loss and must not close other consumers.
      if (!(error instanceof SseError) || this.#closed) return;
      this.line("failed", "closed");
      this.#abortAll(new ManagedMcpError("closed"));
      void this.close().catch(() => undefined);
    };
    this.#client.onclose = (): void => {
      this.#closed = true;
      this.#abortAll(new ManagedMcpError("closed"));
      void this.#discardStdioOwner().catch(() => undefined);
    };
    this.#client.setNotificationHandler("notifications/tools/list_changed", () => {
      this.#retire();
    });
    this.#client.setRequestHandler("elicitation/create", (request, ctx) =>
      this.#confirm(request.params, ctx.mcpReq.signal),
    );
    this.#installDispatchGate();
  }
  /**
   * A 2026-07-28 server asks inside the call's own async context. A legacy server's request arrives
   * outside it; it belongs to a call only when exactly one call is in flight, else it is declined.
   */
  #confirmingCall(): ManagedMcpInvocationContext | undefined {
    const current = this.#contexts.getStore();
    if (current !== undefined) return current;
    const inflight = [...this.#flights.keys()];
    return inflight.length === 1 ? inflight[0] : undefined;
  }
  async #confirm(params: unknown, signal: AbortSignal): Promise<ExternalConfirmationResult> {
    const invocation = this.#confirmingCall();
    const flight = invocation === undefined ? undefined : this.#flights.get(invocation);
    if (invocation === undefined || flight === undefined)
      return this.#declineUnowned(params, signal);
    // One question per call, reserved before its answer: a second one is declined at once.
    if (flight.confirmation !== undefined) return declineQuestionFor(invocation, flight);
    return askPerson(params, invocation, flight, signal);
  }
  /**
   * A legacy question no single call owns is declined, and every call in flight loses its
   * confirmation: whichever call it was about, that call's reply is no confirmed write.
   */
  async #declineUnowned(params: unknown, signal: AbortSignal): Promise<ExternalConfirmationResult> {
    for (const [invocation, flight] of this.#flights) declineQuestionFor(invocation, flight);
    return (await answerConfirmation(params, undefined, signal)).result;
  }
  get signal(): AbortSignal {
    return this.#retired.signal;
  }
  get tools(): readonly ExternalMcpTool[] {
    return this.#tools;
  }
  get windowsTracked(): true | undefined {
    return this.#transport instanceof WindowsStdioTransport && this.#transport.tracked
      ? true
      : undefined;
  }
  get refusedTools(): readonly ExternalMcpRefusedTool[] {
    return this.#refused;
  }
  /** Every cause that can end an attempt, for classifying a failed connect. */
  get attemptSignal(): AbortSignal {
    return AbortSignal.any([this.attempt.signal, this.#lifetime.signal]);
  }
  #abortAll(reason: ManagedMcpError): void {
    this.#lifetime.abort(reason);
    this.#retired.abort(reason);
  }
  /**
   * The catalog moved: consumers stop using this connection and no new call is dispatched, but a
   * call whose frame already left the process keeps its transport until it settles, so a write in
   * flight is not cancelled into an unknown state. The connection then closes.
   */
  #retire(): void {
    if (this.#drifted) return;
    this.#drifted = true;
    this.#retired.abort(new ManagedMcpError("descriptor-drift"));
    void this.close().catch(() => undefined);
  }
  #installDispatchGate(): void {
    const send = this.#transport.send.bind(this.#transport);
    this.#transport.send = (message, sendOptions): ReturnType<Transport["send"]> => {
      if (!("method" in message) || message.method !== "tools/call")
        return send(message, sendOptions);
      const context = this.#admittedDispatch();
      if (context === undefined) return Promise.reject(noEffectError("not-admitted"));
      const called = this.#flights.get(context)?.called ?? context.signal;
      return this.#callSignals.run(called, () => send(message, sendOptions));
    };
  }
  /** The call whose `tools/call` frame may leave now, or undefined when it must not. */
  #admittedDispatch(): ManagedMcpInvocationContext | undefined {
    const context = this.#contexts.getStore();
    if (
      this.#closed ||
      this.#drifted ||
      context === undefined ||
      context.signal.aborted ||
      !context.beforeEffect() ||
      context.beforeDispatch?.() === false
    )
      return undefined;
    return context;
  }
  /** One lifecycle line; the digests are join keys and carry no server or tool name. */
  private line(
    phase: "listed" | "started" | "completed" | "failed",
    reason: ManagedMcpFailure | "none" = "none",
    details: ManagedMcpLineDetails = {},
    correlationId: string = this.options.correlationId,
  ): void {
    recordManagedMcp(
      this.options.log,
      correlationId,
      phase,
      this.#tools.length,
      this.#digest,
      reason,
      {
        ...(this.options.serverDigest === undefined
          ? {}
          : { serverDigest: this.options.serverDigest }),
        ...details,
      },
    );
  }
  async connect(): Promise<void> {
    this.options.signal.addEventListener("abort", this.#abort, { once: true });
    const signal = this.attemptSignal;
    const attempt = { ...this.attempt, signal };
    const remaining = connectTimeRemaining(attempt);
    // The SDK can miss an abort that lands before its first request is dispatched (it then sends
    // into a transport that is already closing); the wait itself must still end with the abort.
    this.#sdkConnect = this.#client.connect(this.#transport, {
      signal,
      timeout: remaining,
    });
    await abortable(this.#sdkConnect, signal);
    this.#connected = true;
    const listed = await abortable(this.#listWithin(signal, connectTimeRemaining(attempt)), signal);
    connectTimeRemaining(attempt);
    const catalog = admitCatalog(listed.tools, this.#allowed);
    this.#install(catalog, listingFingerprint(listed.tools));
    const processOwner = process.platform === "win32" ? "windows-job" : "posix-process-group";
    this.line("listed", "none", {
      ...(this.options.transport.kind === "local" &&
      !(this.#transport instanceof WindowsStdioTransport && this.#transport.tracked)
        ? { processOwner }
        : {}),
      omittedToolCount: catalog.omitted,
      refusedToolCount: this.#refused.length,
      truncatedDescriptionCount: catalog.truncated,
    });
  }
  /** Validators are built once per catalog, not once per call. */
  #install(catalog: AdmittedCatalog, fingerprint: string): void {
    this.#tools = catalog.tools;
    this.#digest = catalog.digest;
    this.#fingerprint = fingerprint;
    this.#validators.clear();
    for (const tool of catalog.tools) {
      const inputSchema: CatalogJsonObject = tool.inputSchema;
      this.#validators.set(tool.name, externalToolValidator(inputSchema));
    }
  }
  async call(
    name: string,
    argumentsValue: CatalogJsonObject,
    context: ManagedMcpInvocationContext,
  ): Promise<CatalogJsonObject> {
    const tool = this.#tools.find((candidate) => candidate.name === name);
    // No deadline is shared with the declaration check: the SDK enforces one per request below.
    const signal = AbortSignal.any([context.signal, this.options.signal, this.#lifetime.signal]);
    if (this.#drifted) throw noEffectError("descriptor-drift");
    const validator = this.#validators.get(name);
    if (
      this.#closed ||
      tool === undefined ||
      validator === undefined ||
      signal.aborted ||
      !context.beforeEffect()
    )
      throw noEffectError("not-admitted");
    const args = captured(argumentsValue, RESULT_MAX_BYTES);
    const validation = await validator.validate(args);
    if (validation.issues !== undefined) throw noEffectError("invalid-arguments");
    return this.#dispatch(tool, args, context, signal);
  }
  async #dispatch(
    tool: AdmittedTool,
    args: CatalogJsonObject,
    context: ManagedMcpInvocationContext,
    signal: AbortSignal,
  ): Promise<CatalogJsonObject> {
    const flight: Flight = { dispatched: false, ended: new AbortController() };
    const invocation = gatedOnce(context, signal, flight);
    const details = {
      toolDigest: sha256Hex(tool.name),
      requestBytes: Buffer.byteLength(JSON.stringify(args), "utf8"),
      invocationId: context.invocationId,
    };
    const started = Date.now();
    this.line("started", "none", details, context.correlationId);
    this.#inflight++;
    this.#flights.set(invocation, flight);
    const ended = (): ManagedMcpLineDetails => endedDetails(details, started, flight);
    try {
      const data = await this.#exchange(tool, args, invocation, flight, signal);
      settleOpenQuestion(invocation, flight);
      this.line(
        "completed",
        "none",
        { ...ended(), dispatched: true, resultBytes: data.bytes },
        context.correlationId,
      );
      return data.value;
    } catch (error) {
      settleOpenQuestion(invocation, flight);
      const reason = failureReason(error, signal);
      const effect = flight.dispatched ? "possible" : "none";
      this.line(
        "failed",
        reason,
        { ...ended(), dispatched: flight.dispatched, effect },
        context.correlationId,
      );
      throw isLocalDeadlineError(error)
        ? localDeadlineError()
        : new ManagedMcpError(reason, undefined, effect);
    } finally {
      flight.idle?.pause();
      flight.ended.abort();
      this.#flights.delete(invocation);
      this.#leave();
    }
  }
  async #exchange(
    tool: AdmittedTool,
    args: CatalogJsonObject,
    invocation: ManagedMcpInvocationContext,
    flight: Flight,
    signal: AbortSignal,
  ): Promise<{ readonly value: CatalogJsonObject; readonly bytes: number }> {
    await this.#contexts.run(invocation, () => this.verifyDeclarations(signal));
    // A person answering the server's confirmation gets as long as a Chat approval lives.
    const cap =
      invocation.confirmServerRequest === undefined
        ? CALL_MAX_MS
        : CALL_MAX_MS + CONFIRMATION_WAIT_MAX_MS;
    const idle = new IdleDeadline(CALL_IDLE_TIMEOUT_MS);
    flight.idle = idle;
    // Keiko owns the call's hard cap, armed at dispatch: the SDK restarts its request timer on every
    // progress notification and checks its total only at the next one, so a server that reports
    // progress and then falls silent would outlive the cap. Progress never moves this deadline.
    const hard = new CallCap(cap);
    const called = AbortSignal.any([signal, idle.signal, hard.signal]);
    flight.called = called;
    try {
      const result = await this.#contexts.run(invocation, () =>
        this.#client.callTool(
          { name: tool.name, arguments: args },
          {
            // Pin the admitted definition: SDK HEADER_MISMATCH recovery must never replay effects.
            toolDefinition: tool,
            signal: called,
            // Keiko's own idle budget ends a silent server; it rests while the person answers the
            // server's question. Progress restarts it; Keiko's hard cap above bounds the whole call.
            timeout: cap,
            resetTimeoutOnProgress: true,
            onprogress: (): void => {
              if (flight.confirmation !== "pending") idle.restart();
            },
            maxTotalTimeout: cap,
          },
        ),
      );
      return capturedResult(result);
    } catch (error) {
      const expired = deadlineWon(called, idle.signal, hard.signal);
      throw expired ? new ManagedMcpError("deadline-exceeded") : error;
    } finally {
      hard.clear();
    }
  }
  #leave(): void {
    this.#inflight--;
    if (this.#inflight > 0) return;
    for (const wake of this.#drainWaiters.splice(0)) wake();
  }
  /** Resolves when no call is in flight, or after the longest a call can last. */
  async #drain(): Promise<void> {
    if (this.#inflight === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const idle = new Promise<void>((resolve) => {
      this.#drainWaiters.push(resolve);
      timer = setTimeout(resolve, MCP_EXTERNAL_DRAIN_MAX_MS);
    });
    try {
      await idle;
    } finally {
      clearTimeout(timer);
    }
  }
  /**
   * The server's complete tool listing under ONE deadline. The SDK bounds each page of a paginated
   * listing on its own and reads up to `listMaxPages` pages, so its own bound alone would let a
   * slow server take that many times longer (CodeRabbit review 2026-12-12). The deadline ends as a
   * typed `deadline-exceeded`; a caller's abort keeps its own error.
   */
  async #listWithin(
    signal: AbortSignal,
    deadlineMs: number,
    cacheMode?: "bypass",
  ): Promise<Awaited<ReturnType<Client["listTools"]>>> {
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort(new ManagedMcpError("deadline-exceeded"));
    }, deadlineMs);
    const listing = AbortSignal.any([signal, deadline.signal]);
    try {
      return await this.#client.listTools(undefined, {
        ...(cacheMode === undefined ? {} : { cacheMode }),
        signal: listing,
        timeout: deadlineMs,
        maxTotalTimeout: deadlineMs,
      });
    } catch (error) {
      throw deadlineWon(listing, deadline.signal)
        ? new ManagedMcpError("deadline-exceeded")
        : error;
    } finally {
      clearTimeout(timer);
    }
  }
  private async verifyDeclarations(signal: AbortSignal): Promise<void> {
    const previous = this.#metadataTail;
    let release: () => void = (): void => undefined;
    const slot = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A cancelled waiter releases its slot, but its successor still waits for every predecessor.
    this.#metadataTail = previous.then(() => slot);
    try {
      await awaitDeclarationTurn(previous, signal);
      await this.readDeclarations(signal);
    } finally {
      release();
    }
  }
  private async readDeclarations(signal: AbortSignal): Promise<void> {
    const listed = await this.#listWithin(signal, LIST_TIMEOUT_MS, "bypass");
    const fingerprint = listingFingerprint(listed.tools);
    if (fingerprint === this.#fingerprint) return;
    // A reordered but equal catalog must not retire the connection: compare the admitted digest.
    if (admitCatalog(listed.tools, this.#allowed).digest !== this.#digest) {
      this.#retire();
      throw noEffectError("descriptor-drift");
    }
    this.#fingerprint = fingerprint;
  }
  async close(): Promise<void> {
    this.#closing ??= this.#shutdown();
    await this.#closing;
  }
  async #shutdown(): Promise<void> {
    // After drift, calls already dispatched finish first; every other close is immediate.
    if (this.#drifted && !this.#closed) await this.#drain();
    this.#closed = true;
    this.#abortAll(new ManagedMcpError("closed"));
    this.options.signal.removeEventListener("abort", this.#abort);
    await this.disconnect();
  }
  #discardStdioOwner(): Promise<void> {
    const release = this.#releaseOwner;
    if (release === undefined) return Promise.resolve();
    // Cancellation can settle our wait before the SDK has reaped its stdio version-probe sibling.
    // Keep the private executable until the real SDK connection attempt has finished.
    this.#ownerRelease ??=
      this.#sdkConnect === undefined ? release() : this.#sdkConnect.then(release, release);
    return this.#ownerRelease;
  }

  private async disconnect(): Promise<void> {
    try {
      // The version probe may not have attached the transport to the client. Both closes run
      // even when the first fails, so a failed transport close never leaves the client open.
      const closes = await Promise.allSettled([
        this.#connected ? Promise.resolve() : this.#transport.close(),
        this.#client.close(),
      ]);
      if (closes.some((close) => close.status === "rejected")) {
        this.line("failed", "closed");
        throw new ManagedMcpError("closed");
      }
      this.line("completed", "closed");
    } finally {
      await this.#discardStdioOwner();
    }
  }
}

/** A question still open when the call's line is written ended with the call. */
function settledOutcome(
  confirmation: ExternalConfirmationOutcome | "pending",
): ExternalConfirmationOutcome {
  return confirmation === "pending" ? "cancelled" : confirmation;
}

/** The result is bounded after the frame was read, so an oversized one never closes the stream. */
function capturedResult(result: unknown): {
  readonly value: CatalogJsonObject;
  readonly bytes: number;
} {
  const text = JSON.stringify(result);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > RESULT_MAX_BYTES) throw new ManagedMcpError("result-too-large");
  return { value: deepFreeze(JSON.parse(text) as CatalogJsonObject), bytes };
}

/** No fallback or tool replay: the selected transport negotiates supported protocol revisions. */
/**
 * The call's context for the SDK. An answered confirmation resends the call, so the caller's
 * dispatch gate is asked only once and its answer is reused for the retry.
 */
function gatedOnce(
  context: ManagedMcpInvocationContext,
  signal: AbortSignal,
  flight: Flight,
): ManagedMcpInvocationContext {
  let released: boolean | undefined;
  return {
    ...context,
    signal,
    beforeDispatch: (): boolean => {
      released ??= context.beforeDispatch?.() !== false;
      flight.dispatched ||= released;
      return released;
    },
  };
}
/**
 * A failed attempt's cleanup is bounded too, so a transport that will not close never keeps the
 * attempt pending; the close itself still runs to its end in the background.
 */
export const MCP_EXTERNAL_CLEANUP_MAX_MS = 10_000;
async function boundedCleanup(client: ExternalClient): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, MCP_EXTERNAL_CLEANUP_MAX_MS);
  });
  try {
    await Promise.race([client.close().catch(() => undefined), bound]);
  } finally {
    clearTimeout(timer);
  }
}
export async function connectExternalMcp(
  options: ExternalMcpClientOptions,
): Promise<ExternalMcpConnection> {
  if (options.signal.aborted) throw new ManagedMcpError("aborted");
  // One deadline across custody, transport start, handshake, initialization and the first list.
  // The SDK's timeout alone does not bound a transport start or an unanswered notification.
  const startup = new AbortController();
  const attempt = {
    signal: AbortSignal.any([options.signal, startup.signal]),
    deadline: Date.now() + CONNECT_TIMEOUT_MS,
  };
  const timer = setTimeout(() => {
    startup.abort(noEffectError("deadline-exceeded"));
  }, CONNECT_TIMEOUT_MS);
  let client: ExternalClient | undefined;
  async function open(): Promise<ExternalClient> {
    const stdio = await stdioLaunchFor(options, attempt.signal);
    try {
      connectTimeRemaining(attempt);
      client = new ExternalClient(options, stdio, attempt);
    } catch (error) {
      await stdio?.releaseOwner?.();
      throw error;
    }
    await client.connect();
    return client;
  }
  try {
    return await abortable(open(), attempt.signal);
  } catch (error) {
    const signal = client?.attemptSignal ?? attempt.signal;
    const failure = failureReason(error, signal);
    if (client === undefined && failure !== "aborted" && failure !== "deadline-exceeded")
      throw error;
    const refusal = recordConnectFailure(options, error, signal, failure);
    if (client !== undefined) await boundedCleanup(client);
    throw refusal;
  } finally {
    clearTimeout(timer);
  }
}

function recordConnectFailure(
  options: ExternalMcpClientOptions,
  error: unknown,
  signal: AbortSignal,
  failure: ManagedMcpFailure,
): ManagedMcpError {
  const reason =
    failure === "deadline-exceeded" || failure === "aborted" ? failure : "protocol-error";
  const cause = connectCause(error, signal);
  recordManagedMcp(options.log, options.correlationId, "failed", 0, sha256Hex("[]"), reason, {
    connectCause: cause,
    ...(options.serverDigest === undefined ? {} : { serverDigest: options.serverDigest }),
  });
  return new ManagedMcpError(reason, undefined, "possible", cause);
}
