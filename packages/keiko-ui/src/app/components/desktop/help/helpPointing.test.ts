import { afterEach, describe, expect, it } from "vitest";
import {
  HELP_POINTING_ATTRIBUTE,
  markHelpPointing,
  resolveHelpPointing,
  revealHelpTarget,
  type PointingProbe,
  type PointingRequest,
} from "./helpPointing";
import type { HelpStepTarget } from "./helpStepControls";

afterEach(() => {
  document.body.replaceChildren();
});

interface FrameOptions {
  readonly id: string;
  readonly type: string;
  readonly z: number;
  readonly minimized?: boolean;
  readonly targets?: readonly string[];
}

/** A window frame as the workspace renders it, with one button per target. */
function frame({ id, type, z, minimized = false, targets = [] }: FrameOptions): HTMLElement {
  const section = document.createElement("section");
  section.className = "window";
  section.dataset.windowId = id;
  section.dataset.windowType = type;
  section.style.zIndex = String(z);
  section.hidden = minimized;
  for (const target of targets) section.append(control(target));
  document.body.append(section);
  return section;
}

function control(target: string): HTMLElement {
  const button = document.createElement("button");
  button.dataset.helpTarget = target;
  return button;
}

const MODEL: HelpStepTarget = { target: "chat.model.change", home: "chat" };
const RAIL: HelpStepTarget = { target: "rail.settings", home: "shell" };
const TAB: HelpStepTarget = { target: "settings.tabs.models", home: "settings" };

function request(
  targets: readonly HelpStepTarget[],
  sourceWindowId: string | null = null,
): PointingRequest {
  return { topic: "chat", targets, sourceWindowId };
}

/** A probe that sees everything on screen except what the test names. */
function probe(hidden: readonly Element[] = [], covered: readonly Element[] = []): PointingProbe {
  return {
    isRendered: (element) => !hidden.includes(element),
    isCovered: (element) => covered.includes(element),
  };
}

function targetIn(window: HTMLElement, target: string): Element {
  const found = window.querySelector(`[data-help-target="${target}"]`);
  if (found === null) throw new Error(`no ${target}`);
  return found;
}

