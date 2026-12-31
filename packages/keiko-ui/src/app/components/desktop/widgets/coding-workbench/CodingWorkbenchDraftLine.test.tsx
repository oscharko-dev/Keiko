import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useClearedDraft } from "./CodingWorkbenchDraftLine";

// The offer to undo "Clear" may never overwrite newer text or carry one task's text into another.
describe("useClearedDraft", () => {
  function cleared(): ReturnType<
    typeof renderHook<
      ReturnType<typeof useClearedDraft>,
      { readonly savedText: string; readonly scope: string }
    >
  > {
    const view = renderHook(({ savedText, scope }) => useClearedDraft(savedText, scope), {
      initialProps: { savedText: "", scope: "task-a" },
    });
    act(() => view.result.current.setCleared("Fix the login test"));
    expect(view.result.current.cleared).toBe("Fix the login test");
    return view;
  }

  it("ends the offer when the person leaves the task, also after coming back", () => {
    const view = cleared();
    view.rerender({ savedText: "", scope: "task-b" });
    expect(view.result.current.cleared).toBeUndefined();
    view.rerender({ savedText: "", scope: "task-a" });
    expect(view.result.current.cleared).toBeUndefined();
  });

  it("ends the offer when the saved draft holds something again", () => {
    const view = cleared();
    view.rerender({ savedText: "dictated text", scope: "task-a" });
    view.rerender({ savedText: "", scope: "task-a" });
    expect(view.result.current.cleared).toBeUndefined();
  });
});
