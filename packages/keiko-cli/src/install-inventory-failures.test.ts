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
  it("reads the system code of a wrapped error", () => {
    const cause = Object.assign(new Error("denied"), { code: "EACCES" });

    expect(installReadFailureKindOf(new Error("unsafe", { cause }))).toBe("permission-denied");
  });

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
    log.record("folder-stat", withCode("EACCES"), "C:\\Users\\dev\\a");
    log.record("real-path", new Error("C:\\Users\\dev"), "C:\\Users\\dev\\a");
    expect(log.failures()).toEqual([
      { step: "folder-stat", errorKind: "permission-denied" },
      { step: "real-path", errorKind: "read-failed" },
    ]);
    expect(JSON.stringify(log.failures())).not.toContain("Users");
  });

  it("counts a place read twice in the same step once, and the place itself nowhere", () => {
    const log = createInstallReadFailureLog();
    log.record("real-path", withCode("EACCES"), "/home/dev/keiko");
    log.record("real-path", withCode("EACCES"), "/home/dev/keiko");
    log.record("real-path", withCode("EACCES"), "/home/dev/other");
    expect(log.failures()).toEqual([
      { step: "real-path", errorKind: "permission-denied" },
      { step: "real-path", errorKind: "permission-denied" },
    ]);
    expect(JSON.stringify(log.failures())).not.toContain("home");
  });

  it("hands out a copy, so a reader cannot change what was recorded", () => {
    const log = createInstallReadFailureLog();
    log.record("launcher-state", new Error("x"), "/state");
    const first = log.failures();
    Reflect.set(first, "length", 0);
    expect(first).toHaveLength(0);
    expect(log.failures()).toHaveLength(1);
  });
});
