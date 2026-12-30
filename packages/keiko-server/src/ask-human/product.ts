import { waitingForChatInformation, type InformationWait } from "./execution-clock.js";
import { eachInSequence } from "../sequential.js";
import {
  createAskHumanOwner,
  type AskHumanCallContext,
  type AskHumanLogSink,
  type AskHumanOwner,
  type AskHumanOwnerOptions,
  type AskHumanStore,
  type HumanChannel,
} from "@oscharko-dev/keiko-ask-human";
import {
  ASK_HUMAN_NO_INFORMATION_INSTRUCTION,
  ASK_HUMAN_PRODUCT_ENABLED,
  type AskHumanCallResult,
  type AskHumanRespondOutcome,
  type AskHumanResponse,
  type AskHumanResumption,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { recordAskHumanSetting } from "./settings-log.js";
import { recordWorkbenchContinuation, type WorkbenchContinuationPhase } from "./workbench-log.js";
import { canDeliverProductAnswer } from "./result-capacity.js";
import { redactAppSessionProof } from "../coding-app-session/sessionCookie.js";
import type { UiHandlerDeps } from "../deps.js";
import { processServerLogSink } from "../process-log-sink.js";
import { currentRedactionSecrets } from "../redaction-secrets.js";
import type { AskHumanWindow, ScopedAskHumanRun, UiAskHumanStore } from "./store.js";

type Listener = (window: AskHumanWindow) => void;
export type AskHumanTurn = AskHumanCallContext & ScopedAskHumanRun;

interface ProductOptions {
  readonly store: UiAskHumanStore;
  readonly log: AskHumanLogSink;
  readonly secrets: () => readonly string[];
  readonly contentPolicy?: AskHumanOwnerOptions["contentPolicy"];
}

export interface ProductAskHuman {
  readonly store: UiAskHumanStore;
  readonly closeInterrupted: () => Promise<void>;
  readonly isEnabled: () => boolean;
  readonly setEnabled: (
    enabled: boolean,
    correlationId: string,
    isCurrent: () => boolean,
  ) => boolean;
  readonly ask: (
    turn: AskHumanTurn,
    input: unknown,
    isCurrent?: () => boolean,
  ) => Promise<AskHumanCallResult>;
  readonly status: (
    turn: AskHumanTurn,
    requestId: string,
    isCurrent?: () => boolean,
  ) => Promise<AskHumanResumption>;
  readonly respond: (
    request: Parameters<AskHumanOwner["respond"]>[0] & AskHumanWindow,
    response: AskHumanResponse,
    isCurrent: () => boolean,
  ) => Promise<AskHumanRespondOutcome>;
  readonly recordWorkbench: (
    runId: string,
    requestId: string,
    phase: WorkbenchContinuationPhase,
  ) => void;
  readonly endRun: (turn: AskHumanTurn) => Promise<void>;
  readonly interruptRequest: (turn: AskHumanTurn, requestId: string) => Promise<void>;
  readonly observe: (listener: Listener) => () => void;
}

function windowChannel(store: UiAskHumanStore): {
  readonly channel: HumanChannel;
  readonly observe: ProductAskHuman["observe"];
} {
  const listeners = new Set<Listener>();
  const publish = async (requestId: string, event: keyof InformationWait): Promise<void> => {
    const window = await store.window(requestId);
    if (window === undefined) return;
    if (window.surface === "chat") {
      const request = await store.readRequest(requestId);
      if (request) waitingForChatInformation(store, request.runId, requestId, event);
    }
    const observed = await Promise.allSettled(
      Array.from(listeners, (listener) => Promise.resolve(window).then(listener)),
    );
    if (observed.some(({ status }) => status === "rejected"))
      throw new Error("An Ask Human window could not be notified.");
  };
  return {
    channel: {
      present: ({ requestId }) => publish(requestId, "begin"),
      withdraw: (id) => publish(id, "finish"),
    },
    observe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

async function status(
  store: UiAskHumanStore,
  owner: AskHumanOwner,
  turn: AskHumanTurn,
  requestId: string,
): Promise<AskHumanResumption> {
  const request = await store.readRequest(requestId);
  const window = await store.window(requestId);
  if (
    store.detached(requestId) ||
    request?.surface !== turn.surface ||
    request.runId !== turn.runId ||
    window?.scopeId !== turn.scopeId ||
    (await store.readRun(turn))?.state === "ended"
  ) {
    return {
      resumed: false,
      result: {
        status: "unknown_request",
        requestId,
        instruction: ASK_HUMAN_NO_INFORMATION_INSTRUCTION,
      },
    };
  }
  return owner.resume({ surface: turn.surface, requestId, correlationId: turn.correlationId });
}

// The owner retries decisions on a stale revision. Recheck the scope on each read.
function pairedRequestStore(
  store: UiAskHumanStore,
  target: AskHumanWindow,
  isCurrent: () => boolean,
): AskHumanStore {
  return {
    ...store,
    readRequest: async (id): ReturnType<AskHumanStore["readRequest"]> => {
      const request = await store.readRequest(id);
      if (request === undefined) return undefined;
      const source = await store.window(id);
      return source?.surface === target.surface && source.scopeId === target.scopeId
        ? request
        : undefined;
    },
    commitAuthorized: (change) => store.commitHuman(change, isCurrent),
  };
}

export function createProductAskHuman(options: ProductOptions): ProductAskHuman {
  const { store, log, secrets, contentPolicy } = options;
  const { channel, observe } = windowChannel(store);
  const owner = (
    state: AskHumanStore = store,
    responseAuthorityCurrent?: () => boolean,
  ): AskHumanOwner =>
    createAskHumanOwner({
      store: state,
      channel,
      log,
      secrets: secrets(),
      redactTransportProof: redactAppSessionProof,
      canDeliverAnswer: canDeliverProductAnswer,
      responseAuthorityCurrent,
      ...(contentPolicy === undefined ? {} : { contentPolicy }),
    });
  return {
    store,
    closeInterrupted: async (): Promise<void> => {
      await eachInSequence(store.interrupted(), async ({ surface, runId, correlationId }) => {
        await owner().endRun({ surface, runId, correlationId });
      });
    },
    isEnabled: store.readEnabled,
    setEnabled: (enabled, correlationId, isCurrent): boolean => {
      if (!store.writeEnabled(enabled, isCurrent)) return false;
      recordAskHumanSetting(log, correlationId, enabled);
      return true;
    },
    ask: (turn, input, isCurrent) => owner(store.forRun(turn, isCurrent)).ask(turn, input),
    status: (turn, id, isCurrent) => status(store, owner(store.forRun(turn, isCurrent)), turn, id),
    respond: (target, input, isCurrent) =>
      owner(pairedRequestStore(store, target, isCurrent), isCurrent).respond(target, input),
    recordWorkbench: (runId, requestId, phase): void => {
      recordWorkbenchContinuation(log, runId, requestId, phase);
    },
    endRun: (turn) => owner().endRun(turn),
    interruptRequest: (turn, requestId) => owner().interruptRequest(turn, requestId),
    observe,
  };
}

const products = new WeakMap<UiAskHumanStore, ProductAskHuman>();

type ProductDeps = Pick<
  UiHandlerDeps,
  "store" | "activityLog" | "env" | "config" | "gatewayConfig" | "egress" | "contentRedaction"
>;

export function productAskHuman(deps: ProductDeps): ProductAskHuman | undefined {
  const store = deps.store.askHuman;
  if (!ASK_HUMAN_PRODUCT_ENABLED || store === undefined) return undefined;
  const existing = products.get(store);
  if (existing !== undefined) return existing;
  const service = createProductAskHuman({
    store,
    log: deps.activityLog ?? processServerLogSink(),
    secrets: () => currentRedactionSecrets(deps),
    contentPolicy: deps.contentRedaction,
  });
  const guarded = withStartupClosure(service);
  products.set(store, guarded);
  return guarded;
}

// Only the product composition owns cold-start retirement. Reopening a persistence adapter
// on a live process, or reading an MCP request, is not a restart.
function withStartupClosure(service: ProductAskHuman): ProductAskHuman {
  let startup: Promise<void> | undefined;
  const ready = (): Promise<void> => (startup ??= service.closeInterrupted());
  return {
    ...service,
    closeInterrupted: ready,
    ask: async (...args): ReturnType<ProductAskHuman["ask"]> => {
      await ready();
      return service.ask(...args);
    },
    status: async (...args): ReturnType<ProductAskHuman["status"]> => {
      await ready();
      return service.status(...args);
    },
    respond: async (...args): ReturnType<ProductAskHuman["respond"]> => {
      await ready();
      return service.respond(...args);
    },
  };
}
