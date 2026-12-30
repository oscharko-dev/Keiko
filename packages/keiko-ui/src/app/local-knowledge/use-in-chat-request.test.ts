import { expect, it, vi } from "vitest";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import type { LocalKnowledgeConnectorDragPayload } from "./connector-drag";
import { dispatchUseInChat, takeHeldUseInChat, USE_IN_CHAT_HOLD_MS } from "./use-in-chat-request";

const HANDBOOK: LocalKnowledgeConnectorDragPayload = {
  kind: "capsule",
  id: "cap-1",
  label: "Handbook",
  lifecycleState: "ready",
};

it("reports an unanswered click even when the bridge never mounts and nobody clicks again", () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const reported: (ClientDiagnosticMeta | undefined)[] = [];
  setClientDiagnosticWriter((_message, meta) => reported.push(meta));
  const workspace = document.createElement("main");
  workspace.className = "workspace";
  document.body.append(workspace);
  try {
    dispatchUseInChat(HANDBOOK);
    dispatchUseInChat(HANDBOOK);
    vi.advanceTimersByTime(USE_IN_CHAT_HOLD_MS - 1);
    expect(reported).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(reported).toHaveLength(2);
    expect(reported[1]).toEqual({
      correlationId: reported[0]?.correlationId,
      errorKind: "timeout",
    });
    expect(takeHeldUseInChat()).toEqual([]);
    expect(reported).toHaveLength(2);
    dispatchUseInChat(HANDBOOK);
    expect(takeHeldUseInChat()).toEqual([HANDBOOK]);
    vi.advanceTimersByTime(USE_IN_CHAT_HOLD_MS);
    expect(reported).toHaveLength(3);
  } finally {
    takeHeldUseInChat();
    resetClientDiagnosticWriter();
    workspace.remove();
    vi.useRealTimers();
  }
});
