import { afterEach, describe, expect, it, vi } from "vitest";
import { readAppContainerDirectories } from "./windows-appcontainer-directory-read.js";
import { runBoundedPowerShellProgramAsync } from "./windows-powershell-program.js";
import { resolveWindowsPowerShellExecutable } from "./windows-system-directory.js";

vi.mock("./windows-powershell-program.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./windows-powershell-program.js")>();
  return { ...actual, runBoundedPowerShellProgramAsync: vi.fn() };
});

vi.mock("./windows-system-directory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./windows-system-directory.js")>();
  return { ...actual, resolveWindowsPowerShellExecutable: vi.fn() };
});

const PACKAGE_READ = "O:SYG:SYD:(A;OICI;0x1200a9;;;AC)";
const fixture = ["C:\\allowed", "C:\\denied", "C:\\unavailable", "C:\\invalid", "C:\\unanswered"];

describe("the AppContainer directory ACL batch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  function runResult(stdout: string, status = 0): void {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.mocked(resolveWindowsPowerShellExecutable).mockReturnValue("C:\\Windows\\powershell.exe");
    vi.mocked(runBoundedPowerShellProgramAsync).mockResolvedValue({
      started: true,
      status,
      languageMode: "constrained",
      durationMs: 1,
      stdout,
      stderr: "",
    });
  }

  it("keeps proven read access and counts unreadable, invalid and unanswered descriptors", async () => {
    runResult(
      `S|0|${PACKAGE_READ}\r\nS|1|O:SYG:SYD:(A;OICI;0x1200a9;;;BU)\r\nE|2\r\nS|3|invalid\r\n`,
    );
    await expect(
      readAppContainerDirectories(fixture, new AbortController().signal),
    ).resolves.toEqual({
      readable: new Set([fixture[0]]),
      unavailableCount: 3,
    });
  });

  it.each([
    [`S|0|${PACKAGE_READ}\r\n`, 1, "appcontainer-directory-read-unavailable"],
    [`S|0|${PACKAGE_READ}\r\nunexpected\r\n`, 0, "appcontainer-directory-read-invalid-output"],
    [`S|0|${PACKAGE_READ}\r\nE|99\r\n`, 0, "appcontainer-directory-read-invalid-output"],
  ])(
    "rejects an unusable batch without admitting a partial answer",
    async (stdout, status, reason) => {
      runResult(stdout, status);
      await expect(
        readAppContainerDirectories(fixture, new AbortController().signal),
      ).rejects.toThrow(reason);
    },
  );

  it("propagates a host refusal so the caller can account for the whole batch", async () => {
    runResult("");
    vi.mocked(resolveWindowsPowerShellExecutable).mockImplementation(() => {
      throw new Error("host-unavailable");
    });
    await expect(
      readAppContainerDirectories(fixture, new AbortController().signal),
    ).rejects.toThrow("host-unavailable");
    expect(runBoundedPowerShellProgramAsync).not.toHaveBeenCalled();
  });

  it("does not start a batch for a cancelled admission", async () => {
    runResult("");
    const controller = new AbortController();
    controller.abort();
    await expect(readAppContainerDirectories(fixture, controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
    expect(resolveWindowsPowerShellExecutable).not.toHaveBeenCalled();
  });
});
