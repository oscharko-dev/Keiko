import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { CodingWorkbenchMutationState } from "@/lib/coding-workbench-live-state";
import { useClearTaskIntentOnMutationSuccess } from "./CodingWorkbenchWindow";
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

const IDLE: CodingWorkbenchMutationState = {
  status: "idle",
  kind: null,
  requestId: null,
  error: null,
};
const STARTING: CodingWorkbenchMutationState = { ...IDLE, status: "pending", kind: "start" };

describe("a sent summary request", () => {
  interface SendProps extends Props {
    readonly mutation: CodingWorkbenchMutationState;
  }
  function renderSend(): {
    readonly result: { readonly current: SummaryDraft };
    readonly show: (props: SendProps) => void;
  } {
    const { result, rerender } = renderHook(
      ({ target, mutation }: SendProps) => {
        const draft = useBoundSummaryDraft(target, "saved draft", vi.fn(), vi.fn());
        useClearTaskIntentOnMutationSuccess(mutation, draft);
        return draft;
      },
      { initialProps: { target: "task-1/main", mutation: IDLE } as SendProps },
    );
    return { result, show: rerender };
  }

  // Review of #4923: the accepted run is newer than the task's history for a moment, so no checkout
  // was bound when the answer arrived. The request stayed and came back, ready to be sent again.
  it("does not come back when its checkout is unbound while the run is accepted", () => {
    const { result, show } = renderSend();
    act(() => result.current.insert("Prepare a commit"));
    show({ target: "task-1/main", mutation: STARTING });
    show({ target: undefined, mutation: STARTING });
    show({ target: undefined, mutation: IDLE });
    show({ target: "task-1/main", mutation: IDLE });
    expect(result.current).toMatchObject({ active: false, text: "saved draft" });
  });

  it("stays when the start is refused", () => {
    const { result, show } = renderSend();
    act(() => result.current.insert("Prepare a commit"));
    show({ target: "task-1/main", mutation: STARTING });
    show({ target: "task-1/main", mutation: { ...STARTING, status: "error" } });
    expect(result.current).toMatchObject({ active: true, text: "Prepare a commit" });
  });

  it("keeps words added while the start was in flight", () => {
    const { result, show } = renderSend();
    act(() => result.current.insert("Prepare a commit"));
    show({ target: "task-1/main", mutation: STARTING });
    act(() => result.current.change("Prepare a commit and push"));
    show({ target: "task-1/main", mutation: IDLE });
    expect(result.current).toMatchObject({ active: true, text: "Prepare a commit and push" });
  });
});
