import { describe, expect, it } from "vitest";
import {
  INSTALL_READ_FAILURE_KINDS,
  createInstallReadFailureLog,
  installReadFailureKindOf,
} from "./install-inventory-failures.js";

function withCode(code: unknown): Error {
  return Object.assign(new Error("C:\\Users\\dev\\secret.txt"), { code });
}

describe("installReadFailureKindOf", () => {
  it.each([
    ["a JSON syntax error", new SyntaxError("Unexpected token"), "validation-failed"],
    ["EACCES", withCode("EACCES"), "permission-denied"],
    ["EPERM", withCode("EPERM"), "permission-denied"],
    ["ENOENT", withCode("ENOENT"), "unavailable"],
    ["ENOTDIR", withCode("ENOTDIR"), "unavailable"],
    ["ELOOP", withCode("ELOOP"), "unavailable"],
    ["EBUSY", withCode("EBUSY"), "unavailable"],
    ["ETIMEDOUT", withCode("ETIMEDOUT"), "timeout"],
    ["another code", withCode("EIO"), "read-failed"],
    ["a code that is not a string", withCode(13), "read-failed"],
    ["an error without a code", new Error("boom"), "read-failed"],
    ["a thrown string", "boom", "read-failed"],
    ["null", null, "read-failed"],
  ] as const)("maps %s to a closed kind", (_label, error, kind) => {
    expect(installReadFailureKindOf(error)).toBe(kind);
    expect(INSTALL_READ_FAILURE_KINDS).toContain(installReadFailureKindOf(error));
  });
});

describe("createInstallReadFailureLog", () => {
  it("keeps the step and closed kind of each failure in order, never the message", () => {
    const log = createInstallReadFailureLog();
    expect(log.failures()).toEqual([]);
    log.record("folder-stat", withCode("EACCES"));
    log.record("real-path", new Error("C:\\Users\\dev"));
    expect(log.failures()).toEqual([
      { step: "folder-stat", errorKind: "permission-denied" },
      { step: "real-path", errorKind: "read-failed" },
    ]);
    expect(JSON.stringify(log.failures())).not.toContain("Users");
  });

  it("hands out a copy, so a reader cannot change what was recorded", () => {
    const log = createInstallReadFailureLog();
    log.record("launcher-state", new Error("x"));
    const first = log.failures() as { step: string }[];
    first.length = 0;
    expect(log.failures()).toHaveLength(1);
  });
});
