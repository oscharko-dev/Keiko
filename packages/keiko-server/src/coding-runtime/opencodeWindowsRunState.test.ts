import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { plantDirectoryRedirect } from "../../../../tests/support/symlink-fixture.js";
import {
  buildOpenCodeLaunchProfile,
  openCodeDataDirectory,
  openCodeUndoRecordFits,
} from "./opencodeLaunchProfile.js";
import { undoRecordFacts } from "./opencodeUndoRecordState.js";
import { openCodeRunRoot, sweepOrphanedOpenCodeRunState } from "./opencodeRunStateSweep.js";
import {
  cleanOfflineWindowsUndo,
  sweepWindowsRunState,
  windowsRunStateBase,
  windowsRunStateForSweep,
} from "./opencodeWindowsRunState.js";
import { windowsRunStateCustody } from "./windowsHelperCopyCustody.js";

vi.mock("./windowsHelperCopyCustody.js", () => ({ windowsRunStateCustody: vi.fn() }));

const runId = "run-340282366920938463463374607431768211455";
const protect = vi.fn();
const inspect = vi.fn();
let root: string;
let profile: string;
let old: string;

beforeEach(() => {
  vi.resetAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), "undo-")));
  profile = join(root, "profile", "AppData", "Local");
  old = join(root, "project".repeat(12), ".keiko", "ui", "oc");
  mkdirSync(profile, { recursive: true });
  mkdirSync(old, { recursive: true });
  vi.mocked(windowsRunStateCustody).mockReturnValue({ localAppData: profile, protect, inspect });
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

function ownershipFile(base: string): string {
  const [owner] = readdirSync(base);
  if (owner === undefined) throw new Error("expected an ownership marker");
  return owner;
}

it.each([
  ["abcdefghijklmnopqrst", 15],
  ["abcdefghijklmnopqrst.COMPANYDOMAIN1", 0],
] as const)("fits the full Git init tree for profile %s with a maximum run id", (folder, spare) => {
  const account = win32.join("C:\\Users", folder);
  const start = win32.join(account, "Documents", "Projects", "customer-portal-backend");
  const base = windowsRunStateBase(old, runId);
  expect(dirname(base)).toBe(join(profile, "Koc"));
  const data = (path: string): string =>
    openCodeDataDirectory(openCodeRunRoot(path, runId, true), "standalone");
  const original = data(win32.join(start, ".keiko", "ui", "oc"));
  expect(folder).toHaveLength(35 - spare);
  expect(start).toHaveLength(87 - spare);
  expect(original).toHaveLength(139 - spare);
  expect(openCodeUndoRecordFits(original)).toBe(false);
  expect(basename(base)).toMatch(/^[a-z0-9]{8}$/u);
  const shortened = data(win32.join(account, "AppData", "Local", "Koc", basename(base)));
  expect(shortened).toHaveLength(110 - spare);
  expect(openCodeUndoRecordFits(shortened)).toBe(true);
  expect(openCodeUndoRecordFits(shortened + "x".repeat(spare + 1))).toBe(false);
  const init = win32.join(
    shortened,
    "snapshot",
    "p".repeat(40),
    "w".repeat(40) + ".init-1234567-" + "r".repeat(12),
  );
  expect(win32.join(init, "hooks", "fsmonitor-watchman.sample")).toHaveLength(259 - spare);
  expect(win32.join(init, "objects", "info")).toHaveLength(240 - spare);
  expect(protect).toHaveBeenCalledWith(dirname(base));
  expect(protect).toHaveBeenCalledWith(base);
  expect(inspect).toHaveBeenCalledWith(dirname(base), base);
});

it("bounds the private snapshot independently of a project on a different drive", () => {
  const account = String.raw`C:\Users\abcdefghijklmnopqrst`;
  const project = win32.join("D:\\repo", "project".repeat(12));
  const local = win32.join(project, ".keiko", "ui", "oc");
  const short = win32.join(
    account,
    "AppData",
    "Local",
    "Koc",
    basename(windowsRunStateBase(old, runId)),
  );
  expect(win32.parse(local).root).not.toBe(win32.parse(short).root);
  const data = openCodeDataDirectory(openCodeRunRoot(short, runId, true), "standalone");
  expect(openCodeUndoRecordFits(data)).toBe(true);
  expect(win32.relative(project, data)).toBe(win32.normalize(data));
});

