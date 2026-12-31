import { lstatSync, type BigIntStats } from "node:fs";
import { userInfo } from "node:os";
import { win32 } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  assertWindowsLocalVolume,
  assertWindowsLocalVolumeAsync,
} from "@oscharko-dev/keiko-security/windows-local-volume";
import {
  inspectWindowsOwnerPrivateFiles,
  inspectWindowsOwnerPrivateFilesAsync,
  protectWindowsOwnerPrivateFile,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import { deferred } from "../_support.js";
import { emitServerDiagnostic } from "../diagnostics-log.js";
import {
  prepareWindowsHelperCopyCustody,
  windowsHelperCopyCustody,
  windowsRunStateCustody,
} from "./windowsHelperCopyCustody.js";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  lstatSync: vi.fn(),
  readdirSync: vi.fn(() => []),
}));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  userInfo: vi.fn(),
}));
vi.mock("@oscharko-dev/keiko-security/windows-local-volume", () => ({
  assertWindowsLocalVolume: vi.fn(),
  assertWindowsLocalVolumeAsync: vi.fn(),
}));
vi.mock("@oscharko-dev/keiko-security/windows-owner-private", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@oscharko-dev/keiko-security/windows-owner-private")>()),
  inspectWindowsOwnerPrivateFiles: vi.fn(),
  inspectWindowsOwnerPrivateFilesAsync: vi.fn(),
  protectWindowsOwnerPrivateFile: vi.fn(),
}));
vi.mock("../diagnostics-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../diagnostics-log.js")>()),
  emitServerDiagnostic: vi.fn(),
}));

const PROFILE = String.raw`C:\Users\fixture`;
const SID = "S-1-5-21-1-2-3-1001";
// Synthetic self-relative descriptors. Each grants the fixture SID full control; the last two
// also grant Everyone read/execute or FILE_DELETE_CHILD, respectively.
const PRIVATE = Buffer.from(
  "AQAEgBQAAAAAAAAAAAAAADAAAAABBQAAAAAABRUAAAABAAAAAgAAAAMAAADpAwAAAgAsAAEAAAAAACQA/wEfAAEFAAAAAAAFFQAAAAEAAAACAAAAAwAAAOkDAAA=",
  "base64",
);
const READABLE = Buffer.from(
  "AQAEgBQAAAAAAAAAAAAAADAAAAABBQAAAAAABRUAAAABAAAAAgAAAAMAAADpAwAAAgBAAAIAAAAAACQA/wEfAAEFAAAAAAAFFQAAAAEAAAACAAAAAwAAAOkDAAAAABQAqQASAAEBAAAAAAABAAAAAA==",
  "base64",
);
const REPLACEABLE = Buffer.from(
  "AQAEgBQAAAAAAAAAAAAAADAAAAABBQAAAAAABRUAAAABAAAAAgAAAAMAAADpAwAAAgBAAAIAAAAAACQA/wEfAAEFAAAAAAAFFQAAAAEAAAACAAAAAwAAAOkDAAAAABQAQAAAAAEBAAAAAAABAAAAAA==",
  "base64",
);

const LOCAL = win32.join(PROFILE, "AppData", "Local");
const PARENT = `${LOCAL}\\Koc`;

