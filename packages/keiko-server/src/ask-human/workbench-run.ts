import type { InformationWait } from "./execution-clock.js";
import { isRuntimeDeadline } from "../coding-runtime/codingRunActiveClock.js";
import { askHumanScopeId } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { validateAskHumanInput } from "@oscharko-dev/keiko-ask-human";
import type {
  AskHumanCallResult,
  AskHumanResumption,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { noEffectError, type RelayedAskHumanOptions } from "@oscharko-dev/keiko-mcp";
import { AbortRaceError, raceAbort } from "../abort-race.js";
import type { CodingSessionContinuity } from "../coding-runtime/codingSessionContinuity.js";
import type { CodingRunToolAuthority } from "../coding-runtime/codingRunToolRelay.js";
import { createOpenCodeNativeMessageIdMinter } from "../coding-runtime/opencodeNativeMessageId.js";
import type { AskHumanTurn, ProductAskHuman } from "./product.js";
import { waitForAskHumanSettlement } from "./settlement.js";
import { bindWorkbenchAskHumanMcp, type WorkbenchAskHumanMcp } from "./workbench-mcp.js";
import {
  pendingNativeReceipt,
  runningNativeAsk,
  runningNativeStatus,
  wakePresent,
  WORKBENCH_ASK_HUMAN_ACTION,
  type WorkbenchAskHumanNativeRun,
} from "./workbench-native.js";
import type { WorkbenchAskHumanBoundary, WorkbenchAskHumanCheckpoint } from "./workbench-state.js";

export { WORKBENCH_ASK_HUMAN_ACTION, workbenchWakePrompt } from "./workbench-native.js";
export type { WorkbenchAskHumanNativeRun } from "./workbench-native.js";

const nativeMessageId = createOpenCodeNativeMessageIdMinter();

export interface WorkbenchAskHumanRun {
  readonly mcp: WorkbenchAskHumanMcp;
  readonly bind: (native: WorkbenchAskHumanNativeRun) => void;
  readonly wait: (
    signal: AbortSignal,
  ) => Promise<WorkbenchAskHumanCheckpoint | "authority-ended" | undefined>;
  readonly beforeWake: (checkpoint: WorkbenchAskHumanCheckpoint) => boolean;
  readonly interrupt: () => Promise<void>;
  readonly close: (preserve?: boolean) => Promise<void>;
}

interface BoundNative extends WorkbenchAskHumanNativeRun {
  readonly turnSignal: () => AbortSignal;
}

const nativeRuns = new WeakMap<ProductAskHuman, Map<string, BoundNative>>();

function nativeRunMap(product: ProductAskHuman): Map<string, BoundNative> {
  const existing = nativeRuns.get(product);
  if (existing !== undefined) return existing;
  const created = new Map<string, BoundNative>();
  nativeRuns.set(product, created);
  return created;
}

export function nativeWorkbenchRun(
  product: ProductAskHuman,
  runId: string,
): BoundNative | undefined {
  return nativeRuns.get(product)?.get(runId);
}

async function boundary(
  native: WorkbenchAskHumanNativeRun | undefined,
  input: unknown,
  signal: AbortSignal,
): Promise<WorkbenchAskHumanBoundary> {
  if (native?.current() !== true) throw noEffectError("not-admitted");
  const window = await native.client.recentMessages(native.sessionId, signal);
  const identity = runningNativeAsk(window.messages, input);
  if (!native.current() || identity === undefined) throw noEffectError("not-admitted");
  return { ...identity, sessionId: native.sessionId, wakeMessageId: nativeMessageId() };
}

async function waitForWorkbenchAnswer(
  product: ProductAskHuman,
  runId: string,
  native: WorkbenchAskHumanNativeRun | undefined,
  signal: AbortSignal,
  authorized: () => boolean,
  onWait: InformationWait | undefined,
): Promise<WorkbenchAskHumanCheckpoint | "authority-ended" | undefined> {
  const checkpoint = await product.store.workbenchCheckpoint(runId);
  if (checkpoint === undefined) return undefined;
  const ready = await idleWorkbenchCheckpoint(native, checkpoint, signal);
  const current = (): boolean => !signal.aborted && ready.native.current() && authorized();
  if (!current()) return rejectWait(product, checkpoint, signal);
  if (checkpoint.phase === "sending" || ready.wakeSubmitted)
    throw new Error("The Ask Human delivery still needs reconciliation.");
  if (checkpoint.phase === "waking") return checkpoint;
  if (checkpoint.phase !== "parked") {
    if (!product.store.recordWorkbenchParked(checkpoint, current))
      return rejectedTransition(product, checkpoint, current);
    product.recordWorkbench(runId, checkpoint.requestId, "parked");
  }
  await observeWorkbenchSettlement(product, checkpoint, signal, onWait);
  if (!current()) return rejectWait(product, checkpoint, signal);
  if (!product.store.recordWorkbenchWaking(checkpoint, current))
    return rejectedTransition(product, checkpoint, current);
  product.recordWorkbench(runId, checkpoint.requestId, "waking");
  return { ...checkpoint, phase: "waking" };
}

function canResume(
  authority: CodingRunToolAuthority,
  turn: AskHumanTurn,
  product: ProductAskHuman,
): boolean {
  return (
    authority.runId === turn.runId &&
    authority.signal?.aborted !== true &&
    authority.currentScopes("effect") !== undefined &&
    product.isEnabled()
  );
}

// A stopped turn may leave an in-flight history read. Its result has no authority over a later turn.
function rejectWait(
  product: ProductAskHuman,
  checkpoint: WorkbenchAskHumanCheckpoint,
  signal: AbortSignal,
): "authority-ended" | undefined {
  return signal.aborted ? undefined : denyWake(product, checkpoint);
}

function rejectedTransition(
  product: ProductAskHuman,
  checkpoint: WorkbenchAskHumanCheckpoint,
  current: () => boolean,
): "authority-ended" {
  if (current()) throw new Error("The Ask Human checkpoint was not ready to continue.");
  return denyWake(product, checkpoint);
}

function denyWake(
  product: ProductAskHuman,
  checkpoint: WorkbenchAskHumanCheckpoint,
): "authority-ended" {
  product.store.detachExpired({
    surface: "workbench",
    runId: checkpoint.runId,
    requestId: checkpoint.requestId,
  });
  return "authority-ended";
}

function admitWake(
  product: ProductAskHuman,
  native: WorkbenchAskHumanNativeRun | undefined,
  checkpoint: WorkbenchAskHumanCheckpoint,
  turn: AskHumanTurn,
  authorized: () => boolean,
): boolean {
  if (
    checkpoint.runId !== turn.runId ||
    native?.sessionId !== checkpoint.sessionId ||
    !native.current()
  )
    return false;
  if (authorized()) return true;
  denyWake(product, checkpoint);
  return false;
}

async function observeWorkbenchSettlement(
  product: ProductAskHuman,
  checkpoint: WorkbenchAskHumanCheckpoint,
  signal: AbortSignal,
  onWait: InformationWait | undefined,
): Promise<void> {
  onWait?.begin(checkpoint.requestId);
  try {
    await waitForAskHumanSettlement(
      product,
      { surface: "workbench", scopeId: checkpoint.scopeId, runId: checkpoint.runId },
      checkpoint.requestId,
      signal,
    );
  } finally {
    onWait?.finish(checkpoint.requestId);
  }
}

async function idleWorkbenchCheckpoint(
  native: WorkbenchAskHumanNativeRun | undefined,
  checkpoint: WorkbenchAskHumanCheckpoint,
  signal: AbortSignal,
): Promise<{ readonly native: WorkbenchAskHumanNativeRun; readonly wakeSubmitted: boolean }> {
  if (native === undefined || !native.current() || native.sessionId !== checkpoint.sessionId)
    throw new Error("The Ask Human checkpoint lost its native session.");
  if (Object.keys(await native.client.active(signal)).length !== 0)
    throw new Error("The Ask Human native session has not stopped pending work.");
  const history = await native.client.recentMessages(checkpoint.sessionId, signal);
  if (!native.current() || pendingNativeReceipt(history.messages, checkpoint) === undefined)
    throw new Error("The Ask Human native tool receipt is unavailable.");
  return { native, wakeSubmitted: wakePresent(history.messages, checkpoint) };
}

function workbenchWaiter(
  product: ProductAskHuman,
  turn: AskHumanTurn,
  native: () => WorkbenchAskHumanNativeRun | undefined,
  authorized: () => boolean,
  onWait: InformationWait | undefined,
): Pick<WorkbenchAskHumanRun, "wait" | "interrupt"> & {
  readonly stop: () => void;
  readonly signal: () => AbortSignal;
} {
  let turnStop = new AbortController();
  const stop = (): void => {
    turnStop.abort();
    turnStop = new AbortController();
  };
  return {
    stop,
    signal: () => turnStop.signal,
    wait: async (runSignal): ReturnType<WorkbenchAskHumanRun["wait"]> => {
      const currentTurn = turnStop.signal;
      const signal = AbortSignal.any([currentTurn, runSignal]);
      try {
        return await raceAbort(
          waitForWorkbenchAnswer(product, turn.runId, native(), signal, authorized, onWait),
          signal,
        );
      } catch (error) {
        if (error instanceof AbortRaceError && signal.aborted) return undefined;
        throw error;
      }
    },
    interrupt: async (): Promise<void> => {
      stop();
      const checkpoint = await product.store.workbenchCheckpoint(turn.runId);
      if (checkpoint === undefined) return;
      await product.interruptRequest(turn, checkpoint.requestId);
      product.store.retireWorkbenchRequest(checkpoint.requestId);
    },
  };
}

async function workbenchStatus(
  product: ProductAskHuman,
  turn: AskHumanTurn,
  native: WorkbenchAskHumanNativeRun | undefined,
  requestId: string,
  call: Parameters<RelayedAskHumanOptions["status"]>[1],
): Promise<AskHumanResumption> {
  const checkpoint = await product.store.workbenchRequest(turn.runId, requestId);
  if (!call.beforeEffect()) throw noEffectError("not-admitted");
  if (checkpoint === undefined || checkpoint.phase === "delivered")
    return product.status(turn, requestId, call.beforeEffect);
  if (checkpoint.phase === "ended") throw noEffectError("not-admitted");
  if (checkpoint.phase !== "waking")
    return { resumed: false, result: { status: "pending", requestId } };
  return receiveWorkbenchStatus(product, turn, native, checkpoint, call);
}

async function receiveWorkbenchStatus(
  product: ProductAskHuman,
  turn: AskHumanTurn,
  native: WorkbenchAskHumanNativeRun | undefined,
  checkpoint: WorkbenchAskHumanCheckpoint,
  call: Parameters<RelayedAskHumanOptions["status"]>[1],
): Promise<AskHumanResumption> {
  if (native?.sessionId !== checkpoint.sessionId || !native.current())
    throw noEffectError("not-admitted");
  const history = await native.client.recentMessages(checkpoint.sessionId, call.signal);
  const current = (): boolean => native.current() && call.beforeEffect();
  if (!current() || !runningNativeStatus(history.messages, checkpoint))
    throw noEffectError("not-admitted");
  return product.status(turn, checkpoint.requestId, current);
}

function repeatableClose(
  dispose: (preserve: boolean) => Promise<void>,
): WorkbenchAskHumanRun["close"] {
  let intent: boolean | undefined;
  let closing: Promise<void> | undefined;
  return (preserve = false) => {
    intent ??= preserve;
    closing ??= dispose(intent).catch((error: unknown) => {
      closing = undefined;
      throw error;
    });
    return closing;
  };
}

// Native composition is allocated before History binds the minted run. Resolve its
// owner at the first tool call. Neither a checkout nor a fork source owns the request.
export function workbenchAskHumanTurn(
  runId: string,
  history: Pick<CodingSessionContinuity, "taskOfRun">,
): AskHumanTurn {
  return {
    surface: "workbench",
    runId,
    correlationId: runId,
    get scopeId(): string {
      const conversationId = history.taskOfRun(runId);
      if (conversationId === undefined) throw noEffectError("not-admitted");
      return askHumanScopeId({ surface: "workbench", conversationId });
    },
  };
}

function lostEffectAuthority(authority: CodingRunToolAuthority): boolean {
  return authority.signal?.aborted === true || authority.currentScopes("effect") === undefined;
}

async function retireNativeWait(
  product: ProductAskHuman,
  turn: AskHumanTurn,
  authority: CodingRunToolAuthority,
  preserve: boolean,
): Promise<void> {
  if (preserve || product.store.hasDetachedCard(turn)) return;
  if (isRuntimeDeadline(authority.signal) && product.store.detachExpired(turn)) return;
  if (lostEffectAuthority(authority)) {
    const still = await product.store.workbenchCheckpoint(turn.runId);
    if (still?.phase === "waking") denyWake(product, still);
  }
  if ((await product.store.readRun(turn)) !== undefined) await product.endRun(turn);
}

function managedServer(
  product: ProductAskHuman,
  turn: AskHumanTurn,
  authority: CodingRunToolAuthority,
  native: () => BoundNative | undefined,
  signal: () => AbortSignal,
): WorkbenchAskHumanMcp {
  return bindWorkbenchAskHumanMcp(
    authority,
    {
      ask: async (input, call): Promise<AskHumanCallResult> => {
        if (!product.isEnabled()) throw noEffectError("not-admitted");
        if (!validateAskHumanInput(input).ok) return product.ask(turn, input);
        const source = native();
        const nativeBoundary = await boundary(source, input, call.signal);
        const current = (): boolean =>
          source?.current() === true &&
          native() === source &&
          product.isEnabled() &&
          call.beforeEffect();
        if (!current()) throw noEffectError("not-admitted");
        return product.ask({ ...turn, nativeBoundary }, input, current);
      },
      status: (id, call) => workbenchStatus(product, turn, native(), id, call),
    },
    signal,
  );
}

export function createWorkbenchAskHumanRun(
  product: ProductAskHuman,
  turn: AskHumanTurn,
  authority: CodingRunToolAuthority,
  onWait?: InformationWait,
): WorkbenchAskHumanRun {
  const runs = nativeRunMap(product);
  const native = (): BoundNative | undefined => runs.get(turn.runId);
  const authorized = (): boolean => canResume(authority, turn, product);
  const { wait, interrupt, stop, signal } = workbenchWaiter(
    product,
    turn,
    native,
    authorized,
    onWait,
  );
  const mcp = managedServer(product, turn, authority, native, signal);
  return {
    mcp,
    bind: (native): void => {
      runs.set(turn.runId, { ...native, turnSignal: signal });
    },
    wait,
    beforeWake: (checkpoint) => admitWake(product, native(), checkpoint, turn, authorized),
    interrupt,
    close: repeatableClose(async (preserve): Promise<void> => {
      stop();
      runs.delete(turn.runId);
      try {
        await mcp.close();
      } finally {
        await retireNativeWait(product, turn, authority, preserve);
      }
    }),
  };
}

/** An information request has no siblings in the native tool batch that can act while it waits. */
export function isolateWorkbenchAskHuman<T extends { readonly name: string }>(
  product: ProductAskHuman | undefined,
  runId: string,
  calls: readonly T[],
): readonly T[] {
  if (product === undefined || !nativeRuns.get(product)?.has(runId) || calls.length < 2)
    return calls;
  const asks = calls.filter(({ name }) => name === WORKBENCH_ASK_HUMAN_ACTION);
  if (asks.length === 0) return calls;
  if (asks.length === calls.length) return asks.slice(0, 1);
  return calls.filter(({ name }) => name !== WORKBENCH_ASK_HUMAN_ACTION);
}
