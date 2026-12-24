import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useTypedInComposer } from "./useTypedInComposer";

describe("useTypedInComposer", () => {
  it("does not take a restored draft for typing, and reports it once the person types", () => {
    const onChange = vi.fn();
    const { result, rerender } = renderHook(({ text }) => useTypedInComposer(text, onChange), {
      initialProps: { text: "restored follow-up" },
    });
    expect(result.current.typed).toBe("");
    act(() => result.current.change("restored follow-up, extended"));
    expect(onChange).toHaveBeenCalledWith("restored follow-up, extended");
    rerender({ text: "restored follow-up, extended" });
    expect(result.current.typed).toBe("restored follow-up, extended");
  });
});
