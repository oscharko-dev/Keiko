import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { ChatDraftPersistence } from "../../hooks/useChatDraft";
import { draftClearable, useClearedDraft } from "./CodingWorkbenchDraftLine";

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

describe("draftClearable", () => {
  const saved = {
    phase: "saved",
    pending: false,
    hasUnsavedChanges: false,
  } as ChatDraftPersistence;
  const plain = { saved, requestShown: false, historyPending: false, heldTask: false };

  it("offers Clear for the window's own saved draft", () => {
    expect(draftClearable(plain)).toBe(true);
  });

  it.each([
    ["nothing is kept or the draft is not read", { saved: undefined }],
    ["the draft needs attention", { saved: { ...saved, phase: "conflict" as const } }],
    ["a request from the result card is shown", { requestShown: true }],
    ["a history is loading", { historyPending: true }],
    ["a refused task is held in the field", { heldTask: true }],
  ])("offers none where %s", (_case, change) => {
    expect(draftClearable({ ...plain, ...change })).toBe(false);
  });
});
