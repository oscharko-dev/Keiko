import type { ReactNode } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { ActionsMenu, type ActionsMenuItem } from "./ActionsMenu";

function items(onSelect: (key: string) => void): readonly ActionsMenuItem[] {
  return [
    { key: "deep", label: "Run a deep check", onSelect: () => onSelect("deep") },
    { key: "copy", label: "Copy check report", onSelect: () => onSelect("copy") },
    {
      key: "off",
      label: "Deactivate",
      danger: true,
      testId: "menu-off",
      onSelect: () => onSelect("off"),
    },
  ];
}

describe("ActionsMenu", () => {
  it("counts what waits behind the menu on its trigger and says what it counts", async () => {
    const { container } = render(
      <ActionsMenu
        label="More actions"
        items={items(vi.fn())}
        disabled={false}
        testId="menu"
        count={{ value: 2, description: "2 scheduled continuations" }}
      />,
    );
    const trigger = screen.getByTestId("menu");
    expect(trigger).toHaveAccessibleName("More actions");
    expect(trigger).toHaveAccessibleDescription("2 scheduled continuations");
    // The number a sighted person reads; the description alone would not show it.
    expect(within(container).getByText("2", { exact: true })).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("shows no count when nothing waits", () => {
    const { container } = render(
      <ActionsMenu
        label="More actions"
        items={items(vi.fn())}
        disabled={false}
        testId="menu"
        count={{ value: 0, description: "" }}
      />,
    );
    expect(screen.getByTestId("menu")).not.toHaveAccessibleDescription();
    expect(container).not.toHaveTextContent("0");
  });

  it("opens on the trigger, focuses the first item and runs the chosen one", async () => {
    const chosen = vi.fn();
    const { container } = render(
      <ActionsMenu label="More actions" items={items(chosen)} disabled={false} testId="menu" />,
    );
    const trigger = screen.getByTestId("menu");
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("data-size", "sm");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menuitem", { name: "Run a deep check" })).toHaveFocus();
    expect(screen.getByTestId("menu-off")).toHaveAttribute("data-danger", "true");
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy check report" }));
    expect(chosen).toHaveBeenCalledWith("copy");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it.each([
    ["the end", 40, "end"],
    ["the start when the list would reach past the window", -30, "start"],
  ])("hangs the list from %s of its trigger", (_name, left, side) => {
    const measured = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("window")) return new DOMRect(0, 0, 400, 200);
        if (this.getAttribute("role") === "menu") return new DOMRect(left, 0, 200, 100);
        return new DOMRect(left + 170, 0, 30, 30);
      });
    render(
      <div className="window">
        <ActionsMenu label="More" items={items(vi.fn())} disabled={false} />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("menu")).toHaveAttribute("data-side", side);
    measured.mockRestore();
  });

  it("keeps a wide task menu inside a 302px workbench when neither edge fits", () => {
    const measured = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("window")) return new DOMRect(100, 0, 302, 450);
        if (this.getAttribute("role") === "menu") return new DOMRect(94, 40, 296, 120);
        return new DOMRect(358, 0, 32, 32);
      });
    try {
      render(
        <div className="window">
          <ActionsMenu label="Task actions" items={items(vi.fn())} disabled={false} />
        </div>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
      expect(screen.getByRole("menu")).toHaveStyle({ translate: "6px" });
    } finally {
      measured.mockRestore();
    }
  });

  // The window's border is not room for the list, and a zoomed workspace scales what is measured.
  it.each([
    ["at the workspace's own size", 1],
    ["in a zoomed-out workspace", 0.5],
  ])("keeps a wide task menu inside the window's border %s", (_case, zoom) => {
    const inWindow = function (this: Element): boolean {
      return this.classList.contains("window");
    };
    const measured = [
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ) {
        if (inWindow.call(this)) return new DOMRect(100, 0, 282 * zoom, 450);
        if (this.getAttribute("role") === "menu") return new DOMRect(0, 40, 280 * zoom, 120);
        return new DOMRect(100 + 95 * zoom, 0, 28 * zoom, 28 * zoom);
      }),
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return inWindow.call(this) ? 282 : 0;
      }),
      vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (
        this: Element,
      ) {
        return inWindow.call(this) ? 280 : 0;
      }),
      vi.spyOn(Element.prototype, "clientLeft", "get").mockImplementation(function (this: Element) {
        return inWindow.call(this) ? 1 : 0;
      }),
    ];
    try {
      render(
        <div className="window">
          <ActionsMenu label="Task actions" items={items(vi.fn())} disabled={false} />
        </div>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
      const menu = screen.getByRole("menu");
      expect(menu.style.getPropertyValue("--actions-frame")).toBe("280px");
      // Hung from the trigger's end it would start 157px before the inner edge (1px into the window).
      expect(menu).toHaveStyle({ translate: "158px" });
    } finally {
      for (const spy of measured) spy.mockRestore();
    }
  });

  it("uses a shared Button for an opted-in visible trigger and restores keyboard focus", async () => {
    const { container } = render(
      <ActionsMenu
        label="Create pod"
        items={items(vi.fn())}
        disabled={false}
        trigger={<span>Create pod</span>}
        triggerVariant="primary"
      />,
    );

    const trigger = screen.getByRole("button", { name: "Create pod" });
    expect(trigger).toHaveAttribute("data-variant", "primary");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Create pod" });
    expect(trigger).toHaveAttribute("aria-controls", menu.id);
    expect(screen.getByRole("menuitem", { name: "Run a deep check" })).toHaveFocus();
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("moves with the arrow keys, wraps, and closes on Escape back to the trigger", () => {
    render(<ActionsMenu label="More actions" items={items(vi.fn())} disabled={false} />);
    const trigger = screen.getByRole("button", { name: "More actions" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(screen.getByRole("menuitem", { name: "Deactivate" })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "Run a deep check" })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "End" });
    expect(screen.getByRole("menuitem", { name: "Deactivate" })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "Home" });
    expect(screen.getByRole("menuitem", { name: "Run a deep check" })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "x" });
    expect(screen.getByRole("menuitem", { name: "Run a deep check" })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it.each([
    ["ArrowDown", "Run a deep check"],
    ["ArrowUp", "Deactivate"],
  ])("opens from %s on both kinds of trigger", (key, name) => {
    for (const trigger of [undefined, "More"]) {
      const view = render(
        <ActionsMenu label="More" items={items(vi.fn())} disabled={false} trigger={trigger} />,
      );
      const button = screen.getByRole("button", { name: "More" });
      button.focus();
      expect(fireEvent.keyDown(button, { key })).toBe(false);
      expect(screen.getByRole("menuitem", { name })).toHaveFocus();
      fireEvent.keyDown(document.activeElement ?? button, { key: "Escape" });
      expect(button).toHaveFocus();
      view.unmount();
    }
  });

  it("ignores arrow keys while the action is working or disabled", () => {
    for (const disabled of [true, false]) {
      const view = render(
        <ActionsMenu label="More" items={items(vi.fn())} disabled={disabled} working={!disabled} />,
      );
      fireEvent.keyDown(screen.getByRole("button", { name: "More" }), { key: "ArrowUp" });
      expect(screen.queryByRole("menu")).toBeNull();
      view.unmount();
    }
  });

  it("closes on Tab and on a press outside, and stays shut while disabled", () => {
    const { rerender } = render(
      <div>
        <span>outside</span>
        <ActionsMenu label="More actions" items={items(vi.fn())} disabled={false} />
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "More actions" });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByText("outside"));
    expect(screen.queryByRole("menu")).toBeNull();
    rerender(
      <div>
        <span>outside</span>
        <ActionsMenu label="More actions" items={items(vi.fn())} disabled />
      </div>,
    );
    expect(screen.getByRole("button", { name: "More actions" })).toBeDisabled();
  });

  it.each([
    ["the ⋯ trigger", {}],
    ["a visible trigger", { trigger: "More actions", triggerVariant: "ghost" }],
    ["a trigger with its own classes", { trigger: "More actions" }],
  ] as const)("keeps the focus on %s and stays shut while its choice is under way", (_, look) => {
    const view = (working: boolean): ReactNode => (
      <ActionsMenu
        label="More actions"
        items={items(vi.fn())}
        disabled={false}
        working={working}
        {...look}
      />
    );
    const { rerender } = render(view(false));
    const trigger = screen.getByRole("button", { name: "More actions" });
    trigger.focus();
    rerender(view(true));
    expect(trigger).toHaveFocus();
    expect(trigger).toBeEnabled();
    expect(trigger).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
