import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useProjectMemoryChoice } from "./useProjectMemoryChoice";

interface Props {
  readonly root: string | null;
}

function render(
  root: string | null,
): ReturnType<typeof renderHook<ReturnType<typeof useProjectMemoryChoice>, Props>> {
  return renderHook((props: Props) => useProjectMemoryChoice(props.root), {
    initialProps: { root },
  });
}

describe("the composer's Project Memory switch", () => {
  it("starts on", () => {
    expect(render("/repo").result.current[0]).toBe(true);
  });

  it("keeps a choice filled in before the root resolved after a reload (#4698)", () => {
    const { result, rerender } = render(null);
    act(() => {
      result.current[1](false);
    });
    rerender({ root: "/repo" });
    expect(result.current[0]).toBe(false);
  });

  it("returns to on when the Workbench moves to another repository", () => {
    const { result, rerender } = render("/repo-a");
    act(() => {
      result.current[1](false);
    });
    rerender({ root: "/repo-a" });
    expect(result.current[0]).toBe(false);
    rerender({ root: "/repo-b" });
    expect(result.current[0]).toBe(true);
  });

  it("returns to on when a shown repository is closed", () => {
    const { result, rerender } = render("/repo-a");
    act(() => {
      result.current[1](false);
    });
    rerender({ root: null });
    expect(result.current[0]).toBe(true);
  });
});
