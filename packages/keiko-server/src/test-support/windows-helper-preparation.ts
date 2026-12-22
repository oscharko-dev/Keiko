import { vi } from "vitest";
import {
  nullSecurityLogSink,
  resolveWindowsPowerShellExecutable,
  WindowsSystemBinaryMissingError,
} from "@oscharko-dev/keiko-security";
import { inspectWindowsOwnerPrivateFiles } from "@oscharko-dev/keiko-security/windows-owner-private";
import {
  assertWindowsLocalVolume,
  type WindowsLocalVolumeRunner,
} from "@oscharko-dev/keiko-security/windows-local-volume";
import * as custody from "../coding-runtime/windowsHelperCopyCustody.js";

// Only a host that never identified itself with our marker lets a caller go on without the helper.
export const preparationResults = [
  ["missing-host", true],
  ["launch-refused", true],
  ["inspection-launch-refused", true],
  ["unverifiable", true],
  ["inspection-host-ended", true],
  ["inspection-second-host-refused", false],
  ["missing-host-resources", false],
  ["launch-resources", false],
  ["volume-resources", false],
  ["inspection-resources", false],
  ["inspection-spawn-resources", false],
  ["not-local", false],
  ["unclassified", false],
] as const;
type Failure = (typeof preparationResults)[number][0];

const spawnFailure = (code: string): Error =>
  Object.assign(new Error("private-custody-details"), {
    code,
    errno: -4094,
    syscall: "spawn powershell.exe",
  });

const THROWN_CODES: Partial<Record<Failure, string>> = {
  "launch-refused": "UNKNOWN",
  "inspection-launch-refused": "UNKNOWN",
  "launch-resources": "ENOMEM",
  "inspection-spawn-resources": "ENFILE",
};

const failed = { status: null, stdout: "", stderr: "" } as const;
// The first host answers and only the second one is refused: its code must not read as a refused helper.
const RETURNED_RESULTS: Partial<Record<Failure, ReturnType<WindowsLocalVolumeRunner>>> = {
  "volume-resources": { ...failed, error: spawnFailure("EMFILE") },
  "inspection-resources": { ...failed, error: spawnFailure("EAGAIN") },

  "inspection-second-host-refused": {
    status: 0,
    stdout: "KEIKO_CONSTRAINED_LANGUAGE",
    stderr: "",
  },
};

function inspectSystemBinaryWithoutHandles(): never {
  resolveWindowsPowerShellExecutable({}, () => {
    throw spawnFailure("EMFILE");
  });
  throw new Error("expected a refusal");
}

function simulateInspection(verdict: Failure): void {
  if (verdict === "missing-host") throw new WindowsSystemBinaryMissingError();
  if (verdict === "missing-host-resources") inspectSystemBinaryWithoutHandles();
  if (verdict === "unclassified") throw new Error("private-custody-details");
  const path = "C:\\workbench";
  const common = {
    resolvePowerShell: (): string =>
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    securityLogSink: nullSecurityLogSink(),
  };
  let starts = 0;
  const runner = (): ReturnType<WindowsLocalVolumeRunner> => {
    starts += 1;
    if (verdict === "inspection-second-host-refused" && starts > 1) throw spawnFailure("EPERM");
    const thrown = THROWN_CODES[verdict];
    if (thrown !== undefined) throw spawnFailure(thrown);
    return (
      RETURNED_RESULTS[verdict] ?? { status: 1, stdout: "", stderr: "private-custody-details" }
    );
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
