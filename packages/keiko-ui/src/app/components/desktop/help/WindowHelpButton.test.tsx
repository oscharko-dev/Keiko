import { fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { translateOptionalWidget } from "@/lib/optional-widget-i18n";
import { helpContent } from "./helpContent";
import { WindowHelpButton } from "./WindowHelpButton";

const en = (
  key: Parameters<typeof translateOptionalWidget>[1],
  values?: Record<string, string>,
): string => translateOptionalWidget("en", key, values);

function renderButton(onOpen = vi.fn()): HTMLElement {
  render(<WindowHelpButton topic="localKnowledge" windowTitle="Local Knowledge" onOpen={onOpen} />);
  return screen.getByRole("button", { name: en("help.button.aria", { label: "Local Knowledge" }) });
}

describe("WindowHelpButton", () => {
  it("describes the window through its tooltip", () => {
    const button = renderButton();
    const tooltip = screen.getByRole("tooltip", { hidden: true });
    expect(button).toHaveAttribute("aria-describedby", tooltip.id);
    // The window frame hides its ports while this wrapper is hovered (WindowFrameHelp.module.css).
    expect(button.closest("[data-window-help]")).toContainElement(tooltip);
    expect(tooltip).toHaveTextContent(en("help.tooltip.eyebrow", { label: "Local Knowledge" }));
    expect(tooltip).toHaveTextContent(en("help.tooltip.heading"));
    expect(tooltip).toHaveTextContent(en(helpContent("localKnowledge").summaryKey));
    for (const key of helpContent("localKnowledge").pointKeys) {
      expect(tooltip).toHaveTextContent(en(key));
    }
    expect(tooltip).toHaveTextContent(en("help.tooltip.open"));
  });

  it("opens the guide for its topic on click", () => {
    const onOpen = vi.fn();
    fireEvent.click(renderButton(onOpen));
    expect(onOpen).toHaveBeenCalledWith("localKnowledge");
  });

  it("keeps its press from reaching the window underneath", () => {
    const outer = vi.fn();
    const { container } = render(
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- test probe for event propagation
      <div onPointerDown={outer}>
        <WindowHelpButton topic="chat" windowTitle="Chat" onOpen={vi.fn()} />
      </div>,
    );
    const button = container.querySelector("button");
    if (button === null) throw new Error("button not rendered");
    fireEvent.pointerDown(button);
    expect(outer).not.toHaveBeenCalled();
  });

  it("hides the explanation on Escape until the pointer leaves", () => {
    const button = renderButton();
    const anchor = button.parentElement;
    expect(anchor).not.toHaveAttribute("data-dismissed");
    fireEvent.keyDown(button, { key: "Escape" });
    expect(anchor).toHaveAttribute("data-dismissed", "true");
    fireEvent.pointerLeave(button);
    expect(anchor).not.toHaveAttribute("data-dismissed");
  });

  it("lets Escape through when the explanation is already hidden", () => {
    const outer = vi.fn();
    render(
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- test probe for event propagation
      <div onKeyDown={outer}>
        <WindowHelpButton topic="chat" windowTitle="Chat" onOpen={vi.fn()} />
      </div>,
    );
    const button = screen.getByRole("button");
    fireEvent.keyDown(button, { key: "Escape" });
    expect(outer).not.toHaveBeenCalled();
    fireEvent.keyDown(button, { key: "Escape" });
    expect(outer).toHaveBeenCalledTimes(1);
    fireEvent.blur(button);
    expect(button.parentElement).not.toHaveAttribute("data-dismissed");
  });

  it("jest-axe: has no violations", async () => {
    renderButton();
    // The button is window chrome; the window section around it is the landmark in the product.
    const results = await axe(document.body, { rules: { region: { enabled: false } } });
    expect(results).toHaveNoViolations();
  });
});
