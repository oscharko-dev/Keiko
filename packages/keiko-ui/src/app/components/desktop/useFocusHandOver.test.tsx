import { useRef, type ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useFocusHandOver } from "./useFocusHandOver";

function Leaving({ onLeave }: { readonly onLeave: () => void }): ReactNode {
  const button = useFocusHandOver(onLeave);
  return (
    <button ref={button} type="button">
      Leaving
    </button>
  );
}

function Card({
  shown,
  onLeave,
}: {
  readonly shown: boolean;
  readonly onLeave?: () => void;
}): ReactNode {
  const card = useRef<HTMLDivElement>(null);
  return (
    <div ref={card} role="group" aria-label="Card" tabIndex={-1}>
      <button type="button">Other</button>
      {shown ? <Leaving onLeave={onLeave ?? ((): void => card.current?.focus())} /> : null}
    </div>
  );
}

describe("useFocusHandOver", () => {
  it("hands the focus on when the button leaves with it", () => {
    const { rerender } = render(<Card shown />);
    screen.getByRole("button", { name: "Leaving" }).focus();
    rerender(<Card shown={false} />);
    expect(screen.getByRole("group", { name: "Card" })).toHaveFocus();
  });

  it("leaves a focus alone that the person moved elsewhere", () => {
    const onLeave = vi.fn();
    const { rerender } = render(<Card shown onLeave={onLeave} />);
    screen.getByRole("button", { name: "Leaving" }).focus();
    screen.getByRole("button", { name: "Other" }).focus();
    rerender(<Card shown={false} onLeave={onLeave} />);
    expect(onLeave).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Other" })).toHaveFocus();
  });
});
