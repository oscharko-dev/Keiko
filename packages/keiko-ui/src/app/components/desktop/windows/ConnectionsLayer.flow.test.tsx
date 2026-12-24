import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishChatSourceDelivery } from "@/lib/chat-source-flow";
import type { WorkspaceApi } from "../hooks/useWorkspace.types";
import { registerChatWindowRuntime } from "./chatWindowActivity";
import {
  clearParticles,
  deliveryMs,
  emissionFor,
  emitParticles,
  MAX_LIVE_POINTS,
  samplePath,
} from "./connectionParticles";
import { ConnectionsLayer } from "./ConnectionsLayer";
import type { AppWindow, Connection } from "./types";
import { deliveryEdgeIds } from "./useConnectionDeliveries";

function appWindow(id: string, type: AppWindow["type"], x: number, y: number): AppWindow {
  return { id, type, x, y, w: 320, h: 260, z: 1, cfg: {}, max: false };
}

const wins: readonly AppWindow[] = [
  appWindow("chat-1", "chat", 0, 0),
  appWindow("pod-a", "connector", 900, 0),
  appWindow("pod-b", "connector", 900, 500),
];
// Drawn from the chat: the points still travel from the pod to the chat.
const conns: readonly Connection[] = [
  { id: "c-a", a: "chat-1", b: "pod-a", boundConnectorKind: "capsule", boundConnectorId: "cap-a" },
  { id: "c-b", a: "chat-1", b: "pod-b", boundConnectorKind: "capsule", boundConnectorId: "cap-b" },
];
const api = {} as unknown as WorkspaceApi;

const animate = vi.fn((_frames: Keyframe[], _options: KeyframeAnimationOptions) => ({
  onfinish: null,
}));
let reducedMotion = false;
let unregister: () => void = () => undefined;

beforeEach(() => {
  vi.useFakeTimers();
  reducedMotion = false;
  animate.mockClear();
  Object.defineProperty(HTMLElement.prototype, "animate", { value: animate, configurable: true });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reducedMotion && query.includes("reduce"),
    addEventListener: (): undefined => undefined,
    removeEventListener: (): undefined => undefined,
  }));
  unregister = registerChatWindowRuntime("chat-1", {
    conversationId: "conversation-1",
    projectPath: "/work",
  });
});

afterEach(() => {
  unregister();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "animate");
});

function deliver(chatId: string, id: string, passages: number): void {
  act(() => {
    publishChatSourceDelivery(chatId, {
      sequence: 1,
      source: { kind: "capsule", id },
      passages,
    });
  });
}

const line = (id: string): Element | null => document.querySelector(`#conn-path-${id}`);

function renderLayer(): void {
  render(<ConnectionsLayer wins={wins} conns={conns} connecting={null} api={api} />);
}

