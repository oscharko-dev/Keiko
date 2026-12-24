import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishChatSourceDelivery } from "@/lib/chat-source-flow";
import type { WorkspaceApi } from "../hooks/useWorkspace.types";
import { registerChatWindowRuntime } from "./chatWindowActivity";
import { deliveryMs, emissionFor, samplePath } from "./connectionParticles";
import { ConnectionsLayer } from "./ConnectionsLayer";
import type { AppWindow, Connection } from "./types";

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
      vi.advanceTimersByTime(deliveryMs(8));
    });
    expect(line("c-a")).not.toHaveAttribute("data-delivering");
  });

  it("shows a still direction instead of movement when motion is reduced", () => {
    reducedMotion = true;
    renderLayer();
    deliver("conversation-1", "cap-a", 2);

    expect(animate).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[data-chevron="true"]')).toHaveLength(3);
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
