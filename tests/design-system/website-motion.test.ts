// @vitest-environment jsdom
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { renderPage } from "../../site/export.js";

class Clock {
  playState = "running";
  currentTime = 0;
  play(): void {
    this.playState = "running";
  }
  pause(): void {
    this.playState = "paused";
  }
  cancel(): void {
    this.playState = "idle";
  }
}

const listeners: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
class SceneObserver {
  constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
    listeners.push(callback);
  }
  observe(): void {
    listeners.at(-1)?.([{ isIntersecting: true }]);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, "animate");
  listeners.length = 0;
});

function exerciseControls(clocks: Clock[]): HTMLButtonElement {
  const first = document.querySelector<HTMLButtonElement>(".workspace .steps button");
  const play = document.querySelector<HTMLButtonElement>(".workspace .playback");
  if (!first || !play) throw new Error("Missing playback controls");
  const figure = first.closest("figure");
  if (!figure) throw new Error("Missing Chat demo");
  figure.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
  expect(clocks[0]?.playState).toBe("paused");
  figure.dispatchEvent(new PointerEvent("pointerleave"));
  expect(clocks[0]?.playState).toBe("running");
  first.focus();
  first.click();
  expect(clocks[0]?.playState).toBe("paused");
  expect(clocks[0]?.currentTime).toBe(Number(first.dataset.time) * 1000);
  expect(first.getAttribute("aria-pressed")).toBe("true");
  play.focus();
  play.click();
  expect(clocks[0]?.playState).toBe("running");
  play.click();
  return play;
}

it("keeps all effects on one clock through pause, seeking and reduced motion", async () => {
  const html = readFileSync(resolve(import.meta.dirname, "../../site/index.html"), "utf8");
  const layout = new DOMParser().parseFromString(renderPage("index", html), "text/html");
  document.body.replaceWith(layout.body);
  const invalid = document.createElement("span");
  invalid.dataset.stream = "4,3";
  invalid.textContent = "Keep the original sentence.";
  document.querySelector(".workspace .scene")?.append(invalid);
  const motion = Object.assign(new EventTarget(), { matches: false });
  const clocks: Clock[] = [];
  vi.stubGlobal("matchMedia", () => motion);
  vi.stubGlobal("IntersectionObserver", SceneObserver);
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value: () => {
      const effect = new Clock();
      clocks.push(effect);
      return effect;
    },
  });
  await import("../../site/demos.js");
  expect(invalid.childElementCount).toBe(0);
  expect(invalid.textContent).toBe("Keep the original sentence.");
  expect(listeners).toHaveLength(6);
  expect(clocks.length).toBeGreaterThan(6);
  expect(document.querySelectorAll(".elapsed")).toHaveLength(6);
  expect(document.querySelector(".draft [data-stream]")?.textContent).toContain(
    "How many approvals",
  );
  for (const listener of listeners) listener([{ isIntersecting: false }]);
  expect(clocks.every((clock) => clock.playState === "paused")).toBe(true);
  for (const listener of listeners) listener([{ isIntersecting: true }]);
  expect(clocks.every((clock) => clock.playState === "running")).toBe(true);
  const play = exerciseControls(clocks);
  expect(document.querySelectorAll(".scene .cue")).toHaveLength(6);
  const draft = document.querySelectorAll(".workspace .draft [data-stream] span");
  expect(draft.length).toBeGreaterThan(1);
  expect(draft.length).toBeLessThan(20);
  expect(document.querySelectorAll(".terminal .typing")).toHaveLength(5);
  motion.matches = true;
  // A visibility notification can precede delivery of the media change.
  listeners.at(-1)?.([{ isIntersecting: false }]);
  expect(document.querySelectorAll(".playback[hidden]")).toHaveLength(0);
  motion.dispatchEvent(Object.assign(new Event("change"), { matches: true }));
  expect(document.querySelectorAll(".playback[hidden]")).toHaveLength(6);
  expect(document.activeElement).toBe(document.querySelector(".workspace figcaption"));
  expect(clocks.every((clock) => clock.playState === "idle")).toBe(true);
  expect(play.hidden).toBe(true);
});
