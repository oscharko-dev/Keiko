import { useRef, type ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useFocusFallback } from "./useFocusFallback";

function Section({
  names,
  disabled = [],
}: {
  readonly names: readonly string[];
  readonly disabled?: readonly string[];
}): ReactNode {
  const focus = useFocusFallback<HTMLElement>();
  return (
    <section {...focus} tabIndex={-1} aria-label="List">
      {names.map((name) => (
        <button key={name} type="button" disabled={disabled.includes(name)}>
          {name}
        </button>
      ))}
    </section>
  );
}
const button = (name: string): HTMLElement => screen.getByRole("button", { name });

describe("useFocusFallback", () => {
  it("counts from the place a control had last, not from the one it was focused at", () => {
    const { rerender } = render(<Section names={["one", "two", "three", "four"]} />);
    button("three").focus();
    rerender(<Section names={["two", "three", "four", "five"]} />);
    expect(button("three")).toHaveFocus();
    rerender(<Section names={["two", "four", "five"]} />);
    expect(button("four")).toHaveFocus();
  });

  it("goes to the next control that still works when several stop working at once", () => {
    const names = ["one", "two", "three", "four", "five"];
    const { rerender } = render(<Section names={names} />);
    button("three").focus();
    rerender(<Section names={names} disabled={["two", "three"]} />);
    expect(button("four")).toHaveFocus();
    rerender(<Section names={names} disabled={["two", "three", "four", "five"]} />);
    expect(button("one")).toHaveFocus();
  });

  it("goes on after a control that stopped working, not to one before it that now works", () => {
    const names = ["one", "two", "three", "four"];
    const { rerender } = render(<Section names={names} disabled={["two"]} />);
    button("three").focus();
    rerender(<Section names={names} disabled={["three"]} />);
    expect(button("four")).toHaveFocus();
  });

  it("goes back to the nearest control before when none after it works", () => {
    const { rerender } = render(<Section names={["one", "two", "three"]} />);
    button("three").focus();
    rerender(<Section names={["one", "two", "three"]} disabled={["three"]} />);
    expect(button("two")).toHaveFocus();
  });

  it("goes to the control that took the place of the one that left", () => {
    const { rerender } = render(<Section names={["one", "two", "three"]} />);
    button("two").focus();
    rerender(<Section names={["one", "new", "three"]} />);
    expect(button("new")).toHaveFocus();
  });

  it("remembers the control while the whole browser window loses the focus", () => {
    const { rerender } = render(<Section names={["one", "two"]} />);
    button("one").focus();
    // The window's blur reaches the control, which stays the active element.
    fireEvent.blur(button("one"));
    rerender(<Section names={["two"]} />);
    expect(button("two")).toHaveFocus();
  });

  it("leaves a focus alone that moved out of the section", () => {
    const view = (names: readonly string[]): ReactNode => (
      <>
        <Section names={names} />
        <button type="button">outside</button>
      </>
    );
    const { rerender } = render(view(["one", "two"]));
    button("one").focus();
    button("outside").focus();
    rerender(view(["two"]));
    expect(button("outside")).toHaveFocus();
  });

  describe("with a named place to go on", () => {
    function Panel({ parts }: { readonly parts: readonly string[] }): ReactNode {
      const heading = useRef<HTMLHeadingElement>(null);
      const focus = useFocusFallback<HTMLDivElement>(() => heading.current);
      return (
        <>
          <h1 ref={heading} tabIndex={-1}>
            Page
          </h1>
          {parts.length === 0 ? null : (
            <div {...focus}>
              {parts.map((part) =>
                part === "field" ? (
                  <input key={part} aria-label={part} />
                ) : (
                  <button key={part} type="button">
                    {part}
                  </button>
                ),
              )}
            </div>
          )}
        </>
      );
    }
    const heading = (): HTMLElement => screen.getByRole("heading", { name: "Page" });

    it("goes there and not to the neighbour, also when the whole section leaves", () => {
      const { rerender } = render(<Panel parts={["one", "two"]} />);
      button("one").focus();
      rerender(<Panel parts={["two"]} />);
      expect(heading()).toHaveFocus();
      button("two").focus();
      rerender(<Panel parts={[]} />);
      expect(heading()).toHaveFocus();
    });

    it("covers a text field as well", () => {
      const { rerender } = render(<Panel parts={["field", "one"]} />);
      screen.getByRole("textbox").focus();
      rerender(<Panel parts={["field", "one", "two"]} />);
      expect(screen.getByRole("textbox")).toHaveFocus();
      rerender(<Panel parts={["one"]} />);
      expect(heading()).toHaveFocus();
    });
  });
});