it("points the OpenCode launch and the snapshot reader at the same private run", async () => {
  const stateRoot = openCodeRunRoot(windowsRunStateBase(old, runId), runId, true);
  const launch = buildOpenCodeLaunchProfile({
    executable: join(root, "opencode.exe"),
    stateRoot,
    toolProfile: "native",
    toolIsolation: "standalone",
    contextGeometry: {
      contextWindowTokens: 65_536,
      maxInputTokens: 61_440,
      maxOutputTokens: 4_096,
    },
    randomBytes: () => Buffer.alloc(32, 7),
  });
  if (!launch.ok) throw new Error("expected a Windows launch");
  const data = openCodeDataDirectory(stateRoot, "standalone");
  expect(launch.env.XDG_DATA_HOME).toBe(dirname(data));
  expect(launch.env.OPENCODE_DB).toBe(join(stateRoot, "state", "opencode.db"));
  mkdirSync(join(data, "snapshot", "p".repeat(40), "w".repeat(40)), { recursive: true });
  expect(await undoRecordFacts(data)).toEqual({ undoRecord: "ready", dataPathLength: data.length });
});

it("falls back without allocating or writing a marker when Local AppData is longer", () => {
  const localAppData = join(profile, "extra".repeat(22));
  vi.mocked(windowsRunStateCustody).mockReturnValue({ localAppData, protect, inspect });
  expect(windowsRunStateBase(old, runId)).toBe(old);
  expect(readdirSync(old)).toEqual([]);
  expect(protect).not.toHaveBeenCalled();
});

it("keeps a shallow launch local without touching the profile", () => {
  expect(windowsRunStateBase("oc", runId)).toBe("oc");
  expect(windowsRunStateCustody).not.toHaveBeenCalled();
});

it("keeps the existing notice eligible if the account profile is itself too deep", () => {
  const deep = join(profile, "u".repeat(35));
  mkdirSync(deep);
  vi.mocked(windowsRunStateCustody).mockReturnValue({ localAppData: deep, protect, inspect });
  const chosen = windowsRunStateBase(old, runId);
  const data = openCodeDataDirectory(openCodeRunRoot(chosen, runId, true), "standalone");
  expect(openCodeUndoRecordFits(data)).toBe(false);
});

it("keeps a previous version's run readable even after another run chose the short base", () => {
  const base = windowsRunStateBase(old, runId);
  const legacy = openCodeRunRoot(old, "run-12", true);
  mkdirSync(join(legacy, "d", "opencode", "snapshot"), { recursive: true });
  expect(windowsRunStateBase(old, "run-12")).toBe(old);
  expect(windowsRunStateBase(old, runId)).toBe(base);
  expect(existsSync(join(legacy, "d", "opencode", "snapshot"))).toBe(true);
});

it("recovers only its own base and retains the original decimal run id after a crash", () => {
  expect(windowsRunStateForSweep(old)).toBeUndefined();
  const base = windowsRunStateBase(old, runId);
  const kept = openCodeRunRoot(base, runId, true);
  const lost = openCodeRunRoot(base, "run-2", true);
  mkdirSync(kept);
  mkdirSync(lost);
  const other = join(root, "other", "oc");
  mkdirSync(other, { recursive: true });
  expect(windowsRunStateForSweep(other)).toBeUndefined();
  const recovered = windowsRunStateForSweep(old);
  expect(recovered).toBe(base);
  if (recovered === undefined) throw new Error("expected an owned base");
  const counts = sweepOrphanedOpenCodeRunState({
    stateBaseRoot: recovered,
    isRetained: (id) => id === runId,
  });
  expect(counts).toMatchObject({ removed: 1, retained: 1 });
  expect(existsSync(kept)).toBe(true);
  expect(existsSync(lost)).toBe(false);
});

