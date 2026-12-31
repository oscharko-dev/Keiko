import { describe, expect, it } from "vitest";
import { LAUNCH_FAILURE_REASONS } from "./launch-failure-note.js";
import {
  UI_START_REFUSAL_MARKS,
  uiStartRefusalMark,
  uiStartRefusalOf,
  uiStartRefusalOfMark,
  uiStartRefusalSentence,
  type UiStartRefusal,
} from "./ui-start-refusal.js";

const REASONS: readonly UiStartRefusal[] = [
  "data-folder-in-use",
  "data-from-newer-version",
  "update-record-damaged",
];

function coded(code: unknown): Error {
  return Object.assign(new Error("a private path"), { code });
}

describe("the reasons a UI process refuses to start for", () => {
  it.each(REASONS)("%s has one mark of its own and a sentence with the next step", (reason) => {
    expect(LAUNCH_FAILURE_REASONS).toContain(reason);
    expect(uiStartRefusalOfMark(uiStartRefusalMark(reason))).toBe(reason);
    expect(uiStartRefusalSentence(reason)).toMatch(/nothing was changed|are still there/iu);
  });

  it("never takes a mark of a plain or an upgrade record", () => {
    expect(new Set(UI_START_REFUSAL_MARKS).size).toBe(REASONS.length);
    expect(UI_START_REFUSAL_MARKS).toMatch(/^[a-rtv-z]+$/u);
    expect(uiStartRefusalOfMark("s")).toBeUndefined();
    expect(uiStartRefusalOfMark("u")).toBeUndefined();
    expect(uiStartRefusalOfMark(undefined)).toBeUndefined();
  });

  it("is read from closed codes only", () => {
    expect(uiStartRefusalOf(coded("DATA_FOLDER_IN_USE"))).toBe("data-folder-in-use");
    expect(uiStartRefusalOf(coded("UI_STORE_SCHEMA_NEWER"))).toBe("data-from-newer-version");
    expect(uiStartRefusalOf(coded("PORTABLE_UPDATE_RECOVERY_CORRUPT"))).toBe(
      "update-record-damaged",
    );
    // Also a record that does not match the update it belongs to; no newer version is meant.
    expect(uiStartRefusalOf(coded("PORTABLE_UPDATE_RECOVERY_INCOMPATIBLE"))).toBe(
      "update-record-damaged",
    );
    expect(uiStartRefusalOf(coded("PORTABLE_UPDATE_RECOVERY_INTERRUPTED"))).toBeUndefined();
    expect(uiStartRefusalOf(coded(11))).toBeUndefined();
    expect(uiStartRefusalOf(new Error("DATA_FOLDER_IN_USE"))).toBeUndefined();
    expect(uiStartRefusalOf({ code: "DATA_FOLDER_IN_USE" })).toBeUndefined();
  });
});
