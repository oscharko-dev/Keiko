import type { EditorHotExitSnapshotV1 } from "@oscharko-dev/keiko-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeEditorHotExitContent } from "../../../../../lib/api";
import { sha256Hex } from "../../hooks/canonical-voice-hasher-runtime";
import { editorHotExitLocatorHash, isEditorHotExitPending } from "./editorHotExitPending";
import {
  discardEditorHotExitSnapshot,
  provideEditorHotExitDigest,
  recoverEditorHotExitSnapshot,
  scheduleEditorHotExitSnapshot,
  type EditorHotExitDraft,
} from "./editorHotExitSchedule";
import {
  deleteEditorHotExitSnapshot,
  readEditorHotExitSnapshot,
  writeEditorHotExitSnapshot,
} from "./editorHotExitStore";

vi.mock("../../../../../lib/api", () => ({
  writeEditorHotExitContent: vi.fn(() => Promise.resolve()),
}));
vi.mock("./editorHotExitStore", () => ({
  deleteEditorHotExitSnapshot: vi.fn(() => Promise.resolve()),
  readEditorHotExitSnapshot: vi.fn(() => Promise.resolve(null)),
  writeEditorHotExitSnapshot: vi.fn(() => Promise.resolve()),
}));

const ROOT = "/repo";
const PATH = "src/app.ts";

function draft(content: string, over: Partial<EditorHotExitDraft> = {}): EditorHotExitDraft {
  return {
    snapshot: {
      schemaVersion: 1,
      workspaceRoot: ROOT,
      relativePath: PATH,
      content,
      baseVersion: null,
      savedContentHash: null,
      paneId: "pane-1",
      windowId: "editor",
    },
    maxBytes: null,
    ...over,
  };
}

const written = (): readonly EditorHotExitSnapshotV1[] =>
  vi.mocked(writeEditorHotExitSnapshot).mock.calls.map(([snapshot]) => snapshot);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  await discardEditorHotExitSnapshot(ROOT, PATH);
  vi.useRealTimers();
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe("scheduling unsaved editor text for recovery", () => {
  it("stores the last text once after a pause in typing", () => {
    scheduleEditorHotExitSnapshot(draft("a"));
    vi.advanceTimersByTime(399);
    scheduleEditorHotExitSnapshot(draft("ab"));
    vi.advanceTimersByTime(399);
    expect(written()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(written()).toEqual([
      expect.objectContaining({ content: "ab", contentHash: sha256Hex("ab") }),
    ]);
    vi.advanceTimersByTime(5_000);
    expect(written()).toHaveLength(1);
  });

  it("lets news of the hash neither prolong the wait nor store the same text again", () => {
    const digest = { hash: "f".repeat(64), sizeBytes: 1 };
    scheduleEditorHotExitSnapshot(draft("a"));
    vi.advanceTimersByTime(399);
    provideEditorHotExitDigest(ROOT, PATH, "a", digest);
    vi.advanceTimersByTime(1);
    expect(written()).toHaveLength(1);
    provideEditorHotExitDigest(ROOT, PATH, "a", digest);
    vi.advanceTimersByTime(5_000);
    expect(written()).toHaveLength(1);
  });

  it("does not take the hash of an older text", () => {
    scheduleEditorHotExitSnapshot(draft("ab"));
    provideEditorHotExitDigest(ROOT, PATH, "a", { hash: "f".repeat(64), sizeBytes: 1 });
    vi.advanceTimersByTime(400);
    expect(written()).toEqual([expect.objectContaining({ contentHash: sha256Hex("ab") })]);
  });

  it("uses the digest the editor already has", () => {
    scheduleEditorHotExitSnapshot(draft("a"));
    provideEditorHotExitDigest(ROOT, PATH, "a", { hash: "f".repeat(64), sizeBytes: 1 });
    vi.advanceTimersByTime(400);
    expect(written()[0]?.contentHash).toBe("f".repeat(64));
  });

  it.each([
    ["exactly the limit", 3, 1],
    ["one byte over it", 2, 0],
  ])("measures the text in bytes: %s", (_case, maxBytes, writes) => {
    scheduleEditorHotExitSnapshot(draft("€", { maxBytes }));
    vi.advanceTimersByTime(400);
    expect(written()).toHaveLength(writes);
  });

  it.each(["beforeunload", "pagehide"])(
    "sends the text within %s and marks it for the next page",
    (type) => {
      scheduleEditorHotExitSnapshot(draft("typed just now"));
      window.dispatchEvent(new Event(type));
      expect(writeEditorHotExitContent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          content: "typed just now",
          contentHash: sha256Hex("typed just now"),
        }),
      );
      expect(written()).toHaveLength(1);
      expect(isEditorHotExitPending(editorHotExitLocatorHash(ROOT, PATH))).toBe(true);
      // Nothing waits any more: neither the timer nor the second of the two events sends it again.
      window.dispatchEvent(new Event("pagehide"));
      vi.advanceTimersByTime(5_000);
      expect(writeEditorHotExitContent).toHaveBeenCalledTimes(1);
      expect(written()).toHaveLength(1);
    },
  );

  it("sends no text that is too large for the store when the page ends", () => {
    scheduleEditorHotExitSnapshot(draft("abc", { maxBytes: 2 }));
    window.dispatchEvent(new Event("pagehide"));
    expect(writeEditorHotExitContent).not.toHaveBeenCalled();
  });

  it("stores waiting text before the file is read again", async () => {
    scheduleEditorHotExitSnapshot(draft("closed at once"));
    await recoverEditorHotExitSnapshot(ROOT, PATH);
    expect(written()[0]?.content).toBe("closed at once");
    expect(vi.mocked(readEditorHotExitSnapshot).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(writeEditorHotExitSnapshot).mock.invocationCallOrder[0] ?? Infinity,
    );
  });

  it("stores nothing of a text that was given up", async () => {
    scheduleEditorHotExitSnapshot(draft("discarded"));
    await discardEditorHotExitSnapshot(ROOT, PATH);
    window.dispatchEvent(new Event("pagehide"));
    vi.advanceTimersByTime(5_000);
    expect(written()).toEqual([]);
    expect(writeEditorHotExitContent).not.toHaveBeenCalled();
    expect(deleteEditorHotExitSnapshot).toHaveBeenCalledWith(ROOT, PATH);
  });

  it("does not disturb the editor when the store is out of order", async () => {
    vi.mocked(writeEditorHotExitSnapshot).mockRejectedValueOnce(new Error("vault"));
    vi.mocked(deleteEditorHotExitSnapshot).mockRejectedValueOnce(new Error("vault"));
    scheduleEditorHotExitSnapshot(draft("a"));
    await expect(recoverEditorHotExitSnapshot(ROOT, PATH)).resolves.toBeNull();
    await expect(discardEditorHotExitSnapshot(ROOT, PATH)).resolves.toBeUndefined();
  });
});
