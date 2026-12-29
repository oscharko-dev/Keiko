import { createRef, type ReactElement } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { type LocalKnowledgeConnectorDragPayload } from "@/app/local-knowledge/connector-drag";
import {
  dispatchUseInChat,
  takeHeldUseInChat,
  USE_IN_CHAT_HOLD_MS,
} from "@/app/local-knowledge/use-in-chat-request";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { Workspace } from "./Workspace";
import type { UseWorkspaceResult } from "./hooks/useWorkspace.types";
import type { AppWindow } from "./windows/types";
import { workspaceApiFixture } from "../../../test-utils/workspace-api-fixture";

// The bridge that answers "Use in chat" is its own chunk; this gate keeps it loading.
const gate = vi.hoisted(() => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
});
vi.mock("./WorkspaceShader", () => ({ WorkspaceShader: (): null => null }));
vi.mock("./useKnowledgeUseInChat", async (original) => {
  await gate.pending;
  return original();
});

const HANDBOOK: LocalKnowledgeConnectorDragPayload = {
  kind: "capsule",
  id: "cap-1",
  label: "Handbook",
  lifecycleState: "ready",
};

afterEach(() => {
  takeHeldUseInChat();
  resetClientDiagnosticWriter();
});

it("answers a Use in chat click made while the bridge chunk is still loading", async () => {
  const api = workspaceApiFixture({
    add: vi.fn(() => "node-1"),
    currentWindowStack: () => ["chat-1", "node-1"],
  });
  const openChat = vi.fn(() => "chat-1");
  const diagnostics: string[] = [];
  setClientDiagnosticWriter((message) => diagnostics.push(message));
  const view = (wins: AppWindow[]): ReactElement => {
    const ws: UseWorkspaceResult = {
      wins,
      winsById: new Map(wins.map((win) => [win.id, win])),
      snapPrev: null,
      layoutLocked: false,
      palOpen: false,
      setPalOpen: vi.fn(),
      conns: [],
      connecting: null,
      selection: { focusedWindowId: null, selectedWindowIds: [] },
      view: { x: 0, y: 0, zoom: 1 },
      api,
    };
    return (
      <Workspace
        ws={ws}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
        onOpenChatForKnowledge={openChat}
      />
    );
  };
  const { rerender } = render(view([]));

  expect(dispatchUseInChat(HANDBOOK)).toBe(true);
  expect(dispatchUseInChat(HANDBOOK)).toBe(true);
  expect(openChat).not.toHaveBeenCalled();
  expect(diagnostics).toEqual([
    "Knowledge Pod use in chat waits for the workspace bridge to load.",
  ]);

  await act(async () => {
    gate.release();
    await vi.dynamicImportSettled();
  });
  await vi.waitFor(() => expect(openChat).toHaveBeenCalledOnce());
  expect(api.add).toHaveBeenCalledExactlyOnceWith("connector", {
    presentation: "node",
    selectedKind: HANDBOOK.kind,
    selectedId: HANDBOOK.id,
    selectedLabel: HANDBOOK.label,
    selectedState: HANDBOOK.lifecycleState,
  });
  const frame = { x: 0, y: 0, w: 340, h: 300, max: false };
  const chat: AppWindow = { ...frame, id: "chat-1", type: "chat", z: 1, cfg: {} };
  const node: AppWindow = { ...frame, id: "node-1", type: "connector", z: 2, cfg: {} };
  rerender(view([chat, node]));
  expect(api.connect).not.toHaveBeenCalled();
  rerender(view([{ ...chat, cfg: { chatId: "conversation-1" } }, node]));
  expect(api.connect).toHaveBeenCalledExactlyOnceWith("node-1", "chat-1", expect.any(Function));

  // From here on the mounted bridge answers directly, and nothing is held for a later mount.
  act(() => {
    dispatchUseInChat({ ...HANDBOOK, id: "cap-2" });
  });
  expect(openChat).toHaveBeenCalledTimes(2);
  expect(takeHeldUseInChat()).toEqual([]);
});

it("forgets a held click after a while instead of opening a chat unprompted", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const reported: (ClientDiagnosticMeta | undefined)[] = [];
  setClientDiagnosticWriter((_message, meta) => reported.push(meta));
  const workspace = document.createElement("main");
  workspace.className = "workspace";
  document.body.append(workspace);
  try {
    dispatchUseInChat({ ...HANDBOOK, id: "cap-old" });
    vi.advanceTimersByTime(USE_IN_CHAT_HOLD_MS - 1);
    dispatchUseInChat({ ...HANDBOOK, id: "cap-new" });
    vi.advanceTimersByTime(1);
    expect(takeHeldUseInChat().map(({ id }) => id)).toEqual(["cap-new"]);
    // The lost click is explained under the id its wait was reported with.
    const [heldOld, heldNew, expired] = reported;
    expect(reported).toHaveLength(3);
    expect(expired).toEqual({ correlationId: heldOld?.correlationId, errorKind: "timeout" });
    expect(heldNew?.correlationId).not.toBe(heldOld?.correlationId);
  } finally {
    resetClientDiagnosticWriter();
    workspace.remove();
    vi.useRealTimers();
  }
});
