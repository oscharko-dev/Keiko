import { describe, expect, it } from "vitest";
import { INDEXING_SEARCH_MODEL_CHANGED_ERROR_CODES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";
import { ApiError } from "@/lib/api";
import { actionFailure, formatError, runEndedWithoutFailure } from "./format-error";
import { translateLocalKnowledge } from "./local-knowledge-i18n";

describe("local-knowledge formatError", () => {
  it("adds no code to the wait for a connected browser", () => {
    expect(formatError(new ApiError("BROWSER_SESSION_REQUIRED", "Connect a browser.", 401))).toBe(
      "The browser is not connected. Connect it at the top, then try again.",
    );
  });

  it("renders API messages before their diagnostic code", () => {
    expect(formatError(new ApiError("LK_VALIDATION", "Capsule title is required", 400))).toBe(
      "Capsule title is required (LK_VALIDATION)",
    );
  });

  it("falls back to a recovery-oriented message for empty API messages", () => {
    expect(formatError(new ApiError("INTERNAL", "", 500))).toBe(
      "Something went wrong. Try again. (INTERNAL)",
    );
  });

  it("keeps generic errors human-readable and masks unknown thrown values", () => {
    expect(formatError(new Error("Index is rebuilding"))).toBe("Index is rebuilding");
    expect(formatError(500)).toBe("An unexpected error occurred.");
  });

  it.each([
    "Failed to fetch",
    "Load failed",
    "NetworkError when attempting to fetch resource.",
    "NetworkError when attempting to fetch a resource.",
  ])("says that Keiko was not reachable for the browser's %j", (message) => {
    const text = formatError(new TypeError(message));
    expect(text).toBe(translateLocalKnowledge("en", "localKnowledge.error.unreachable"));
    expect(text).not.toContain(message);
  });
});

describe("runEndedWithoutFailure", () => {
  it("reads the person's own pause and a changed search model as no failure", () => {
    for (const code of ["indexing-cancelled", ...INDEXING_SEARCH_MODEL_CHANGED_ERROR_CODES]) {
      expect(runEndedWithoutFailure(new ApiError(code, "ended", 409))).toBe(true);
    }
    // Nothing ran: the refused start still has to answer the click.
    for (const code of ["indexing-already-running", "search-model-change-open", "INTERNAL"]) {
      expect(runEndedWithoutFailure(new ApiError(code, "refused", 409))).toBe(false);
    }
    expect(runEndedWithoutFailure(new Error("indexing-cancelled"))).toBe(false);
    expect(runEndedWithoutFailure(undefined)).toBe(false);
  });
});

describe("actionFailure", () => {
  it("names an open search model change as a wait, in the interface language", () => {
    const refused = new ApiError("search-model-change-open", "Being changed.", 409);
    expect(actionFailure(refused, (key) => translateLocalKnowledge("de", key))).toEqual({
      waits: true,
      message: translateLocalKnowledge("de", "localKnowledge.error.searchModelChangeOpen"),
    });
  });

  // A change that stopped or failed stays open until the person acts: waiting alone never ends it.
  it.each([
    [
      "en",
      "Finish or repeat it in the Knowledge Pods hub, or discard it there.",
      "once the change has ended.",
    ],
    [
      "de",
      "Schließe ihn unter Knowledge Pods ab, wiederhole ihn oder verwirf ihn dort.",
      "sobald der Wechsel beendet ist.",
    ],
  ] as const)("says in %s how an open search model change ends", (locale, step, then) => {
    const refused = new ApiError("search-model-change-open", "Being changed.", 409);
    const { message } = actionFailure(refused, (key) => translateLocalKnowledge(locale, key));
    expect(message).toContain(step);
    expect(message.endsWith(then)).toBe(true);
  });

  it("keeps every other refusal a failure with its own message", () => {
    const failure = new ApiError("LOCAL_KNOWLEDGE_CONFLICT", "Attach a source.", 409);
    expect(actionFailure(failure)).toEqual({ waits: false, message: formatError(failure) });
  });
});