describe("a connection moves only while its source delivers", () => {
  it("stays still without a delivery, and for another chat's delivery", () => {
    renderLayer();
    deliver("conversation-2", "cap-a", 8);

    expect(line("c-a")).not.toHaveAttribute("data-delivering");
    expect(animate).not.toHaveBeenCalled();
  });

  it("sends the delivering source's points along its own line, then calms", () => {
    renderLayer();
    deliver("conversation-1", "cap-a", 8);

    expect(line("c-a")).toHaveAttribute("data-delivering", "true");
    expect(line("c-a")).toHaveAttribute("data-intensity", "heavy");
    expect(line("c-b")).not.toHaveAttribute("data-delivering");
    expect(animate).toHaveBeenCalledTimes(emissionFor(8).count);
    const [frames] = animate.mock.calls[0] ?? [];
    // The first frame is at the pod (right), the last at the chat (left).
    expect(String(frames?.[0]?.["transform"])).toContain("translate(900.0px");
    expect(String(frames?.at(-1)?.["transform"])).toContain("translate(320.0px");

    act(() => {
      vi.advanceTimersByTime(Math.max(2000, deliveryMs(line("c-a")?.getAttribute("d") ?? "", 8)));
    });
    expect(line("c-a")).not.toHaveAttribute("data-delivering");
  });

  it("sends every delivery of one tick, not only the last", () => {
    renderLayer();
    act(() => {
      for (const [sequence, passages] of [
        [1, 24],
        [2, 1],
      ] as const) {
        publishChatSourceDelivery("conversation-1", {
          sequence,
          source: { kind: "capsule", id: "cap-a" },
          passages,
        });
      }
    });

    expect(animate).toHaveBeenCalledTimes(emissionFor(24).count + emissionFor(1).count);
  });

  it("stays active until the last point has arrived, however long the line is", () => {
    const long = "M0,0 C2000,0 2000,0 4000,0";
    const { count, gapMs } = emissionFor(1);
    const lastArrival = (count - 1) * gapMs + 2200;

    expect(deliveryMs(long, 1)).toBe(lastArrival);
  });

  it("drops the points of a window that moved", () => {
    const view = render(<ConnectionsLayer wins={wins} conns={conns} connecting={null} api={api} />);
    deliver("conversation-1", "cap-a", 3);
    expect(document.querySelector('[aria-hidden="true"] > span')).not.toBeNull();

    view.rerender(
      <ConnectionsLayer
        wins={[
          appWindow("chat-1", "chat", 0, 0),
          appWindow("pod-a", "connector", 900, 100),
          appWindow("pod-b", "connector", 900, 500),
        ]}
        conns={conns}
        connecting={null}
        api={api}
      />,
    );

    expect(document.querySelector('[aria-hidden="true"] > span')).toBeNull();
  });

  it("caps the moving points across all lines", () => {
    renderLayer();
    for (let i = 0; i < 12; i += 1) deliver("conversation-1", "cap-a", 24);

    expect(animate.mock.calls.length).toBeLessThanOrEqual(MAX_LIVE_POINTS);
  });

  it("still moves a further line when other lines hold the whole budget", () => {
    renderLayer();
    for (let i = 0; i < 12; i += 1) deliver("conversation-1", "cap-a", 24);
    const before = animate.mock.calls.length;
    deliver("conversation-1", "cap-b", 24);

    expect(animate.mock.calls.length - before).toBeGreaterThanOrEqual(3);
  });

  it("shows a still direction instead of movement when motion is reduced", () => {
    reducedMotion = true;
    renderLayer();
    deliver("conversation-1", "cap-a", 2);

    expect(animate).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[data-chevron="true"]')).toHaveLength(3);
  });
});

describe("the point budget", () => {
  it("does not give a cleared line's points back twice", () => {
    const layer = document.createElement("div");
    const made: { onfinish: null | (() => void) }[] = [];
    const record = (): { onfinish: null | (() => void) } => {
      const animation = { onfinish: null };
      made.push(animation);
      return animation;
    };
    Object.defineProperty(HTMLElement.prototype, "animate", { value: record, configurable: true });
    const send = (): number => {
      const before = made.length;
      emitParticles(layer, "p", "M0,0 C100,0 100,0 200,0", 24);
      return made.length - before;
    };
    const fill = (): number[] => Array.from({ length: 6 }, send);
    const first = fill();
    clearParticles(layer);
    for (const animation of made) animation.onfinish?.();

    expect(fill()).toEqual(first);
    clearParticles(layer);
  });
});

describe("delivery size", () => {
  it("sends more, denser and faster points for more passages, within bounds", () => {
    const small = emissionFor(1);
    const large = emissionFor(12);
    expect(large.count).toBeGreaterThan(small.count);
    expect(large.gapMs).toBeLessThan(small.gapMs);
    expect(large.speedPxPerSecond).toBeGreaterThan(small.speedPxPerSecond);
    expect(emissionFor(10_000)).toEqual(emissionFor(24));
  });

  it("samples only a cubic connection path", () => {
    expect(samplePath("M0,0 L10,10")).toEqual([]);
    const points = samplePath("M0,0 C50,0 50,0 100,0");
    expect(points[0]).toMatchObject({ x: 0, angle: 0 });
    expect(points.at(-1)?.x).toBeCloseTo(100);
  });
});

describe("a folder delivery finds its own connection", () => {
  const scope = { kind: "directory", root: "/work", relativePaths: ["docs"], connectedAtMs: 1 };
  const edge = {
    c: { id: "c-f", a: "chat-1", b: "files-1" },
    chatWindowId: "chat-1",
    d: "",
    scope: scope as never,
  };
  const runtimes = new Map([["chat-1", { conversationId: "conversation-1", projectPath: "/p" }]]);

  it.each([
    [["docs"], ["c-f"]],
    [["src"], []],
  ])("matches root and paths %j", (relativePaths, expected) => {
    const source = { kind: "folder", root: "/work", relativePaths } as const;

    expect(deliveryEdgeIds([edge], runtimes, "conversation-1", source)).toEqual(expected);
  });
});