function custodyFacts(
  profileDescriptor: Uint8Array,
  baseDescriptor: Uint8Array = PRIVATE,
  localDescriptor: Uint8Array = PRIVATE,
): void {
  const identities = new Map([
    ["C:\\", 11n],
    ["C:\\Users", 12n],
    [PROFILE, 13n],
    [PARENT, 16n],
    [win32.join(PARENT, "private"), 17n],
    [`${PROFILE}\\AppData`, 14n],
    [LOCAL, 15n],
  ]);
  const descriptors = new Map<string, Uint8Array>([
    [PROFILE, profileDescriptor],
    [LOCAL, localDescriptor],
    [PARENT, PRIVATE],
  ]);
  vi.mocked(lstatSync).mockImplementation(
    (path) =>
      ({
        dev: 1n,
        ino: identities.get(String(path)),
        isDirectory: (): boolean => true,
      }) as BigIntStats,
  );
  vi.mocked(inspectWindowsOwnerPrivateFiles).mockImplementation((paths) => ({
    principal: { userSid: SID, tokenOwnerSid: SID },
    files: paths.map((path) => ({
      kind: "facts" as const,
      attributes: 0x10,
      volumeSerial: 1n,
      fileIndex: identities.get(path) ?? 0n,
      links: 1,
      descriptor: descriptors.get(path) ?? baseDescriptor,
    })),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(userInfo).mockReturnValue({
    homedir: PROFILE,
    username: "fixture",
    uid: -1,
    gid: -1,
    shell: null,
  });
  vi.stubEnv("USERPROFILE", String.raw`D:\untrusted-profile`);
  vi.stubEnv("LOCALAPPDATA", String.raw`D:\untrusted-data`);
  vi.stubEnv("TEMP", String.raw`D:\untrusted-temp`);
});

afterEach(() => vi.unstubAllEnvs());

it("abandons a Windows custody attempt stopped during the volume query", async () => {
  const pending = deferred<undefined>();
  const cancellation = new AbortController();
  vi.mocked(assertWindowsLocalVolumeAsync).mockReturnValueOnce(pending.promise);
  const preparing = prepareWindowsHelperCopyCustody(cancellation.signal, "fixture-copy");
  expect(assertWindowsLocalVolumeAsync).toHaveBeenCalledExactlyOnceWith(
    PROFILE,
    cancellation.signal,
    expect.anything(),
  );
  cancellation.abort(new Error("test-stop"));
  pending.resolve(undefined);
  await expect(preparing).rejects.toThrow("test-stop");
  expect(inspectWindowsOwnerPrivateFilesAsync).not.toHaveBeenCalled();
});

it("anchors allocation at the verified OS profile without using AppData or ambient paths", () => {
  custodyFacts(READABLE);
  expect(windowsHelperCopyCustody("fixture-copy").root).toBe(PROFILE);
  expect(assertWindowsLocalVolume).toHaveBeenCalledExactlyOnceWith(PROFILE, expect.anything());
  expect(inspectWindowsOwnerPrivateFiles).toHaveBeenCalledExactlyOnceWith(
    ["C:\\", "C:\\Users", PROFILE],
    expect.anything(),
  );
  expect(protectWindowsOwnerPrivateFile).not.toHaveBeenCalled();
});

it("checks the real profile and refuses a readable run base or a replaceable parent", () => {
  custodyFacts(PRIVATE);
  vi.stubEnv("LOCALAPPDATA", LOCAL);
  const custody = windowsRunStateCustody();
  expect(custody.localAppData).toBe(LOCAL);
  expect(assertWindowsLocalVolume).toHaveBeenCalledWith(LOCAL, expect.anything());
  const base = win32.join(PARENT, "private");
  custody.inspect(PARENT, base);
  custody.protect(base);
  expect(protectWindowsOwnerPrivateFile).toHaveBeenCalledWith(
    base,
    expect.objectContaining({ inheritToChildren: true }),
  );
  custodyFacts(PRIVATE, READABLE);
  expect(() => custody.inspect(PARENT, base)).toThrow();
  custodyFacts(REPLACEABLE);
  expect(() => windowsRunStateCustody()).toThrow();
});

it.each([undefined, "D:\\untrusted-data", PROFILE + "\\AppData\\Roaming", "\\\\host\\share"])(
  "rejects a missing, roaming or redirected Local AppData before any writes (%#)",
  (path) => {
    custodyFacts(PRIVATE);
    vi.stubEnv("LOCALAPPDATA", path);
    expect(() => windowsRunStateCustody()).toThrow();
    expect(assertWindowsLocalVolume).not.toHaveBeenCalled();
  },
);

it("refuses a replaceable Local AppData before any writes", () => {
  vi.stubEnv("LOCALAPPDATA", LOCAL);
  custodyFacts(PRIVATE, PRIVATE, REPLACEABLE);
  expect(() => windowsRunStateCustody()).toThrow();
  expect(protectWindowsOwnerPrivateFile).not.toHaveBeenCalled();
});

it("refuses a replaceable profile before lease creation and names only its closed stage", () => {
  custodyFacts(REPLACEABLE);
  expect(() => windowsHelperCopyCustody("fixture-copy")).toThrow();
  expect(protectWindowsOwnerPrivateFile).not.toHaveBeenCalled();
  expect(emitServerDiagnostic).toHaveBeenCalledExactlyOnceWith(
    undefined,
    expect.objectContaining({
      correlationId: "fixture-copy",
      code: "stage=windows-helper-copy:reason=parent",
    }),
  );
  expect(JSON.stringify(vi.mocked(emitServerDiagnostic).mock.calls)).not.toContain(
    String.raw`Users\\fixture`,
  );
});
