import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRef, type ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { parse, Rule } from "postcss";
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

  // #4667: near-black ink on a solid danger fill read 2.85:1 in the light theme.
  it("writes the destructive action in the danger color and never fills it solid", () => {
    const seen: Record<string, string>[] = [];
    parse(readFileSync(join(import.meta.dirname, "Button.module.css"), "utf8")).walkRules(
      /^\.cmpButton_danger/,
      (rule) => {
        const declared: Record<string, string> = {};
        rule.walkDecls((declaration) => {
          declared[declaration.prop] = declaration.value;
        });
        seen.push(declared);
      },
    );
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ background: "transparent", color: "var(--feedback-danger)" });
    // Under the pointer it takes a tint, and the ink stays.
    expect(seen[1]?.background).toBe(
      "color-mix(in oklch, var(--feedback-danger) 10%, transparent)",
    );
    expect(seen[1]).not.toHaveProperty("color");
    render(<Button variant="danger">Remove</Button>);
    expect(screen.getByRole("button", { name: "Remove" }).className).toMatch(/cmpButton_danger/);
  });

  // Red says that something failed or is about to be lost; a delete at rest or switched off is neither.
  it("shows the quiet delete in red only under the pointer or with keyboard focus", () => {
    const red: string[] = [];
    parse(readFileSync(join(import.meta.dirname, "Button.module.css"), "utf8")).walkDecls(
      /./,
      (declaration) => {
        const rule = declaration.parent;
        if (rule instanceof Rule && declaration.value.includes("--feedback-danger"))
          red.push(...rule.selectors.filter((selector) => selector.includes("quiet-destructive")));
      },
    );
    expect(new Set(red)).toEqual(
      new Set([
        '.cmpButton_quiet-destructive:is(:hover, :focus-visible):not(:disabled, [aria-disabled="true"])',
      ]),
    );
    const off: Record<string, string> = {};
    parse(readFileSync(join(import.meta.dirname, "Button.module.css"), "utf8")).walkRules(
      (rule) => {
        if (rule.selector === '.cmpButton_quiet-destructive:is(:disabled, [aria-disabled="true"])')
          rule.walkDecls((declaration) => {
            off[declaration.prop] = declaration.value;
          });
      },
    );
    expect(off).toEqual({
      "border-style": "dashed",
      background: "var(--surface-inset)",
      color: "var(--text-secondary)",
      opacity: "1",
    });
    render(<Button variant="quiet-destructive">Delete</Button>);
    expect(screen.getByRole("button", { name: "Delete" }).className).toMatch(
      /cmpButton_quiet-destructive/,
    );
  });

  it("stays focusable while its request runs, but neither acts nor submits again", () => {
    const onClick = vi.fn();
    const onSubmit = vi.fn((event: SubmitEvent) => event.preventDefault());
    const view = (working: boolean): ReactNode => (
      <form onSubmit={(event) => onSubmit(event.nativeEvent as SubmitEvent)}>
        <Button type="submit" working={working} onClick={onClick}>
          Send
        </Button>
      </form>
    );
    const { rerender } = render(view(false));
    const button = screen.getByRole("button", { name: "Send" });
    expect(button).not.toHaveAttribute("aria-disabled");
    button.focus();
    rerender(view(true));
    expect(button).toHaveFocus();
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("aria-busy", "true");
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("gives way under the press like the design system's button, unless it is switched off", () => {
    const pressed = (css: string, selector: string): string[] => {
      const moves: string[] = [];
      parse(css).walkRules((rule) => {
        if (rule.selector === selector)
          rule.walkDecls("transform", (declaration) => void moves.push(declaration.value));
      });
      return moves;
    };
    const reference = readFileSync(
      join(import.meta.dirname, "../../../../../../../../design-system/components.css"),
      "utf8",
    );
    const button = readFileSync(join(import.meta.dirname, "Button.module.css"), "utf8");
    const expected = pressed(reference, ".c-btn:active");
    expect(expected).toHaveLength(1);
    expect(pressed(button, '.cmpButton:active:not(:disabled, [aria-disabled="true"])')).toEqual(
      expected,
    );
  });
});
