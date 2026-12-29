import type { NormalizedToolCall } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import type { ProductAskHuman } from "./product.js";
import {
  WORKBENCH_ASK_HUMAN_ACTION,
  completedNativeStatus,
  gatewayMatchesReceipt,
  lastMatchingMessage,
  gatewayWake,
  pendingNativeReceipt,
  runningNativeStatus,
  wakePresent,
  workbenchStatusCall,
  workbenchWakePrompt,
  type NativeHistory,
  type WorkbenchGatewayMessage,
} from "./workbench-native.js";
import { nativeWorkbenchRun } from "./workbench-run.js";
import type { WorkbenchAskHumanCheckpoint } from "./workbench-state.js";

/**
 * OpenCode treats an empty stop as an inference failure and tries again. A body-free label ends
 * the step once. It names no request and carries neither a decision nor a provider charge.
 */
export const WORKBENCH_INFORMATION_STOP = "Ask Human";

export interface WorkbenchReceiptDelivery {
  readonly current: () => boolean;
  readonly begin: () => boolean;
  readonly settle: (dispatched: boolean) => void;
}

export type WorkbenchGatewayDisposition =
  | { readonly kind: "continue" | "hold" | "refused" | "retired-step" }
  | { readonly kind: "stop-step"; readonly current: () => boolean }
  | {
      readonly kind: "status-step";
      readonly call: NormalizedToolCall;
      readonly current: () => boolean;
    }
  | {
      readonly kind: "accept-receipt";
      readonly delivery: WorkbenchReceiptDelivery;
      readonly receipt: { readonly callId: string; readonly content: string };
    };

function stopAtReceipt(
  product: ProductAskHuman,
  checkpoint: WorkbenchAskHumanCheckpoint,
  messages: readonly WorkbenchGatewayMessage[],
  history: NativeHistory,
  isCurrent: () => boolean,
): WorkbenchGatewayDisposition {
  const output = pendingNativeReceipt(history, checkpoint);
  const call = { id: checkpoint.callId, name: WORKBENCH_ASK_HUMAN_ACTION };
  if (output === undefined || !gatewayMatchesReceipt(messages, call, output))
    return { kind: "hold" };
  if (
    checkpoint.phase === "stopping" ||
    product.store.recordWorkbenchStopping(checkpoint, isCurrent)
  )
    return { kind: "stop-step", current: isCurrent };
  return { kind: isCurrent() ? "hold" : "refused" };
}

function resumeAfterReceipt(
  checkpoint: WorkbenchAskHumanCheckpoint,
  messages: readonly WorkbenchGatewayMessage[],
  history: NativeHistory,
  delivery: WorkbenchReceiptDelivery,
): WorkbenchGatewayDisposition {
  if (!wakePresent(history, checkpoint)) return { kind: "hold" };
  const last = lastMatchingMessage(messages, (message) => message.role === "user");
  if (last?.content !== workbenchWakePrompt(checkpoint)) return { kind: "hold" };
  const call = workbenchStatusCall(checkpoint);
  const output = completedNativeStatus(history, checkpoint);
  if (output === undefined)
    return runningNativeStatus(history, checkpoint)
      ? { kind: "hold" }
      : { kind: "status-step", call, current: delivery.current };
  return gatewayMatchesReceipt(messages, call, output)
    ? { kind: "accept-receipt", delivery, receipt: { callId: call.id, content: output } }
    : { kind: "hold" };
}

function retiredWake(
  product: ProductAskHuman,
  runId: string,
  messages: readonly WorkbenchGatewayMessage[],
): WorkbenchGatewayDisposition {
  const wake = gatewayWake(messages);
  return wake !== undefined && product.store.hasRetiredWorkbenchWake(runId, wake)
    ? { kind: "retired-step" }
    : { kind: "continue" };
}

function deliveryFor(
  product: ProductAskHuman,
  checkpoint: WorkbenchAskHumanCheckpoint,
  current: () => boolean,
): WorkbenchReceiptDelivery {
  return {
    current,
    begin: () => product.store.beginWorkbenchDelivery(checkpoint, current),
    settle: (dispatched): void => {
      if (product.store.settleWorkbenchDelivery(checkpoint, dispatched) && dispatched)
        product.recordWorkbench(checkpoint.runId, checkpoint.requestId, "delivered");
    },
  };
}

function checkpointAuthority(
  product: ProductAskHuman,
  checkpoint: WorkbenchAskHumanCheckpoint,
  native: ReturnType<typeof nativeWorkbenchRun>,
  turn: AbortSignal | undefined,
  admitted: () => boolean,
): (() => boolean) | undefined {
  if (native?.sessionId !== checkpoint.sessionId || turn === undefined) return undefined;
  return () =>
    !turn.aborted &&
    native.current() &&
    nativeWorkbenchRun(product, checkpoint.runId) === native &&
    admitted();
}

export async function workbenchAskHumanGateway(
  product: ProductAskHuman | undefined,
  runId: string,
  messages: readonly WorkbenchGatewayMessage[],
  admitted: () => boolean = () => true,
  afterRead?: () => Promise<boolean>,
): Promise<WorkbenchGatewayDisposition> {
  if (product === undefined) return { kind: "continue" };
  const native = nativeWorkbenchRun(product, runId);
  const turn = native?.turnSignal();
  const checkpoint = await product.store.workbenchCheckpoint(runId);
  if (checkpoint === undefined) return retiredWake(product, runId, messages);
  return activeWorkbenchReceipt(product, checkpoint, messages, {
    native,
    turn,
    admitted,
    afterRead,
  });
}

async function activeWorkbenchReceipt(
  product: ProductAskHuman,
  checkpoint: WorkbenchAskHumanCheckpoint,
  messages: readonly WorkbenchGatewayMessage[],
  scope: {
    readonly native: ReturnType<typeof nativeWorkbenchRun>;
    readonly turn: AbortSignal | undefined;
    readonly admitted: () => boolean;
    readonly afterRead: (() => Promise<boolean>) | undefined;
  },
): Promise<WorkbenchGatewayDisposition> {
  const { native, turn, admitted, afterRead } = scope;
  if (checkpoint.phase === "parked" || checkpoint.phase === "sending") return { kind: "hold" };
  const current = checkpointAuthority(product, checkpoint, native, turn, admitted);
  if (native === undefined || current === undefined) return { kind: "refused" };
  if (!current()) return { kind: "refused" };
  const { messages: history } = await native.client.recentMessages(checkpoint.sessionId);
  if ((await afterRead?.()) === false || !current()) return { kind: "refused" };
  return checkpoint.phase === "waking"
    ? resumeAfterReceipt(checkpoint, messages, history, deliveryFor(product, checkpoint, current))
    : stopAtReceipt(product, checkpoint, messages, history, current);
}