describe("resolveHelpPointing", () => {
  it("finds a step's control in the window the guide was opened from", () => {
    const front = frame({ id: "chat-2", type: "chat", z: 9, targets: ["chat.model.change"] });
    const source = frame({ id: "chat-1", type: "chat", z: 3, targets: ["chat.model.change"] });
    const result = resolveHelpPointing(document, request([MODEL], "chat-1"), probe());
    expect(result.outcome).toBe("shown");
    expect(result.elements).toEqual([targetIn(source, "chat.model.change")]);
    expect(result.elements).not.toContain(targetIn(front, "chat.model.change"));
  });

  it.each([
    ["was closed", "chat-9", false],
    ["is minimized", "chat-1", true],
    ["is unknown", null, false],
  ])(
    "falls back to the frontmost window of the kind when the source %s",
    (_case, id, minimized) => {
      frame({ id: "chat-1", type: "chat", z: 12, minimized, targets: ["chat.model.change"] });
      frame({ id: "chat-2", type: "chat", z: 4, targets: ["chat.model.change"] });
      const front = frame({ id: "chat-3", type: "chat", z: 8, targets: ["chat.model.change"] });
      const result = resolveHelpPointing(document, request([MODEL], id), probe());
      expect(result.outcome).toBe("shown");
      expect(result.elements).toEqual([targetIn(front, "chat.model.change")]);
    },
  );

  it("looks for a control of another window in the frontmost window of that kind, never the source", () => {
    frame({ id: "chat-1", type: "chat", z: 5, targets: ["settings.tabs.models"] });
    const settings = frame({ id: "settings", type: "settings", z: 2, targets: [TAB.target] });
    const result = resolveHelpPointing(document, request([TAB], "chat-1"), probe());
    expect(result.elements).toEqual([targetIn(settings, TAB.target)]);
  });

  it("finds a control of the app's frame outside every window", () => {
    const rail = control("rail.settings");
    document.body.append(rail);
    // A window that happens to carry the same id is not the frame's control.
    frame({ id: "chat-1", type: "chat", z: 1, targets: ["rail.settings"] });
    const result = resolveHelpPointing(document, request([RAIL]), probe());
    expect(result).toEqual({ outcome: "shown", elements: [rail] });
  });

  it("says no-window when no window that could carry the control is shown", () => {
    frame({ id: "files", type: "files", z: 1, targets: ["chat.model.change"] });
    frame({ id: "chat-1", type: "chat", z: 2, minimized: true, targets: ["chat.model.change"] });
    expect(resolveHelpPointing(document, request([MODEL], "chat-1"), probe())).toEqual({
      outcome: "no-window",
      elements: [],
    });
  });

  it("says not-visible when the window is open but shows no such control", () => {
    const chat = frame({ id: "chat-1", type: "chat", z: 1, targets: ["chat.model.change"] });
    const missing = resolveHelpPointing(
      document,
      request([{ target: "chat.send.cancel", home: "chat" }], "chat-1"),
      probe(),
    );
    expect(missing).toEqual({ outcome: "not-visible", elements: [] });
    // Present in the document but taking up no space: a closed tab, a collapsed section.
    const unrendered = [targetIn(chat, "chat.model.change")];
    expect(resolveHelpPointing(document, request([MODEL], "chat-1"), probe(unrendered))).toEqual({
      outcome: "not-visible",
      elements: [],
    });
  });

  it("says covered and still marks the control when another window lies over it", () => {
    const chat = frame({ id: "chat-1", type: "chat", z: 1, targets: ["chat.model.change"] });
    const model = targetIn(chat, "chat.model.change");
    expect(resolveHelpPointing(document, request([MODEL], "chat-1"), probe([], [model]))).toEqual({
      outcome: "covered",
      elements: [model],
    });
  });

  it("reports the best outcome of a step that names several controls and marks all on screen", () => {
    const chat = frame({ id: "chat-1", type: "chat", z: 1, targets: ["chat.model.change"] });
    const rail = control("rail.settings");
    document.body.append(rail);
    const model = targetIn(chat, "chat.model.change");
    // The model picker is covered, Settings is not open, the rail button is in view.
    const result = resolveHelpPointing(
      document,
      request([MODEL, RAIL, TAB], "chat-1"),
      probe([], [model]),
    );
    expect(result).toEqual({ outcome: "shown", elements: [model, rail] });
    expect(
      resolveHelpPointing(document, request([MODEL, TAB], "chat-1"), probe([], [model])).outcome,
    ).toBe("covered");
    expect(resolveHelpPointing(document, request([TAB], "chat-1"), probe()).outcome).toBe(
      "no-window",
    );
  });

  it("serves a related window with the guide of the window it belongs to", () => {
    const pod = frame({
      id: "connector-1",
      type: "connector",
      z: 1,
      targets: ["chat.model.change"],
    });
    const target: HelpStepTarget = { target: "chat.model.change", home: "localKnowledge" };
    const result = resolveHelpPointing(
      document,
      { topic: "localKnowledge", targets: [target], sourceWindowId: "connector-1" },
      probe(),
    );
    expect(result.elements).toEqual([targetIn(pod, "chat.model.change")]);
  });

  it("finds a control in a related window when the window asked from does not carry it", () => {
    const preview: HelpStepTarget = { target: "governedDelivery.ui.preview", home: "governedGit" };
    frame({ id: "git-1", type: "governedGit", z: 9 });
    frame({ id: "pr-1", type: "governedPullRequest", z: 2, targets: [preview.target] });
    const merge = frame({ id: "merge-1", type: "governedMerge", z: 5, targets: [preview.target] });
    const result = resolveHelpPointing(
      document,
      { topic: "governedGit", targets: [preview], sourceWindowId: "git-1" },
      probe(),
    );
    // Of the two related windows that carry it, the one in front.
    expect(result).toEqual({ outcome: "shown", elements: [targetIn(merge, preview.target)] });
  });

  it("never lets a second window of the same kind stand in for the one asked from", () => {
    frame({ id: "chat-1", type: "chat", z: 1 });
    frame({ id: "chat-2", type: "chat", z: 7, targets: ["chat.model.change"] });
    expect(resolveHelpPointing(document, request([MODEL], "chat-1"), probe())).toEqual({
      outcome: "not-visible",
      elements: [],
    });
  });

  it("points at one control when a list repeats it: the first that is in view", () => {
    const chat = frame({
      id: "chat-1",
      type: "chat",
      z: 1,
      targets: ["chat.model.change", "chat.model.change", "chat.model.change"],
    });
    const [first, second, third] = [...chat.querySelectorAll("button")];
    if (first === undefined || second === undefined || third === undefined) throw new Error("rows");
    const ask = request([MODEL], "chat-1");
    expect(resolveHelpPointing(document, ask, probe()).elements).toEqual([first]);
    // The first row is scrolled out of view or lies under another window: the next one is shown.
    expect(resolveHelpPointing(document, ask, probe([], [first]))).toEqual({
      outcome: "shown",
      elements: [second],
    });
    expect(resolveHelpPointing(document, ask, probe([first], [second])).elements).toEqual([third]);
    // None is in view: the first one on screen is marked and the step says it is covered.
    expect(resolveHelpPointing(document, ask, probe([first], [second, third]))).toEqual({
      outcome: "covered",
      elements: [second],
    });
  });

  it("says no-window for a step without any target", () => {
    expect(resolveHelpPointing(document, request([]), probe())).toEqual({
      outcome: "no-window",
      elements: [],
    });
  });
});

