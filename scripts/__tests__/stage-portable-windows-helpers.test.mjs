import { describe, expect, it, vi } from "vitest";

import { WINDOWS_PORTABLE_RUNTIME_APPROVAL } from "../../packages/keiko-server/dist/coding-runtime/npmLaneRuntimeApprovals.js";
import { portableTargetByName } from "../portable-runtime.mjs";
import {
  verifyWindowsNativeHelpers,
  windowsNativeHelperApprovalFailures,
} from "../stage-portable-runtime.mjs";

// #4068: the 1.5.4 release build compiled the unchanged secure-read source on an updated Windows
// runner image into new bytes. The server's pin still named the earlier image's bytes, so every
// Windows installation of 1.5.4 refused to start a Coding run ("gateway-service-unqualified"),
// and nothing in the build noticed. The secure-read samples preserve that incident. The current
// supervisor sample is the release relay built with host admission for Windows steps (#4698).
const RELEASE_154_SECURE_READ = {
  name: "keiko-secure-workspace-read",
  unsignedSha256: "8699612eabadc70f95ab969ed259edca8b18a5381c2c577acd2ca835c226ac64",
  sizeBytes: 128_512,
};
const CURRENT_SUPERVISOR = {
  name: "keiko-runtime-supervisor",
  unsignedSha256: "aea858539988850aef965a7af2ad8a042afaeada5e2da2d5d4138a0a6d73708f",
  sizeBytes: 258_048,
};
const RELEASE_HELPERS = [RELEASE_154_SECURE_READ, CURRENT_SUPERVISOR];
const PIN_BEFORE_THE_FIX = {
  ...WINDOWS_PORTABLE_RUNTIME_APPROVAL,
  helperSha256: "65cc98c377f0e82494c54a1dd68a5be85fcd7b80272679638579aff23f4ab9e6",
  helperSizeBytes: 129_024,
};

function helpersMatching(approval) {
  return [
    {
      name: "keiko-secure-workspace-read",
      unsignedSha256: approval.helperSha256,
      sizeBytes: approval.helperSizeBytes,
    },
    {
      name: "keiko-runtime-supervisor",
      unsignedSha256: approval.runtimeSupervisor.sha256,
      sizeBytes: approval.runtimeSupervisor.sizeBytes,
    },
  ];
}

describe("Windows native helper approval at staging", () => {
  it("names the secure-read helper the 1.5.4 build shipped against the pin it had then", () => {
    expect(windowsNativeHelperApprovalFailures(RELEASE_HELPERS, PIN_BEFORE_THE_FIX)).toEqual([
      "keiko-secure-workspace-read: built 8699612eabadc70f95ab969ed259edca8b18a5381c2c577acd2ca835c226ac64 (128512 bytes), approved 65cc98c377f0e82494c54a1dd68a5be85fcd7b80272679638579aff23f4ab9e6 (129024 bytes)",
    ]);
  });

  it("accepts the bytes a release ships under the server's current pin", () => {
    expect(
      windowsNativeHelperApprovalFailures(RELEASE_HELPERS, WINDOWS_PORTABLE_RUNTIME_APPROVAL),
    ).toEqual([]);
  });

  it.each([
    {
      version: "1.1.9",
      unsignedSha256: "88dfffdcf4c9b3a2123109e9fb60a18a9e0e051988d84572b3f50b772057802b",
      sizeBytes: 255_488,
    },
    {
      version: "1.1.10",
      unsignedSha256: "b5a1fc8cb8a0b77bdd214a9bc67210652436aff9bf4001e9e1883c6a42e78e20",
      sizeBytes: 257_024,
    },
  ])("refuses the $version supervisor bytes with the current secure-read helper", (previous) => {
    const previousSupervisor = {
      name: "keiko-runtime-supervisor",
      unsignedSha256: previous.unsignedSha256,
      sizeBytes: previous.sizeBytes,
    };
    expect(
      windowsNativeHelperApprovalFailures(
        [RELEASE_154_SECURE_READ, previousSupervisor],
        WINDOWS_PORTABLE_RUNTIME_APPROVAL,
      ),
    ).toEqual([
      `keiko-runtime-supervisor: built ${previous.unsignedSha256} (${String(previous.sizeBytes)} bytes), approved aea858539988850aef965a7af2ad8a042afaeada5e2da2d5d4138a0a6d73708f (258048 bytes)`,
    ]);
  });

  it("refuses a matching digest with another size, a missing helper and a missing supervisor pin", () => {
    const approval = WINDOWS_PORTABLE_RUNTIME_APPROVAL;
    const [secureRead, supervisor] = helpersMatching(approval);
    expect(
      windowsNativeHelperApprovalFailures(
        [{ ...secureRead, sizeBytes: secureRead.sizeBytes + 1 }, supervisor],
        approval,
      ),
    ).toHaveLength(1);
    expect(windowsNativeHelperApprovalFailures([secureRead], approval)).toEqual([
      "keiko-runtime-supervisor: not staged",
    ]);
    const withoutSupervisor = { ...approval, runtimeSupervisor: undefined };
    expect(
      windowsNativeHelperApprovalFailures([secureRead, supervisor], withoutSupervisor),
    ).toHaveLength(1);
  });

  it("stops a Windows stage whose helpers differ and never loads a pin for other targets", async () => {
    const onFailure = vi.fn();
    await expect(
      verifyWindowsNativeHelpers(portableTargetByName("windows-x64"), RELEASE_HELPERS, {
        loadApproval: async () => PIN_BEFORE_THE_FIX,
        onFailure,
      }),
    ).rejects.toThrow("portable Windows native helper verification aborted");
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0][0]).toContain("no Windows installation of this build");

    const loadApproval = vi.fn();
    for (const name of ["linux-x64", "macos-arm64", "macos-x64"]) {
      await verifyWindowsNativeHelpers(portableTargetByName(name), [], { loadApproval, onFailure });
    }
    expect(loadApproval).not.toHaveBeenCalled();
  });

  it("prints the pin the built server enforces for the stage's own process", async () => {
    // The stage reads the pin through this script in a child process, so the scripts that only
    // import the stage's helpers never load built package output.
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      await import("../print-windows-portable-approval.mjs");
      expect(write).toHaveBeenCalledOnce();
      expect(JSON.parse(write.mock.calls[0][0])).toEqual(WINDOWS_PORTABLE_RUNTIME_APPROVAL);
    } finally {
      write.mockRestore();
    }
  });

  it("checks a Windows stage against the pin the built server enforces", async () => {
    const onFailure = vi.fn();
    await expect(
      verifyWindowsNativeHelpers(
        portableTargetByName("windows-x64"),
        helpersMatching(WINDOWS_PORTABLE_RUNTIME_APPROVAL),
        { onFailure },
      ),
    ).resolves.toBeUndefined();
    await expect(
      verifyWindowsNativeHelpers(
        portableTargetByName("windows-x64"),
        helpersMatching(PIN_BEFORE_THE_FIX),
        { onFailure },
      ),
    ).rejects.toThrow("portable Windows native helper verification aborted");
    expect(onFailure).toHaveBeenCalledOnce();
  });
});
