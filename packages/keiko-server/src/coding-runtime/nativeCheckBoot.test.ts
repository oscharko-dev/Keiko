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
  resolveWindowsSystemBinary: (name: string): string =>
    String.raw`C:\Windows\System32` + "\\" + name,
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
  // Windows has a second source for the same record, for a machine that refuses PowerShell.
  expect(spawnSync).toHaveBeenCalledTimes(platform === "win32" && !valid ? 2 : 1);
});

const START = "56789/639342981421234567";
function bootEvent(time = "2026-12-31T07:15:42.1234567Z", id = "12", name = "General"): string {
  return (
    "<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System>" +
    `<Provider Name='Microsoft-Windows-Kernel-${name}' Guid='{a68ca8b7}'/><EventID>${id}</EventID>` +
    `<TimeCreated SystemTime='${time}'/><EventRecordID>56789</EventRecordID></System>` +
    "<EventData><Data Name='StartTime'>2026-12-31T07:15:41.5000000Z</Data></EventData></Event>"
  );
}

async function windowsDigest(powershell: string, event: string): Promise<string | null> {
  vi.resetModules();
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const answer = (stdout: string): object => ({ status: stdout === "" ? 1 : 0, stdout });
  vi.mocked(spawnSync).mockImplementation(
    (file) => answer(file.endsWith("wevtutil.exe") ? event : powershell) as never,
  );
  return (await import("./nativeCheckBoot.js")).nativeCheckBootDigest();
}

it("names the same start of Windows with and without PowerShell", async () => {
  const withPowerShell = await windowsDigest(START, "");
  expect(withPowerShell).toMatch(/^[a-f0-9]{64}$/u);
  expect(await windowsDigest("", bootEvent())).toBe(withPowerShell);
  // Some versions of Windows print the same time with nine digits.
  expect(await windowsDigest("", bootEvent("2026-12-31T07:15:42.123456700Z"))).toBe(withPowerShell);
  expect(await windowsDigest("", bootEvent("2026-12-31T07:15:42.1234568Z"))).not.toBe(
    withPowerShell,
  );
});

it("starts no PowerShell that is known not to answer, and still names the start", async () => {
  const withPowerShell = await windowsDigest(START, "");
  vi.resetModules();
  const security = await import("@oscharko-dev/keiko-security");
  security
    .windowsPowerShellHost(security.resolveWindowsPowerShellExecutable())
    .endedWithoutAnswer();
  vi.mocked(spawnSync).mockClear();
  const probe = await import("./nativeCheckBoot.js");
  vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: bootEvent() } as never);
  expect(probe.nativeCheckBootDigest()).toBe(withPowerShell);
  expect(vi.mocked(spawnSync).mock.calls.map(([file]) => file.split("\\").at(-1))).toEqual([
    "wevtutil.exe",
  ]);
});

it.each([
  ["a time with lost digits", bootEvent("2026-12-31T07:15:42.123Z")],
  ["a time more exact than PowerShell's", bootEvent("2026-12-31T07:15:42.123456789Z")],
  ["a time that is none", bootEvent("2026-13-31T07:15:42.1234567Z")],
  ["another event", bootEvent(undefined, "13")],
  ["another source", bootEvent(undefined, "12", "Boot")],
  ["a cut reply", bootEvent().slice(0, 200)],
  ["a message in its place", "Blocked by your organization"],
  ["nothing", ""],
])("never makes a start of Windows out of %s", async (_case, reply) => {
  expect(await windowsDigest("", reply)).toBeNull();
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