it("reads and sweeps a 23-digit installation before allocating a compact one", () => {
  const base = windowsRunStateBase(old, runId);
  const owner = ownershipFile(base);
  const legacy = join(dirname(base), owner.slice(".owner-".length, ".owner-".length + 23));
  renameSync(base, legacy);
  const kept = openCodeRunRoot(legacy, runId, true);
  mkdirSync(kept);
  sweepWindowsRunState(old, (id) => id === runId);
  expect(windowsRunStateBase(old, runId)).toBe(legacy);
  expect(existsSync(kept)).toBe(true);
  sweepWindowsRunState(old, () => false);
  expect(existsSync(legacy)).toBe(false);
  expect(basename(windowsRunStateBase(old, runId))).toHaveLength(8);
});

function simulateCollision(base: string): void {
  const owner = ownershipFile(base);
  const other = owner.slice(0, -1) + (owner.endsWith("0") ? "1" : "0");
  renameSync(join(base, owner), join(base, other));
}

it("leaves both foreign candidates alone when neither is available", () => {
  const first = windowsRunStateBase(old, runId);
  simulateCollision(first);
  const second = windowsRunStateBase(old, runId);
  simulateCollision(second);
  expect(() => windowsRunStateBase(old, runId)).toThrow();
  expect(windowsRunStateForSweep(old)).toBeUndefined();
  sweepWindowsRunState(old, () => false);
  expect(readdirSync(dirname(first)).sort()).toEqual([basename(first), basename(second)].sort());
});

it("recovers the second candidate even after the first becomes free", () => {
  const first = windowsRunStateBase(old, runId);
  simulateCollision(first);
  const foreign = openCodeRunRoot(first, runId, true);
  mkdirSync(foreign);
  const second = windowsRunStateBase(old, runId);
  expect(second).not.toBe(first);
  expect(basename(second)).toHaveLength(8);
  expect(existsSync(foreign)).toBe(true);
  expect(windowsRunStateForSweep(old)).toBe(second);
  rmSync(first, { recursive: true });
  expect(windowsRunStateBase(old, runId)).toBe(second);
  expect(cleanOfflineWindowsUndo(dirname(old), false)).toBe(true);
  expect(existsSync(second)).toBe(false);
});

it("refuses an invalid ownership file instead of allocating a second base", () => {
  const base = windowsRunStateBase(old, runId);
  writeFileSync(join(base, ownershipFile(base)), "invalid");
  expect(() => windowsRunStateBase(old, runId)).toThrow();
  expect(() => windowsRunStateForSweep(old)).toThrow();
  expect(readdirSync(dirname(base))).toEqual([basename(base)]);
});

it("leaves an unmarked replacement alone on launch and sweep", () => {
  const base = windowsRunStateBase(old, runId);
  renameSync(base, base + "-moved");
  mkdirSync(base);
  mkdirSync(join(base, "run-1"));
  expect(() => windowsRunStateForSweep(old)).toThrow();
  expect(() => windowsRunStateBase(old, runId)).toThrow();
  expect(readdirSync(base)).toEqual(["run-1"]);
});

it("refuses a redirected profile data directory before allocating a run", () => {
  const foreign = join(root, "foreign");
  mkdirSync(foreign);
  plantDirectoryRedirect(foreign, join(profile, "Koc"));
  expect(() => windowsRunStateBase(old, runId)).toThrow();
  expect(readdirSync(foreign)).toEqual([]);
});

it("requires private access before returning an existing root to the sweep", () => {
  const base = windowsRunStateBase(old, runId);
  inspect.mockImplementation(() => {
    throw new Error("unproven");
  });
  expect(() => windowsRunStateForSweep(old)).toThrow();
  expect(() => windowsRunStateBase(old, runId)).toThrow();
  expect(existsSync(base)).toBe(true);
});

it("keeps a second installation's run out of the first one's sweep", () => {
  const first = windowsRunStateBase(old, runId);
  const secondLocal = join(root, "another".repeat(18), "oc");
  mkdirSync(secondLocal, { recursive: true });
  const second = windowsRunStateBase(secondLocal, runId);
  expect(second).not.toBe(first);
  expect(windowsRunStateForSweep(old)).toBe(first);
  expect(windowsRunStateForSweep(secondLocal)).toBe(second);
  const kept = openCodeRunRoot(second, runId, true);
  mkdirSync(kept);
  sweepWindowsRunState(old, () => false);
  expect(existsSync(first)).toBe(false);
  expect(existsSync(kept)).toBe(true);
});

