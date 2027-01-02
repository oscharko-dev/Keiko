import { describe, expect, it } from "vitest";

import {
  packageSourceCauseForError,
  packageSourceCauseForStatus,
} from "./package-source-failure.js";

describe("the cause of a failed package source request", () => {
  it("keeps a local egress refusal distinct from a proxy response", () => {
    const error = Object.assign(new Error("private"), { code: "PROXY_BLOCKED_BY_POLICY" });
    expect(packageSourceCauseForError(error)).toBeUndefined();
  });

  it.each([
    [401, true, "login-rejected"],
    [401, false, "login-missing"],
    [403, true, "access-denied"],
    [500, true, "unreachable"],
    [503, true, "unreachable"],
    [404, true, undefined],
  ] as const)("reads status %i (signed in: %s)", (status, signedIn, cause) => {
    expect(packageSourceCauseForStatus(status, signedIn)).toBe(cause);
  });

  it("reads the code Keiko's egress puts on the error itself", () => {
    expect(
      packageSourceCauseForError(Object.assign(new Error("x"), { code: "TLS_CA_FAILURE" })),
    ).toBe("certificate-unknown");
  });

  it.each([
    ["SELF_SIGNED_CERT_IN_CHAIN", "certificate-unknown"],
    ["CERT_HAS_EXPIRED", "certificate-invalid"],
    ["ECONNREFUSED", "unreachable"],
    ["TLS_CA_FAILURE", "certificate-unknown"],
    ["PROXY_UNREACHABLE", "unreachable"],
    ["PROXY_AUTH_REQUIRED", undefined],
    ["PROXY_BLOCKED_BY_POLICY", undefined],
  ])("reads %s from the error's cause", (code, cause) => {
    const error = new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code }) });
    expect(packageSourceCauseForError(error)).toBe(cause);
  });
});