describe("markHelpPointing", () => {
  it("marks exactly the given controls and takes the mark from every other", () => {
    const chat = frame({
      id: "chat-1",
      type: "chat",
      z: 1,
      targets: ["chat.model.change", "chat.send.cancel"],
    });
    const model = targetIn(chat, "chat.model.change");
    const stop = targetIn(chat, "chat.send.cancel");
    markHelpPointing(document, [model]);
    expect(model).toHaveAttribute(HELP_POINTING_ATTRIBUTE, "true");
    expect(stop).not.toHaveAttribute(HELP_POINTING_ATTRIBUTE);

    markHelpPointing(document, [stop]);
    expect(model).not.toHaveAttribute(HELP_POINTING_ATTRIBUTE);
    expect(stop).toHaveAttribute(HELP_POINTING_ATTRIBUTE, "true");

    markHelpPointing(document, []);
    expect(document.querySelectorAll(`[${HELP_POINTING_ATTRIBUTE}]`)).toHaveLength(0);
  });

  it("changes nothing else about a control: no focus, no click, no other attribute", () => {
    const chat = frame({ id: "chat-1", type: "chat", z: 1, targets: ["chat.model.change"] });
    const model = targetIn(chat, "chat.model.change");
    let clicks = 0;
    model.addEventListener("click", () => {
      clicks += 1;
    });
    const before = model.getAttributeNames();
    markHelpPointing(document, [model]);
    expect(clicks).toBe(0);
    expect(document.activeElement).toBe(document.body);
    expect(model.getAttributeNames()).toEqual([...before, HELP_POINTING_ATTRIBUTE]);
  });
});

function box(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 0,
    width: 0,
    x: 0,
    y: top,
  } as DOMRect;
}

describe("revealHelpTarget", () => {
  /** A scrolling list inside a window whose content is shown at `scale` of its own size. */
  function scrollingWindow(
    scale: number,
    controlTop: number,
  ): { list: HTMLElement; item: Element } {
    const chat = frame({ id: "chat-1", type: "chat", z: 1 });
    const list = document.createElement("div");
    list.style.overflowY = "auto";
    const item = control("chat.regenerate.action");
    list.append(item);
    chat.append(list);
    Object.defineProperties(list, {
      scrollHeight: { value: 2000 },
      clientHeight: { value: 400 },
      offsetHeight: { value: 400 },
    });
    list.getBoundingClientRect = (): DOMRect => box(100, 400 * scale);
    item.getBoundingClientRect = (): DOMRect => box(controlTop, 20 * scale);
    return { list, item };
  }

  it("scrolls the control's own list so the control comes to its middle", () => {
    const { list, item } = scrollingWindow(1, 900);
    revealHelpTarget(item);
    // The control's middle (910) moves to the list's middle (300).
    expect(list.scrollTop).toBe(610);
  });

  it("translates screen pixels into the list's own in a zoomed window", () => {
    const { list, item } = scrollingWindow(0.5, 500);
    revealHelpTarget(item);
    // On screen the middles are 505 and 200: 305 screen pixels are 610 of the list's own.
    expect(list.scrollTop).toBe(610);
  });

  it("leaves a control alone that is already in view, or that sits in no scrolling area", () => {
    const { list, item } = scrollingWindow(1, 300);
    revealHelpTarget(item);
    expect(list.scrollTop).toBe(0);

    const fixed = frame({ id: "files", type: "files", z: 2, targets: ["filesWidget.refresh"] });
    expect(() => {
      revealHelpTarget(targetIn(fixed, "filesWidget.refresh"));
    }).not.toThrow();
  });
});
