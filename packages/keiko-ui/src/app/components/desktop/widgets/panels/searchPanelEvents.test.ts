import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  onWorkspaceSearchFocusRequest,
  requestWorkspaceSearchFocus,
  takeWorkspaceSearchFocus,
} from "./searchPanelEvents";

let editor: HTMLTextAreaElement;
let search: HTMLInputElement;
let frame: (() => void) | undefined;

beforeEach(() => {
  editor = document.body.appendChild(document.createElement("textarea"));
  search = document.createElement("input");
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frame = (): void => callback(0);
    return 1;
  });
  editor.focus();
});

afterEach(() => {
  window.dispatchEvent(new Event("pointerdown"));
  vi.restoreAllMocks();
  document.body.replaceChildren();
  frame = undefined;
});

describe("asking for the workspace search field", () => {
  it("moves the keyboard at once when the panel is there", () => {
    document.body.append(search);
    const stop = onWorkspaceSearchFocusRequest(() => takeWorkspaceSearchFocus(search));
    requestWorkspaceSearchFocus();
    expect(document.activeElement).toBe(search);
    expect(frame).toBeUndefined();
    stop();
  });

  it("takes the keyboard from the document until the panel has loaded", () => {
    requestWorkspaceSearchFocus();
    expect(document.activeElement).toBe(document.body);
    document.body.append(search);
    takeWorkspaceSearchFocus(null);
    takeWorkspaceSearchFocus(search);
    expect(document.activeElement).toBe(search);
    editor.focus();
    takeWorkspaceSearchFocus(search);
    expect(document.activeElement).toBe(editor);
  });

  it("waits for a field that cannot be used yet", () => {
    document.body.append(search);
    search.disabled = true;
    requestWorkspaceSearchFocus();
    takeWorkspaceSearchFocus(search);
    expect(document.activeElement).toBe(document.body);
    search.disabled = false;
    takeWorkspaceSearchFocus(search);
    expect(document.activeElement).toBe(search);
  });

  it("asks again once a minimized panel is drawn", () => {
    const stop = onWorkspaceSearchFocusRequest(() => takeWorkspaceSearchFocus(search));
    requestWorkspaceSearchFocus();
    document.body.append(search);
    frame?.();
    expect(document.activeElement).toBe(search);
    stop();
  });

  it("forgets the request when the person clicks somewhere else", () => {
    requestWorkspaceSearchFocus();
    document.body.append(search);
    window.dispatchEvent(new Event("pointerdown"));
    editor.focus();
    takeWorkspaceSearchFocus(search);
    expect(document.activeElement).toBe(editor);
  });

  it("forgets the request when the keyboard goes somewhere else", () => {
    requestWorkspaceSearchFocus();
    editor.focus();
    document.body.append(search);
    takeWorkspaceSearchFocus(search);
    expect(document.activeElement).toBe(editor);
  });
});
