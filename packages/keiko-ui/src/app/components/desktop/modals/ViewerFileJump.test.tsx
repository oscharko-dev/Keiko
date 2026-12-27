import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

import { ViewerFileJump } from "./ViewerFileJump";

const onJump = vi.fn();

function Jump({
  paths,
  active,
}: {
  readonly paths: readonly string[];
  readonly active?: number;
}): ReactNode {
  return (
    <ViewerFileJump
      files={paths.map((path) => ({ path }))}
      {...(active === undefined ? {} : { activeIndex: active })}
      className={undefined}
      label="Files"
      submitLabel="Go"
      onJump={onJump}
    />
  );
}

const picker = (): HTMLSelectElement => screen.getByRole("combobox", { name: "Files" });
const shownPath = (): string | undefined => picker().selectedOptions[0]?.textContent ?? undefined;
const choose = (index: number): void => {
  fireEvent.change(picker(), { target: { value: picker().options[index]?.value } });
};
const go = (): void => void fireEvent.click(screen.getByRole("button", { name: "Go" }));

describe("ViewerFileJump", () => {
  // Review of #4923: options were named by position, so a new file in front of the chosen one put
  // the select back on another file and "Go to file" opened the wrong one.
  it("keeps the chosen file when the list is read again", () => {
    const { rerender } = render(<Jump paths={["a", "b", "c", "d"]} active={0} />);
    const select = picker();
    select.focus();
    choose(2);
    rerender(<Jump paths={["0", "a", "new", "b", "c", "d"]} active={1} />);
    expect(picker()).toBe(select);
    expect(select).toHaveFocus();
    expect(shownPath()).toBe("c");
    go();
    expect(onJump).toHaveBeenLastCalledWith(4);
  });

  it("follows the shown file when it moves, changes, or the chosen one is gone", () => {
    const { rerender } = render(<Jump paths={["a", "b", "c"]} active={0} />);
    rerender(<Jump paths={["new", "a", "b", "c"]} active={1} />);
    expect(shownPath()).toBe("a");
    choose(3);
    rerender(<Jump paths={["new", "a", "b"]} active={1} />);
    expect(shownPath()).toBe("a");
    choose(0);
    rerender(<Jump paths={["new", "a", "b"]} active={2} />);
    expect(shownPath()).toBe("b");
  });

  it("jumps to either of two entries with one path, and nowhere without files", () => {
    onJump.mockClear();
    const { rerender } = render(<Jump paths={["a", "a"]} />);
    choose(1);
    go();
    expect(onJump).toHaveBeenLastCalledWith(1);
    rerender(<Jump paths={[]} />);
    go();
    expect(onJump).toHaveBeenCalledOnce();
  });
});
