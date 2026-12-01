import { describe, expect, it } from "vitest";

import {
  cloneRetainedToolDetails,
  createRetainedToolDetails,
  heldToolDetail,
  holdToolDetail,
  releaseToolDetail,
  restoreRetainedToolDetails,
  toolDetailTexts,
} from "./codingSafeActivityToolDetails.js";

const command = (chars: number): { readonly text: string; readonly truncated: boolean } => ({
  text: "c".repeat(chars),
  truncated: false,
});

describe("retained tool details (#4586)", () => {
  it("picks only the texts a row sheds and nothing from a row without them", () => {
    expect(toolDetailTexts(undefined)).toBeUndefined();
    expect(toolDetailTexts({ exitCode: 0, durationMs: 12 })).toBeUndefined();
    expect(
      toolDetailTexts({
        exitCode: 1,
        command: command(3),
        errorText: { text: "boom", truncated: false },
        agentName: { text: "explore", truncated: false },
      }),
    ).toEqual({ command: command(3), errorText: { text: "boom", truncated: false } });
  });

  it("drops the oldest held detail first once the bound is reached", () => {
    const store = createRetainedToolDetails(10);
    holdToolDetail(store, "a", { command: command(4) });
    holdToolDetail(store, "b", { command: command(4) });
    expect(store.chars).toBe(8);
    holdToolDetail(store, "c", { command: command(4) });
    expect(heldToolDetail(store, "a")).toBeUndefined();
    expect(heldToolDetail(store, "b")).toEqual({ command: command(4) });
    expect(heldToolDetail(store, "c")).toEqual({ command: command(4) });
    expect(store.chars).toBe(8);
  });

  it("replaces a call's earlier hold, refuses one larger than the bound and releases", () => {
    const store = createRetainedToolDetails(10);
    holdToolDetail(store, "a", { command: command(4) });
    holdToolDetail(store, "a", {
      output: {
        head: "o".repeat(2),
        tail: "t",
        lineCount: 30,
        hiddenLineCount: 1,
        truncated: false,
      },
    });
    expect(store.chars).toBe(3);
    holdToolDetail(store, "huge", { command: command(11) });
    expect(heldToolDetail(store, "huge")).toBeUndefined();
    expect(store.chars).toBe(3);
    releaseToolDetail(store, "a");
    releaseToolDetail(store, "missing");
    expect(store.chars).toBe(0);
    expect(store.byCall.size).toBe(0);
  });

  it("rolls back to a snapshot without sharing the live map", () => {
    const store = createRetainedToolDetails(100);
    holdToolDetail(store, "a", { command: command(4) });
    const prior = cloneRetainedToolDetails(store);
    holdToolDetail(store, "b", { command: command(5) });
    releaseToolDetail(store, "a");
    expect(prior.byCall.has("b")).toBe(false);
    restoreRetainedToolDetails(store, prior);
    expect(heldToolDetail(store, "a")).toEqual({ command: command(4) });
    expect(heldToolDetail(store, "b")).toBeUndefined();
    expect(store.chars).toBe(4);
  });
});
