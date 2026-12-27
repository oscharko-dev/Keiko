import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api";
import { formatError, isRunPausedByPerson } from "./format-error";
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

describe("isRunPausedByPerson", () => {
  it("reads only the server's paused-run code as the person's own pause", () => {
    expect(
      isRunPausedByPerson(new ApiError("indexing-cancelled", "Indexing job was cancelled.", 409)),
    ).toBe(true);
    expect(isRunPausedByPerson(new ApiError("indexing-already-running", "busy", 409))).toBe(false);
    expect(isRunPausedByPerson(new Error("indexing-cancelled"))).toBe(false);
    expect(isRunPausedByPerson(undefined)).toBe(false);
  });
});
