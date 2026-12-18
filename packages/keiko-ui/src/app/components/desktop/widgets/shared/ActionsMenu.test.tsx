import { fireEvent, render, screen } from "@testing-library/react";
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
  it("opens on the trigger, focuses the first item and runs the chosen one", async () => {
    const chosen = vi.fn();
    const { container } = render(
      <ActionsMenu label="More actions" items={items(chosen)} disabled={false} testId="menu" />,
    );
    const trigger = screen.getByTestId("menu");
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("data-size", "md");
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

  it("moves with the arrow keys, wraps, and closes on Escape back to the trigger", () => {
    render(<ActionsMenu label="More actions" items={items(vi.fn())} disabled={false} size="sm" />);
    const trigger = screen.getByRole("button", { name: "More actions" });
    expect(trigger).toHaveAttribute("data-size", "sm");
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
});
