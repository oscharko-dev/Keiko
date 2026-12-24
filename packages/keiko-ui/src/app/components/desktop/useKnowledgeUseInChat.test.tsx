import { act, render, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { type LocalKnowledgeConnectorDragPayload } from "@/app/local-knowledge/connector-drag";
import { dispatchUseInChat } from "@/app/local-knowledge/use-in-chat-request";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "@/lib/client-diagnostics";
import {
  KnowledgeUseInChatBridge,
  useKnowledgeUseInChat,
  type KnowledgeUseInChatPorts,
} from "./useKnowledgeUseInChat";
import type { AppWindow } from "./windows/types";

const PAYLOAD: LocalKnowledgeConnectorDragPayload = {
  kind: "capsule",
  id: "cap-1",
  label: "Handbook",
  lifecycleState: "ready",
};

function win(id: string, type: AppWindow["type"], cfg: AppWindow["cfg"] = {}): AppWindow {
  return { id, type, x: 0, y: 0, w: 100, h: 100, z: 1, cfg, max: false };
}

function withWorkspace(): () => void {
  const workspace = document.createElement("main");
  workspace.className = "workspace";
  document.body.appendChild(workspace);
  return () => workspace.remove();
}

function setup(ports: Partial<KnowledgeUseInChatPorts> = {}): {
  readonly connect: Mock<KnowledgeUseInChatPorts["connect"]>;
  readonly openChat: ReturnType<typeof vi.fn>;
  readonly placeNode: ReturnType<typeof vi.fn>;
  readonly rerender: (wins: readonly AppWindow[] | null, live?: readonly AppWindow[]) => void;
} {
  const connect = vi.fn<KnowledgeUseInChatPorts["connect"]>();
  const openChat = vi.fn(() => "chat-1");
  const placeNode = vi.fn(() => "node-1");
  let liveWindowIds: readonly string[] = [];
  const initial: KnowledgeUseInChatPorts = {
    wins: [],
    currentWindowStack: () => liveWindowIds,
    connect,
    openChat,
    placeNode,
    ...ports,
  };
  const hook = renderHook((props: KnowledgeUseInChatPorts) => useKnowledgeUseInChat(props), {
    initialProps: initial,
  });
  return {
    connect,
    openChat,
    placeNode,
    rerender: (wins, live = wins ?? []): void => {
      liveWindowIds = live.map((win) => win.id);
      hook.rerender({ ...initial, wins });
    },
  };
}

afterEach(() => {
  resetClientDiagnosticWriter();
});

describe("useKnowledgeUseInChat", () => {
  it("opens a new chat, places the pod and connects them once the chat holds its conversation", () => {
    const cleanup = withWorkspace();
    try {
      const { connect, openChat, placeNode, rerender } = setup();
      act(() => {
        dispatchUseInChat(PAYLOAD);
      });
      expect(openChat).toHaveBeenCalledTimes(1);
      expect(placeNode).toHaveBeenCalledExactlyOnceWith(PAYLOAD);
      // The new chat has no conversation yet: nothing is bound.
      rerender([win("chat-1", "chat"), win("node-1", "connector")]);
      expect(connect).not.toHaveBeenCalled();
      rerender([win("chat-1", "chat", { chatId: "c-1" }), win("node-1", "connector")]);
      expect(connect).toHaveBeenCalledExactlyOnceWith("node-1", "chat-1", expect.any(Function));
      // Settled once: a later change of the windows binds nothing again.
      rerender([win("chat-1", "chat", { chatId: "c-1" }), win("node-1", "connector", { x: 1 })]);
      expect(connect).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("binds both admitted Chats when the newer conversation becomes ready first", () => {
    const cleanup = withWorkspace();
    try {
      const { connect, openChat, placeNode, rerender } = setup();
      openChat.mockReturnValueOnce("chat-1").mockReturnValueOnce("chat-2");
      placeNode.mockReturnValueOnce("node-1").mockReturnValueOnce("node-2");
      const firstNode = win("node-1", "connector");
      const secondNode = win("node-2", "connector");
      const firstChat = win("chat-1", "chat", { chatId: "c-1" });
      const secondChat = win("chat-2", "chat", { chatId: "c-2" });
      act(() => dispatchUseInChat(PAYLOAD));
      rerender([win("chat-1", "chat"), firstNode]);
      act(() => dispatchUseInChat(PAYLOAD));
      rerender([win("chat-1", "chat"), firstNode, secondChat, secondNode]);
      expect(connect.mock.calls.map(([node, chat]) => [node, chat])).toEqual([
        ["node-2", "chat-2"],
      ]);
      rerender([firstChat, firstNode, secondChat, secondNode]);
      expect(connect.mock.calls.map(([node, chat]) => [node, chat])).toEqual([
        ["node-2", "chat-2"],
        ["node-1", "chat-1"],
      ]);
    } finally {
      cleanup();
    }
  });

  it("gives a delayed binding focus only while its opening gesture is current", () => {
    const cleanup = withWorkspace();
    try {
      const { connect, openChat, placeNode, rerender } = setup();
      openChat.mockReturnValueOnce("chat-1").mockReturnValueOnce("chat-2");
      placeNode.mockReturnValueOnce("node-1").mockReturnValueOnce("node-2");
      const firstChat = win("chat-1", "chat", { chatId: "c-1" });
      const firstNode = win("node-1", "connector");
      act(() => dispatchUseInChat(PAYLOAD));
      rerender([firstChat, firstNode]);
      const mayFocusFirst = connect.mock.calls[0]?.[2];
      expect(mayFocusFirst?.()).toBe(true);

      act(() => dispatchUseInChat(PAYLOAD));
      expect(mayFocusFirst?.()).toBe(false);
      rerender([
        firstChat,
        firstNode,
        win("chat-2", "chat", { chatId: "c-2" }),
        win("node-2", "connector"),
      ]);
      const mayFocusSecond = connect.mock.calls[1]?.[2];
      expect(mayFocusSecond?.()).toBe(true);
      act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" })));
      expect(mayFocusSecond?.()).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("keeps a click for later while the workspace cannot open a chat yet", () => {
    const removeWorkspace = withWorkspace();
    try {
      const ports = {
        wins: [],
        currentWindowStack: (): [] => [],
        connect: vi.fn(),
        placeNode: vi.fn(),
      };
      const openChat = vi.fn(() => "chat-1");
      const hook = renderHook((props: KnowledgeUseInChatPorts) => useKnowledgeUseInChat(props), {
        initialProps: { ...ports, openChat: undefined } as KnowledgeUseInChatPorts,
      });
      act(() => {
        dispatchUseInChat(PAYLOAD);
      });
      hook.rerender({ ...ports, openChat });
      expect(openChat).toHaveBeenCalledOnce();
    } finally {
      removeWorkspace();
    }
  });

  it("leaves the canvas as it was when the parallel-session limit refuses the chat", () => {
    const cleanup = withWorkspace();
    try {
      const { connect, placeNode } = setup({ openChat: vi.fn(() => null) });
      act(() => {
        dispatchUseInChat(PAYLOAD);
      });
      expect(placeNode).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("settles an admitted Chat when a later gesture is refused, without taking focus", () => {
    const cleanup = withWorkspace();
    try {
      const { connect, openChat, placeNode, rerender } = setup();
      openChat.mockReturnValueOnce("chat-1").mockReturnValueOnce(null);
      act(() => {
        dispatchUseInChat(PAYLOAD);
        dispatchUseInChat(PAYLOAD);
      });
      expect(placeNode).toHaveBeenCalledTimes(1);
      rerender([win("chat-1", "chat", { chatId: "c-1" }), win("node-1", "connector")]);
      expect(connect).toHaveBeenCalledExactlyOnceWith("node-1", "chat-1", expect.any(Function));
      expect(connect.mock.calls[0]?.[2]?.()).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("records a correlated diagnostic when the pod cannot be placed", () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const cleanup = withWorkspace();
    try {
      const { connect } = setup({ placeNode: vi.fn(() => null) });
      act(() => {
        dispatchUseInChat(PAYLOAD);
      });
      expect(connect).not.toHaveBeenCalled();
      expect(diagnostic).toHaveBeenCalledWith(
        "Knowledge Pod use in chat could not place the pod.",
        expect.objectContaining({ correlationId: expect.any(String) }),
      );
    } finally {
      cleanup();
    }
  });

  it("reports no failure when the chat is connected: the connection records its own outcome", () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const cleanup = withWorkspace();
    try {
      const { rerender } = setup();
      act(() => {
        dispatchUseInChat(PAYLOAD);
      });
      expect(diagnostic).not.toHaveBeenCalled();
      rerender([win("chat-1", "chat", { chatId: "c-1" }), win("node-1", "connector")]);
      expect(diagnostic).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("binds nothing and records why when a window is closed before the chat is ready", () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const cleanup = withWorkspace();
    try {
      const { connect, rerender } = setup();
      act(() => {
        dispatchUseInChat(PAYLOAD);
      });
      rerender([win("chat-1", "chat"), win("node-1", "connector")]);
      rerender([win("node-1", "connector")]);
      rerender([win("chat-1", "chat", { chatId: "c-1" }), win("node-1", "connector")]);
      expect(connect).not.toHaveBeenCalled();
      expect(diagnostic).toHaveBeenCalledWith(
        "Knowledge Pod connection ended: a window was closed first.",
        expect.objectContaining({ correlationId: expect.any(String) }),
      );
    } finally {
      cleanup();
    }
  });

  it("retires the admitted pair if it disappears before its first render", () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const cleanup = withWorkspace();
    try {
      const { connect, rerender } = setup();
      act(() => dispatchUseInChat(PAYLOAD));
      rerender([]);
      expect(diagnostic).toHaveBeenCalledWith(
        "Knowledge Pod connection ended: a window was closed first.",
        expect.objectContaining({ correlationId: expect.any(String) }),
      );
      rerender([win("chat-1", "chat", { chatId: "c-1" }), win("node-1", "connector")]);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("waits for the Chat render when both admitted windows are live already", () => {
    const cleanup = withWorkspace();
    try {
      const { connect, rerender } = setup();
      const chat = win("chat-1", "chat", { chatId: "c-1" });
      const node = win("node-1", "connector");
      act(() => dispatchUseInChat(PAYLOAD));
      rerender([], [chat, node]);
      expect(connect).not.toHaveBeenCalled();
      rerender([chat, node]);
      expect(connect).toHaveBeenCalledExactlyOnceWith("node-1", "chat-1", expect.any(Function));
    } finally {
      cleanup();
    }
  });

  it("discards pending handoffs when the workspace resets", () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const cleanup = withWorkspace();
    try {
      const { connect, rerender } = setup();
      act(() => dispatchUseInChat(PAYLOAD));
      rerender([win("chat-1", "chat"), win("node-1", "connector")]);
      rerender(null);
      expect(diagnostic).toHaveBeenCalledWith(
        "Knowledge Pod connection ended: the workspace was reset.",
        expect.objectContaining({ correlationId: expect.any(String) }),
      );
      rerender([win("chat-1", "chat", { chatId: "c-1" }), win("node-1", "connector")]);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });
});

describe("KnowledgeUseInChatBridge", () => {
  it("renders nothing and wires the same use-in-chat listener as the hook", () => {
    const cleanup = withWorkspace();
    const connect = vi.fn();
    const openChat = vi.fn(() => "chat-1");
    const placeNode = vi.fn(() => "node-1");
    const ports: KnowledgeUseInChatPorts = {
      wins: [],
      currentWindowStack: undefined,
      connect,
      openChat,
      placeNode,
    };
    const view = render(<KnowledgeUseInChatBridge {...ports} />);
    expect(view.container.textContent).toBe("");
    act(() => {
      dispatchUseInChat(PAYLOAD);
    });
    expect(openChat).toHaveBeenCalledTimes(1);
    expect(placeNode).toHaveBeenCalledWith(PAYLOAD);
    view.rerender(
      <KnowledgeUseInChatBridge
        {...ports}
        wins={[win("chat-1", "chat", { chatId: "c-1" }), win("node-1", "connector")]}
      />,
    );
    expect(connect).toHaveBeenCalledWith("node-1", "chat-1", expect.any(Function));
    view.unmount();
    cleanup();
  });
});

describe("docking a pod that was let go on a window", () => {
  const chat = win("chat-9", "chat", { chatId: "c-9" });
  const hub = win("hub-1", "localKnowledge");

  function dock(
    wins: readonly AppWindow[],
    targetId: string,
    payload: LocalKnowledgeConnectorDragPayload = PAYLOAD,
  ): {
    readonly connect: Mock<KnowledgeUseInChatPorts["connect"]>;
    readonly placeNode: Mock<KnowledgeUseInChatPorts["placeNode"]>;
    readonly refusals: () => number;
    readonly rerender: (wins: readonly AppWindow[]) => void;
  } {
    const connect = vi.fn<KnowledgeUseInChatPorts["connect"]>();
    const placeNode = vi.fn<KnowledgeUseInChatPorts["placeNode"]>(() => "node-1");
    const ports: KnowledgeUseInChatPorts = {
      wins,
      // The window actions commit a new node here before React publishes the window list.
      currentWindowStack: () => [...wins.map((entry) => entry.id), "node-1"],
      connect,
      openChat: undefined,
      placeNode,
      dockRequest: { payload, targetId },
    };
    const hook = renderHook((props: KnowledgeUseInChatPorts) => useKnowledgeUseInChat(props), {
      initialProps: ports,
    });
    return {
      connect,
      placeNode,
      refusals: () => hook.result.current,
      rerender: (next): void => hook.rerender({ ...ports, wins: next }),
    };
  }

  it("places the pod beside the chat and connects the node it just committed", () => {
    const harness = dock([hub, chat], "chat-9");
    expect(harness.placeNode).toHaveBeenCalledExactlyOnceWith(PAYLOAD, "chat-9");
    expect(harness.connect).toHaveBeenCalledExactlyOnceWith(
      "node-1",
      "chat-9",
      expect.any(Function),
    );
    expect(harness.refusals()).toBe(0);
  });

  it("reuses the node of the same pod that is already on the canvas", () => {
    const node = win("node-7", "connector", { selectedKind: "capsule", selectedId: "cap-1" });
    const harness = dock([node, chat], "chat-9");
    expect(harness.placeNode).not.toHaveBeenCalled();
    expect(harness.connect).toHaveBeenCalledExactlyOnceWith(
      "node-7",
      "chat-9",
      expect.any(Function),
    );
  });

  it.each([
    ["a Coding Workbench", "coding", PAYLOAD],
    ["a Files window", "files", PAYLOAD],
    ["an editor, for a live Jira Pod", "editor", { kind: "jira-live" as const, id: "jira-1" }],
  ])("says that %s takes no pod and changes nothing", (_name, type, payload) => {
    const harness = dock([win("w-1", type as AppWindow["type"])], "w-1", payload);
    expect(harness.refusals()).toBe(1);
    expect(harness.placeNode).not.toHaveBeenCalled();
    expect(harness.connect).not.toHaveBeenCalled();
  });

  it("restores a minimized node of the pod before connecting it", () => {
    const node = {
      ...win("node-7", "connector", { selectedKind: "capsule", selectedId: "cap-1" }),
      minimized: true,
    };
    const restoreNode = vi.fn();
    renderHook(() =>
      useKnowledgeUseInChat({
        wins: [node, chat],
        currentWindowStack: undefined,
        connect: vi.fn(),
        openChat: undefined,
        placeNode: vi.fn(() => null),
        restoreNode,
        dockRequest: { payload: PAYLOAD, targetId: "chat-9" },
      }),
    );
    expect(restoreNode).toHaveBeenCalledExactlyOnceWith("node-7");
  });

  it.each([
    ["Knowledge Pods", "localKnowledge"],
    ["connections", "integ"],
  ])("stays quiet when the pod is let go over the %s window it came from", (_name, type) => {
    const harness = dock([win("hub-1", type as AppWindow["type"])], "hub-1");
    expect(harness.refusals()).toBe(0);
    expect(harness.placeNode).not.toHaveBeenCalled();
  });
});
