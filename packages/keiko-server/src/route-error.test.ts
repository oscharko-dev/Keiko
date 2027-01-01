import { describe, expect, it } from "vitest";
import { errorBody, unhandledFailure } from "./route-error.js";

describe("the error body's closed refusal reason (F31)", () => {
  it("carries a reason from the closed vocabulary with its line", () => {
    expect(
      errorBody("INVALID_REQUEST", "x", "c-1", { reason: "template-unknown-key", line: 7 }),
    ).toEqual({
      error: {
        code: "INVALID_REQUEST",
        message: "x",
        correlationId: "c-1",
        reason: "template-unknown-key",
        line: 7,
      },
    });
  });

  it.each(["INVALID_REQUEST", "", "template-", "some free text with a path /tmp/x"])(
    "drops a reason that is not in the vocabulary: %j",
    (reason) => {
      const body = errorBody("INVALID_REQUEST", "x", undefined, { reason, line: 3 });
      expect(body).toEqual({ error: { code: "INVALID_REQUEST", message: "x" } });
    },
  );

  it("adds nothing without a refusal", () => {
    expect(errorBody("NOT_FOUND", "x", "c-2")).toEqual({
      error: { code: "NOT_FOUND", message: "x", correlationId: "c-2" },
    });
  });
});

it.each([8, 264, 520, 1032, 1544])(
  "names SQLite read-only code %i without exposing paths",
  (errcode) => {
    const cause = Object.assign(new Error("private-path"), { code: "ERR_SQLITE_ERROR", errcode });
    const result = unhandledFailure(new Error("store", { cause }));
    expect(result).toMatchObject({ status: 507, code: "STORAGE_READ_ONLY" });
    expect(result.message).toMatch(/write.*data folder.*allow/iu);
    expect(result.message).not.toContain("private-path");
  },
);

it("keeps unrelated permission failures opaque", () => {
  expect(unhandledFailure(Object.assign(new Error("denied"), { code: "EACCES" })).status).toBe(500);
});
