import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useBoundSummaryDraft, type SummaryDraft } from "./useBoundSummaryDraft";

interface Props {
  readonly target: string | undefined;
}

function renderDraft(): {
  readonly result: { readonly current: SummaryDraft };
  readonly show: (target: string | undefined) => void;
  readonly setText: ReturnType<typeof vi.fn<(text: string) => void>>;
  readonly focus: ReturnType<typeof vi.fn<() => void>>;
} {
  const setText = vi.fn<(text: string) => void>();
  const focus = vi.fn<() => void>();
  const { result, rerender } = renderHook(
    ({ target }: Props) => useBoundSummaryDraft(target, "saved draft", setText, focus),
    { initialProps: { target: "run-1/main" } as Props },
  );
  return { result, show: (target): void => rerender({ target }), setText, focus };
}

describe("useBoundSummaryDraft", () => {
  // Review of #4923: a branch switch or one failed workspace read deleted the edited request.
  it.each([["another checkout", "run-1/other"] as const, ["no readable checkout", undefined]])(
    "keeps an edited request while %s is shown",
    (_, elsewhere) => {
      const { result, show, setText } = renderDraft();
      act(() => result.current.insert("Prepare a commit"));
      act(() => result.current.change("Prepare a commit without the tests"));

      show(elsewhere);
      expect(result.current).toMatchObject({ active: false, text: "saved draft" });
      act(() => result.current.change("typed elsewhere"));
      expect(setText).toHaveBeenCalledExactlyOnceWith("typed elsewhere");

      show("run-1/main");
      expect(result.current).toMatchObject({
        active: true,
        text: "Prepare a commit without the tests",
      });
    },
  );

  it("keeps each checkout's own request", () => {
    const { result, show } = renderDraft();
    act(() => result.current.insert("first"));
    show("run-1/other");
    act(() => result.current.insert("second"));
    expect(result.current.text).toBe("second");
    show("run-1/main");
    expect(result.current.text).toBe("first");
  });

  it("returns to the saved draft once the request is sent or cleared", () => {
    const { result, show, setText } = renderDraft();
    act(() => result.current.insert("Prepare a commit"));
    act(() => result.current.change(""));
    expect(result.current).toMatchObject({ active: false, text: "saved draft" });
    show("run-1/other");
    show("run-1/main");
    expect(result.current.active).toBe(false);
    expect(setText).not.toHaveBeenCalled();
  });

  it("offers nothing without a checkout to bind the request to", () => {
    const { result, show, focus } = renderDraft();
    show(undefined);
    act(() => result.current.insert("Prepare a commit"));
    expect(result.current.active).toBe(false);
    expect(focus).not.toHaveBeenCalled();
  });
});
