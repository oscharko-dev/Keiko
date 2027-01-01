import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { InputError } from "@oscharko-dev/keiko-security/owner-private-state";
import {
  createAskHumanHttpHandler,
  serveAskHumanStdio,
  type AskHumanMcpOptions,
} from "@oscharko-dev/keiko-mcp";
import { recordEdge, type EdgeReason } from "./activity.js";
import { publishServingProcess, withdrawServingProcess } from "./capabilities.js";
import type { Configuration } from "./config.js";
import { httpSecret } from "./credentials.js";
import { listenOnLoopback } from "./loopback.js";
import { createPageChannel } from "./page-channel.js";
import { createLocalRequests, localForms, type LocalRequests } from "./requests.js";
import { holdServingLock, openLocalState, type LocalState } from "./state.js";

interface Stdio {
  readonly input: Readable;
  readonly output: Writable;
}

export interface StandaloneService {
  readonly port: number;
  readonly inputClosed: Promise<void>;
  readonly close: () => Promise<void>;
}

interface Startup {
  readonly config: Configuration;
  readonly correlationId: string;
  readonly version: string;
  readonly streams?: Stdio;
  readonly report?: (event: ServerLogEvent) => void;
}

function recordProtocolFailure(
  state: LocalState,
  parentCorrelationId: string,
  error: unknown,
): void {
  recordEdge(state.log, {
    phase: "failed",
    reason: "protocol",
    parentCorrelationId,
    errorKind: "unavailable",
    error,
  });
}

function toolOptions(
  state: LocalState,
  startup: Startup,
  requests: LocalRequests,
  refuse: (reason: EdgeReason) => void,
): AskHumanMcpOptions {
  return {
    version: startup.version,
    ask: requests.ask,
    status: requests.status,
    ...(startup.config.preferForm ? { form: localForms(state, requests) } : {}),
    onProtocolError: (error): void => {
      if (error === undefined) refuse("protocol");
      else recordProtocolFailure(state, startup.correlationId, error);
    },
  };
}

interface ListenerInput {
  readonly state: LocalState;
  readonly startup: Startup;
  readonly instance: string;
  readonly requests: LocalRequests;
  readonly refuse: (reason: EdgeReason) => void;
  readonly mcp: ReturnType<typeof createAskHumanHttpHandler> | undefined;
  readonly signalStop: () => void;
}

function listenerOptions(input: ListenerInput): Parameters<typeof listenOnLoopback>[0] {
  const { state, startup, instance, requests, refuse, mcp } = input;
  const failure = (error: unknown, fatal: boolean): void => {
    recordProtocolFailure(state, startup.correlationId, error);
    if (fatal) input.signalStop();
  };
  return {
    port: startup.config.port,
    instance,
    page: createPageChannel({
      db: state.db,
      instance,
      readOpen: requests.readOpen,
      respond: requests.respond,
      retryDraft: requests.retryDraft,
      refuse,
      onFailure: (error): void => {
        failure(error, false);
      },
      clock: Date.now,
    }),
    refuse,
    readSecret: () => httpSecret(state.db),
    onFailure: failure,
    ...(mcp === undefined ? {} : { mcp }),
  };
}

async function startService(
  state: LocalState,
  startup: Startup,
  step: { reason: EdgeReason },
): Promise<StandaloneService> {
  const { config, correlationId } = startup;
  step.reason = "recover";
  const instance = randomUUID();
  const requests = createLocalRequests(state, config.requestsPerRun);
  const ending = new AbortController();
  const inputClosed = once(ending.signal, "abort").then(() => undefined);
  const signalStop = ending.abort.bind(ending);
  const refuse = (reason: EdgeReason): void => {
    recordEdge(state.log, { phase: "refused", reason, parentCorrelationId: correlationId });
  };
  const options = toolOptions(state, startup, requests, refuse);
  const mcp = config.transport === "http" ? createAskHumanHttpHandler(options) : undefined;
  if (mcp !== undefined) httpSecret(state.db);
  await requests.recover(correlationId);
  step.reason = "listen";
  const listener = await listenOnLoopback(
    listenerOptions({
      state,
      startup,
      instance,
      requests,
      refuse,
      mcp,
      signalStop,
    }),
  );
  try {
    step.reason = "publish";
    publishServingProcess(state.db, { instance, port: listener.port });
    const stdio =
      config.transport === "stdio"
        ? serveAskHumanStdio(options, startup.streams, signalStop)
        : undefined;
    const transport: ActiveTransport = { stdio, listener, requests, state, instance };
    return { port: listener.port, inputClosed, close: () => closeTransport(transport) };
  } catch (error) {
    await listener.close();
    throw error;
  }
}

interface ActiveTransport {
  readonly stdio: ReturnType<typeof serveAskHumanStdio> | undefined;
  readonly listener: Awaited<ReturnType<typeof listenOnLoopback>>;
  readonly requests: LocalRequests;
  readonly state: LocalState;
  readonly instance: string;
}

async function closeTransport({
  stdio,
  listener,
  requests,
  state,
  instance,
}: ActiveTransport): Promise<void> {
  try {
    await stdio?.close();
  } finally {
    try {
      await listener.close();
    } finally {
      await requests.drain();
      withdrawServingProcess(state.db, instance);
    }
  }
}

function managedService(
  service: StandaloneService,
  state: LocalState,
  lock: ReturnType<typeof holdServingLock>,
  correlationId: string,
): StandaloneService {
  let stopping: Promise<void> | undefined;
  const stop = async (): Promise<void> => {
    try {
      await service.close();
      recordEdge(state.log, { phase: "stopped", correlationId });
    } catch (error) {
      recordEdge(state.log, {
        phase: "failed",
        reason: "shutdown",
        correlationId,
        errorKind: "unavailable",
        error,
      });
      throw error;
    } finally {
      try {
        lock.close();
      } finally {
        state.close();
      }
    }
  };
  return { ...service, close: (): Promise<void> => (stopping ??= stop()) };
}

export async function serveStandalone(startup: Startup): Promise<StandaloneService> {
  const { config, correlationId } = startup;
  const state = openLocalState(config.stateDir, correlationId, startup.report);
  let lock: ReturnType<typeof holdServingLock> | undefined;
  const step: { reason: EdgeReason } = { reason: "writer-lock" };
  try {
    lock = holdServingLock(state, correlationId);
    const service = await startService(state, startup, step);
    recordEdge(state.log, { phase: "started", correlationId });
    return managedService(service, state, lock, correlationId);
  } catch (error) {
    if (lock !== undefined || !(error instanceof InputError)) {
      recordEdge(state.log, {
        phase: "failed",
        reason: step.reason,
        correlationId,
        errorKind: "unavailable",
        error,
      });
    }
    try {
      lock?.close();
    } finally {
      state.close();
    }
    throw error;
  }
}
