import { vi } from "vitest";
import { WindowsSystemBinaryMissingError, nullSecurityLogSink } from "@oscharko-dev/keiko-security";
import { inspectWindowsOwnerPrivateFiles } from "@oscharko-dev/keiko-security/windows-owner-private";
import {
  assertWindowsLocalVolume,
  type WindowsLocalVolumeRunner,
} from "@oscharko-dev/keiko-security/windows-local-volume";
import * as custody from "../coding-runtime/windowsHelperCopyCustody.js";

export const preparationResults = [
  ["unverifiable", true],
  ["missing-host", true],
  ["inspection-not-started", true],
  ["launch-refused", true],
  ["launch-resources", false],
  ["volume-resources", false],
  ["inspection-resources", false],
  ["inspection-spawn-resources", false],
  ["not-local", false],
  ["unclassified", false],
] as const;
type Failure = (typeof preparationResults)[number][0];

function simulateInspection(verdict: Failure): void {
  if (verdict === "missing-host") throw new WindowsSystemBinaryMissingError();
  if (verdict === "unclassified") throw new Error("private-custody-details");
  const path = "C:\\workbench";
  const common = {
    resolvePowerShell: (): string =>
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    securityLogSink: nullSecurityLogSink(),
  };
  const runner = (): ReturnType<WindowsLocalVolumeRunner> => {
    const failure = (code: string): Error =>
      Object.assign(new Error("private-custody-details"), {
        code,
        errno: -4094,
        syscall: "spawn powershell.exe",
      });
    if (verdict === "launch-refused") throw failure("UNKNOWN");
    if (verdict === "launch-resources") throw failure("ENOMEM");
    if (verdict === "inspection-spawn-resources") throw failure("ENFILE");
    if (verdict === "volume-resources" || verdict === "inspection-resources")
      return {
        status: null,
        stdout: "",
        stderr: "",
        error: failure(verdict === "volume-resources" ? "EMFILE" : "EAGAIN"),
      };
    return { status: 1, stdout: "", stderr: "private-custody-details" };
  };
  if (verdict.startsWith("inspection-"))
    inspectWindowsOwnerPrivateFiles([path], { ...common, runner });
  else
    assertWindowsLocalVolume(verdict === "not-local" ? "" : path, {
      ...common,
      platform: "win32",
      runner,
    });
}

// Both the runtime and a project test read and verify the actual executable before this
// boundary. Only the private copy's Windows custody check is unavailable on other test hosts.
export async function withHelperPreparationFailure<T>(
  verdict: Failure,
  operation: () => Promise<T>,
): Promise<T> {
  const platform = process.platform;
  const [inspection] = await Promise.allSettled([
    Promise.resolve().then(() => {
      simulateInspection(verdict);
    }),
  ]);
  if (inspection.status !== "rejected") throw new Error("expected unavailable inspection");
  const prepare = vi
    .spyOn(custody, "prepareWindowsHelperCopyCustody")
    .mockRejectedValue(inspection.reason);
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    return await operation();
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    prepare.mockRestore();
  }
}
