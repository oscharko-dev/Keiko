import { afterEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: vi.fn(),
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  readFileSync: vi.fn(),
}));
vi.mock("@oscharko-dev/keiko-security", async (original) => ({
  ...(await original<typeof import("@oscharko-dev/keiko-security")>()),
  resolveWindowsSystemDirectory: (): string => String.raw`C:\Windows`,
  resolveWindowsPowerShellExecutable: (): string =>
    String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
});

const boot = "01234567-89AB-CDEF-0123-456789ABCDEF";

it.each([
  ["darwin", boot, true],
  ["darwin", "not-a-uuid", false],
  ["win32", "56789/638712864000000000", true],
  ["win32", "12/unknown", false],
  ["win32", "0/0", false],
] as const)("validates the trusted %s kernel probe (%s)", async (platform, value, valid) => {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  vi.mocked(spawnSync).mockReturnValue({
    status: 0,
    stdout: value,
    stderr: "",
    pid: 1,
    signal: null,
    output: [],
  });
  const probe = await import("./nativeCheckBoot.js");
  const result = probe.nativeCheckBootDigest();
  if (valid) expect(result).toMatch(/^[a-f0-9]{64}$/u);
  else expect(result).toBeNull();
  expect(probe.nativeCheckBootDigest()).toBe(result);
  expect(spawnSync).toHaveBeenCalledTimes(1);
});

it("keeps reservations when the kernel identity is unavailable", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.mocked(readFileSync).mockImplementation(() => {
    throw new Error("refused");
  });
  const probe = await import("./nativeCheckBoot.js");
  const record = vi.fn();
  expect(probe.nativeCheckBootDigest({ runId: "run-00001", diagnostics: { record } })).toBeNull();
  expect(record).toHaveBeenCalledWith(
    expect.objectContaining({ source: "coding-runtime.check-boot", correlationId: "run-00001" }),
  );
  expect(JSON.stringify(record.mock.calls)).not.toContain("refused");
});