it("refuses a second local ownership marker", () => {
  windowsRunStateBase(old, runId);
  mkdirSync(join(old, `.undo-${"0".repeat(32)}`));
  expect(() => windowsRunStateForSweep(old)).toThrow();
});

it("keeps a home-folder installation separate even when another start uses its copied marker", () => {
  const home = join(root, "home");
  const localAppData = join(home, "AppData", "Local");
  mkdirSync(localAppData, { recursive: true });
  vi.mocked(windowsRunStateCustody).mockReturnValue({ localAppData, protect, inspect });
  const local = join(home, ".keiko", "ui", "oc");
  mkdirSync(local, { recursive: true });
  // A shallow home launch has its ordinary state here. The deep installation must stay separate.
  const homeRun = openCodeRunRoot(local, runId, true);
  mkdirSync(homeRun);
  expect(windowsRunStateBase(local, runId)).toBe(local);
  const first = windowsRunStateBase(old, runId);
  const other = join(root, "other".repeat(22), "oc");
  cpSync(old, other, { recursive: true });
  expect(windowsRunStateForSweep(other)).toBeUndefined();
  const copied = windowsRunStateBase(other, runId);
  expect(copied).not.toBe(other);
  expect(copied).not.toBe(first);
  expect(dirname(first)).toBe(join(localAppData, "Koc"));
  expect(existsSync(homeRun)).toBe(true);
  expect(windowsRunStateForSweep(local)).toBeUndefined();
});

it("drops only dead runs on restart and removes the empty installation after the last run", () => {
  const base = windowsRunStateBase(old, runId);
  const kept = openCodeRunRoot(base, runId, true);
  const orphan = openCodeRunRoot(base, "run-22", true);
  mkdirSync(kept);
  mkdirSync(join(orphan, "state"), { recursive: true });
  sweepWindowsRunState(old, (id) => id === runId);
  expect(existsSync(kept)).toBe(true);
  expect(existsSync(orphan)).toBe(false);
  sweepWindowsRunState(old, () => false);
  expect(existsSync(base)).toBe(false);
  expect(readdirSync(old)).toEqual([]);
  expect(windowsRunStateForSweep(old)).toBeUndefined();
});

it("does not mistake a restored installation marker for a live Undo session", () => {
  const base = windowsRunStateBase(old, runId);
  const before = openCodeRunRoot(base, runId, true);
  mkdirSync(join(before, "snapshot"), { recursive: true });
  const backup = join(root, "backup");
  cpSync(old, backup, { recursive: true });
  rmSync(old, { recursive: true });
  cpSync(backup, old, { recursive: true });
  expect(readdirSync(old)).toEqual([expect.stringMatching(/^\.undo-/u)]);
  expect(windowsRunStateForSweep(old)).toBe(base);
  sweepWindowsRunState(old, () => false);
  expect(existsSync(before)).toBe(false);
  expect(windowsRunStateForSweep(old)).toBeUndefined();
});

it("previews and then cleans only the selected offline installation", () => {
  const base = windowsRunStateBase(old, runId);
  mkdirSync(openCodeRunRoot(base, runId, true));
  expect(cleanOfflineWindowsUndo(dirname(old), true)).toBe(true);
  expect(existsSync(base)).toBe(true);
  expect(cleanOfflineWindowsUndo(dirname(old), false)).toBe(true);
  expect(existsSync(base)).toBe(false);
  expect(existsSync(old)).toBe(false);
  expect(cleanOfflineWindowsUndo(dirname(old), false)).toBe(false);
});

it("leaves foreign folders and the binding intact for a retry", () => {
  const base = windowsRunStateBase(old, runId);
  mkdirSync(join(base, "documents"));
  mkdirSync(join(base, "run-999"));
  expect(() => cleanOfflineWindowsUndo(dirname(old), false)).toThrow();
  expect(existsSync(join(base, "documents"))).toBe(true);
  expect(existsSync(join(base, "run-999"))).toBe(true);
  expect(windowsRunStateForSweep(old)).toBe(base);
});
