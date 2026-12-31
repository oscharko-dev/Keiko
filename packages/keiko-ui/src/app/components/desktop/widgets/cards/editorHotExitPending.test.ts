import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearEditorHotExitPending,
  editorHotExitLocatorHash,
  isEditorHotExitPending,
  markEditorHotExitPending,
} from "./editorHotExitPending";

const KEY = "keiko.editor.hotExitPending.v1";
const FIRST = editorHotExitLocatorHash("/repo", "a.ts");
const SECOND = editorHotExitLocatorHash("/repo", "b.ts");

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("the mark for unsaved text on its way to the recovery store", () => {
  it("names each file by a hash, without its path", () => {
    markEditorHotExitPending(FIRST);
    markEditorHotExitPending(FIRST);
    markEditorHotExitPending(SECOND);
    expect(JSON.parse(window.localStorage.getItem(KEY) ?? "")).toEqual([FIRST, SECOND]);
    clearEditorHotExitPending(FIRST);
    expect([isEditorHotExitPending(FIRST), isEditorHotExitPending(SECOND)]).toEqual([false, true]);
    clearEditorHotExitPending(SECOND);
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });

  it("keeps the newest files when there are very many", () => {
    const hashes = Array.from({ length: 257 }, (_, index) =>
      editorHotExitLocatorHash("/repo", String(index)),
    );
    hashes.forEach(markEditorHotExitPending);
    expect(isEditorHotExitPending(hashes[0] ?? "")).toBe(false);
    expect(isEditorHotExitPending(hashes[256] ?? "")).toBe(true);
  });

  it.each(["{", '{"a":1}', '["../x",7]'])("reads damaged storage as empty: %s", (stored) => {
    window.localStorage.setItem(KEY, stored);
    expect(isEditorHotExitPending("../x")).toBe(false);
    markEditorHotExitPending(FIRST);
    expect(isEditorHotExitPending(FIRST)).toBe(true);
  });

  it("does without the mark when the browser blocks its storage", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => markEditorHotExitPending(FIRST)).not.toThrow();
    expect(isEditorHotExitPending(FIRST)).toBe(false);
  });
});
