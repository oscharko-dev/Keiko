import { describe, expect, it } from "vitest";
import {
  WindowsProgramHostStartError,
  WindowsProgramNotRunError,
  WindowsSystemBinaryMissingError,
} from "@oscharko-dev/keiko-security";
import { WindowsLocalVolumeError } from "@oscharko-dev/keiko-security/windows-local-volume";
import { unavailableHelperPreparation } from "./windowsHelperAvailability.js";

const coded = (code: string): Error => Object.assign(new Error("spawn"), { code });

describe("why a Windows helper could not be prepared", () => {
  it.each([
    ["PowerShell was silent at the limit", new WindowsProgramHostStartError()],
    ["an earlier PowerShell is still being waited for", notRun("not-answered-yet")],
  ])("reads %s as a check that still waits", (_case, cause) => {
    expect(unavailableHelperPreparation(volumeCheck(cause))).toBe("probe-waiting");
  });

  it.each([
    ["ended without an answer", notRun("host-ended")],
    ["was refused earlier", notRun("refused-earlier")],
    ["could not be created", notRun("host-ended", coded("EPERM"))],
  ])("reads a PowerShell that %s as refused", (_case, cause) => {
    expect(unavailableHelperPreparation(volumeCheck(cause))).toBe("policy-refused");
  });

  it("reads a missing Windows program as refused", () => {
    expect(unavailableHelperPreparation(new WindowsSystemBinaryMissingError())).toBe(
      "policy-refused",
    );
  });

  // Without this the run would start unprotected because the computer was busy for a moment.
  it.each(["EMFILE", "ENFILE", "ENOMEM", "EAGAIN"] as const)(
    "never reads a host without free resources (%s) as a refusal",
    (code) => {
      for (const error of [
        coded(code),
        new WindowsSystemBinaryMissingError(code),
        volumeCheck(notRun("host-ended", coded(code))),
      ])
        expect(unavailableHelperPreparation(error)).toBeUndefined();
    },
  );
});

function notRun(
  code: ConstructorParameters<typeof WindowsProgramNotRunError>[0],
  cause?: Error,
): Error {
  return new WindowsProgramNotRunError(code, cause);
}

function volumeCheck(cause: Error): Error {
  return new WindowsLocalVolumeError("not verified", "unverifiable", "host-start", cause);
}
