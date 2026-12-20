import type { RefObject } from "react";
import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { translate } from "@/lib/i18n";
import { translateOptionalWidget } from "@/lib/optional-widget-i18n";
import { workspaceApiFixture } from "../../../../test-utils/workspace-api-fixture";
import { helpTopicForWindow } from "../help/helpTopics";
import { WindowFrame } from "./WindowFrame";
import type { AppWindow } from "./types";
import { localizedWindowTitle, WIN_TYPES, type WindowType } from "./WindowsRegistry";

vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

function appWindow(type: WindowType): AppWindow {
  return {
    id: `${type}-1`,
    type,
    x: 40,
    y: 40,
    w: 520,
    h: 420,
    z: 1,
    cfg: {},
    max: false,
    zoom: 1,
  };
}

function workspaceRef(): RefObject<HTMLElement | null> {
  const element = document.createElement("div");
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 1200,
    bottom: 900,
    width: 1200,
    height: 900,
    toJSON: () => ({}),
  } as DOMRect);
  return { current: element };
}

function renderFrame(type: WindowType, add = vi.fn(() => "help")): HTMLElement {
  const { container } = render(
    <WindowFrame
      win={appWindow(type)}
      top
      connState={null}
      linkRevision={0}
      api={workspaceApiFixture({ add })}
      wsRef={workspaceRef()}
    />,
  );
  const section = container.querySelector<HTMLElement>("section.window");
  if (section === null) throw new Error("window section not rendered");
  return section;
}

function helpLabel(type: WindowType): string {
  return translateOptionalWidget("en", "help.button.aria", {
    label: localizedWindowTitle((key, values) => translate("en", key, values), type),
  });
}

const windowTypes = Object.keys(WIN_TYPES) as WindowType[];
const windowsWithHelp = windowTypes.filter((type) => helpTopicForWindow(type) !== null);
const windowsWithoutHelp = windowTypes.filter((type) => helpTopicForWindow(type) === null);

describe("WindowFrame help button", () => {
  it.each(windowsWithHelp)("shows the help button inside the %s window", async (type) => {
    renderFrame(type);
    expect(await screen.findByRole("button", { name: helpLabel(type) })).toBeInTheDocument();
  });

  it.each(windowsWithoutHelp)("has no help button in the %s window", async (type) => {
    renderFrame(type);
    // The button loads after the first paint, so a window with a guide proves it had time to appear.
    renderFrame("files");
    await screen.findByRole("button", { name: helpLabel("files") });
    expect(screen.queryByRole("button", { name: helpLabel(type) })).not.toBeInTheDocument();
  });

  it("names each open guide after the window it explains", async () => {
    const { container } = render(
      <WindowFrame
        win={{ ...appWindow("help"), cfg: { topic: "localKnowledge" } }}
        top
        connState={null}
        linkRevision={0}
        api={workspaceApiFixture({})}
        wsRef={workspaceRef()}
      />,
    );
    const section = container.querySelector<HTMLElement>("section.window");
    expect(section?.getAttribute("aria-label")).toMatch(/^Help · Local Knowledge/);
    renderFrame("files");
    await screen.findByRole("button", { name: helpLabel("files") });
    expect(screen.getAllByRole("button", { name: /^Help for / })).toHaveLength(1);
  });

  it("opens the Help window on the clicked window's guide", async () => {
    const add = vi.fn(() => "help");
    renderFrame("localKnowledge", add);
    fireEvent.click(await screen.findByRole("button", { name: helpLabel("localKnowledge") }));
    // The guide opens once the lazy help module is in, outside the first page load.
    await vi.waitFor(() => {
      // The guide learns which window asked, so it points at that window's controls (#4710).
      expect(add).toHaveBeenCalledWith(
        "help",
        { topic: "localKnowledge", sourceWindowId: "localKnowledge-1" },
        expect.any(Function),
      );
    });
  });

  it("opens the guide with F1 from anywhere inside the window", async () => {
    const add = vi.fn(() => "help");
    const section = renderFrame("files", add);
    const inner = section.querySelector<HTMLElement>("[data-window-body]");
    if (inner === null) throw new Error("window body not rendered");
    const f1 = createEvent.keyDown(inner, { key: "F1" });
    fireEvent(inner, f1);
    expect(f1.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(add).toHaveBeenCalledWith(
        "help",
        { topic: "files", sourceWindowId: "files-1" },
        expect.any(Function),
      );
    });
  });

  it.each(windowTypes)("tells a guide which kind of window the %s frame is", (type) => {
    const section = renderFrame(type);
    expect(section.dataset.windowType).toBe(type);
    expect(section.dataset.windowId).toBe(`${type}-1`);
  });

  it("keeps the Help window in front when F1 follows a click into a text field", async () => {
    vi.useFakeTimers();
    try {
      const add = vi.fn(() => "help");
      const activateWindow = vi.fn();
      const { container } = render(
        <WindowFrame
          win={appWindow("files")}
          top={false}
          connState={null}
          linkRevision={0}
          api={workspaceApiFixture({ add, activateWindow })}
          wsRef={workspaceRef()}
        />,
      );
      const body = container.querySelector<HTMLElement>("[data-window-body]");
      if (body === null) throw new Error("window body not rendered");
      const field = document.createElement("input");
      body.append(field);
      // A click into a text field raises its window only after a short delay (text selection).
      fireEvent.pointerDown(field, { button: 0 });
      field.focus();
      fireEvent.keyDown(field, { key: "F1" });
      vi.runAllTimers();
      vi.useRealTimers();
      await vi.waitFor(() => {
        expect(add).toHaveBeenCalledWith(
          "help",
          { topic: "files", sourceWindowId: "files-1" },
          expect.any(Function),
        );
      });
      expect(activateWindow).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves F1 alone in a window without a guide", () => {
    const add = vi.fn(() => "help");
    const section = renderFrame("terminal", add);
    const f1 = createEvent.keyDown(section, { key: "F1" });
    fireEvent(section, f1);
    expect(add).not.toHaveBeenCalled();
    expect(f1.defaultPrevented).toBe(false);
  });
});
