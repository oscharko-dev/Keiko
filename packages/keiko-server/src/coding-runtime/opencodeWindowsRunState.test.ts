import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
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
import { windowsRunStateBase, windowsRunStateForSweep } from "./opencodeWindowsRunState.js";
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
  profile = join(root, "profile");
  old = join(root, "project".repeat(12), ".keiko", "ui", "oc");
  mkdirSync(profile);
  mkdirSync(old, { recursive: true });
  vi.mocked(windowsRunStateCustody).mockReturnValue({ profile, protect, inspect });
});

afterEach(() => rmSync(root, { force: true, recursive: true }));

it("fits the customer launch and the full Git init tree, including a maximum run id", () => {
  const account = String.raw`C:\Users\firstname.lastname`;
  const start = win32.join(account, "Documents", "Projects", "customer-portal-backend");
  const base = windowsRunStateBase(old, runId);
  expect(dirname(base)).toBe(join(profile, ".keiko"));
  const data = (path: string): string =>
    openCodeDataDirectory(openCodeRunRoot(path, runId, true), "standalone");
  const original = data(win32.join(start, ".keiko", "ui", "oc"));
  expect(original).toHaveLength(122);
  expect(openCodeUndoRecordFits(original)).toBe(false);
  const shortened = data(win32.join(account, ".keiko", basename(base)));
  expect(shortened).toHaveLength(100);
  expect(openCodeUndoRecordFits(shortened)).toBe(true);
  const init = win32.join(
    shortened,
    "snapshot",
    "p".repeat(40),
    "w".repeat(40) + ".init-1234567-" + "r".repeat(12),
  );
  expect(win32.join(init, "hooks", "fsmonitor-watchman.sample").length).toBeLessThan(260);
  expect(win32.join(init, "objects", "info").length).toBeLessThan(248);
  expect(protect).toHaveBeenCalledWith(base);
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

it("keeps a shallow launch local without touching the profile", () => {
  expect(windowsRunStateBase("oc", runId)).toBe("oc");
  expect(windowsRunStateCustody).not.toHaveBeenCalled();
});

it("keeps the existing notice eligible if the account profile is itself too deep", () => {
  const deep = join(profile, "u".repeat(55));
  mkdirSync(deep);
  vi.mocked(windowsRunStateCustody).mockReturnValue({ profile: deep, protect, inspect });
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
  plantDirectoryRedirect(foreign, join(profile, ".keiko"));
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
  const secondLocal = join(root, "another".repeat(12), "oc");
  mkdirSync(secondLocal, { recursive: true });
  const second = windowsRunStateBase(secondLocal, runId);
  expect(second).not.toBe(first);
  expect(windowsRunStateForSweep(old)).toBe(first);
  expect(windowsRunStateForSweep(secondLocal)).toBe(second);
});

it("refuses a second local ownership marker", () => {
  windowsRunStateBase(old, runId);
  mkdirSync(join(old, `.undo-${"0".repeat(32)}`));
  expect(() => windowsRunStateForSweep(old)).toThrow();
});
