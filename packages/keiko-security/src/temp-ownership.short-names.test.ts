// Windows gives one folder a second, short (8.3) spelling, and GitHub's Windows machines write
// TEMP that way. The file system here answers both spellings with the same folder, as NTFS does.
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as temp from "./temp-ownership.js";

const SHORT = "LONGNA~1";
const LONG = "long-name-folder";

vi.mock("./windows-owner-private.js", () => ({
  inspectWindowsOwnerPrivateFiles: (): unknown => ({ files: [{}], principal: "test" }),
  windowsOwnerPrivateDirectoryVerdict: (): unknown => ({ kind: "owner-private" }),
}));

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  // Both names reach the same folder: the short one, and the mounted volume's own path.
  const long = (value: unknown): unknown =>
    typeof value === "string"
      ? value.replaceAll(SHORT, LONG).replace("elsewhere-volume", `${LONG}/mounted-volume`)
      : value;
  const spelled =
    <T>(call: (...args: never[]) => T) =>
    (...args: unknown[]): T =>
      call(...(args.map(long) as never[]));
  // A volume mounted into a folder looks like a plain folder to lstat; only its real path shows it.
  const native = (path: string): string =>
    real.realpathSync
      .native(long(path) as string)
      .replace(`${LONG}/mounted-volume`, "elsewhere-volume");
  return {
    ...real,
    lstatSync: spelled(real.lstatSync),
    mkdirSync: spelled(real.mkdirSync),
    readdirSync: spelled(real.readdirSync),
    renameSync: spelled(real.renameSync),
    rmdirSync: spelled(real.rmdirSync),
    rmSync: spelled(real.rmSync),
    unlinkSync: spelled(real.unlinkSync),
    writeFileSync: spelled(real.writeFileSync),
    // mkdtemp answers in the spelling it was asked in.
    mkdtempSync: (prefix: string): string =>
      real.mkdtempSync(long(prefix) as string).replace(LONG, prefix.includes(SHORT) ? SHORT : LONG),
    realpathSync: Object.assign(spelled(real.realpathSync), { native }),
  };
});

let root: string;
let profile: string;
let shortTemp: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "short-names-")));
  fs.mkdirSync(join(root, LONG, "Temp"), { recursive: true });
  profile = join(root, "profile");
  fs.mkdirSync(profile);
  shortTemp = join(root, SHORT, "Temp");
  vi.stubEnv("TMPDIR", shortTemp);
  vi.stubEnv("TEMP", shortTemp);
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it("makes scratch folders when TEMP is written with a short name", () => {
  expect(temp.startTempRecovery(profile).failed).toBe(0);
  const made = temp.makeTempDirectory("keiko-git-", tmpdir());
  expect(fs.lstatSync(made).isDirectory()).toBe(true);
});

it("removes a crashed run's scratch tree when the profile is written with a short name", async () => {
  const scope = await import("./process-scope.js");
  vi.spyOn(scope, "processLiveness").mockReturnValue("dead");
  const shortProfile = join(root, SHORT, "profile");
  fs.mkdirSync(shortProfile);
  temp.startTempRecovery(shortProfile);
  const made = temp.makeTempDirectory("keiko-home-");
  fs.mkdirSync(join(made, "nested"));
  fs.writeFileSync(join(made, "nested", "work"), "x");
  expect(temp.startTempRecovery(shortProfile)).toMatchObject({ removed: 1, failed: 0 });
});

it("still refuses a scratch folder that leads somewhere else", () => {
  temp.startTempRecovery(profile);
  fs.mkdirSync(join(root, "elsewhere"));
  fs.symlinkSync(join(root, "elsewhere"), join(root, LONG, "Temp", "keiko-git-linked"));
  expect(() => {
    temp.makeGitSocketDirectory(join(shortTemp, "keiko-git-linked"));
  }).toThrow();
});

it("still refuses a temporary folder below a volume mounted into a folder", () => {
  fs.mkdirSync(join(root, LONG, "mounted-volume", "Temp"), { recursive: true });
  vi.stubEnv("TMPDIR", join(root, LONG, "mounted-volume", "Temp"));
  vi.stubEnv("TEMP", join(root, LONG, "mounted-volume", "Temp"));
  temp.startTempRecovery(profile);
  expect(() => temp.makeTempDirectory("keiko-git-", tmpdir())).toThrow();
});
