import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Button } from "./Button";

describe("Button", () => {
  it("defaults to a bordered medium button that never submits a form by accident", () => {
    const onSubmit = vi.fn((event: SubmitEvent) => event.preventDefault());
    render(
      <form onSubmit={(event) => onSubmit(event.nativeEvent as SubmitEvent)}>
        <Button>Save</Button>
      </form>,
    );
    const button = screen.getByRole("button", { name: "Save" });
    expect(button).toHaveAttribute("type", "button");
    expect(button).toHaveAttribute("data-variant", "default");
    expect(button).toHaveAttribute("data-size", "md");
    fireEvent.click(button);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("carries variant, size, shape and alignment as classes and forwards its ref", () => {
    const ref = createRef<HTMLButtonElement>();
    render(
      <Button
        ref={ref}
        variant="accent"
        size="sm"
        iconOnly
        aligned
        className="extra"
        aria-label="Go"
      >
        →
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Go" });
    expect(ref.current).toBe(button);
    expect(button).toHaveAttribute("data-variant", "accent");
    expect(button).toHaveAttribute("data-size", "sm");
    expect(button.className).toMatch(/cmpButtonSm/);
    expect(button.className).toMatch(/cmpButtonIcon/);
    expect(button.className).toMatch(/cmpButtonAligned/);
    expect(button.className).toMatch(/cmpButton_accent/);
    expect(button.className).toContain("extra");
  });

  it("submits only when asked to", () => {
    const onSubmit = vi.fn((event: SubmitEvent) => event.preventDefault());
    render(
      <form onSubmit={(event) => onSubmit(event.nativeEvent as SubmitEvent)}>
        <Button type="submit" variant="primary">
          Send
        </Button>
      </form>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
