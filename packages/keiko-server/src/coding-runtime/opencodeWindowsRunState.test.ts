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
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { plantDirectoryRedirect } from "../../../../tests/support/symlink-fixture.js";
import { atomicPublishTreeSwap } from "@oscharko-dev/keiko-security/fs-atomic-rename";
import { processServerLogSinkFor } from "../process-log-sink.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import {
  buildOpenCodeLaunchProfile,
  openCodeDataDirectory,
  openCodeUndoRecordFits,
} from "./opencodeLaunchProfile.js";
import { undoRecordFacts } from "./opencodeUndoRecordState.js";
import { openCodeRunRoot } from "./opencodeRunStateSweep.js";
import {
  cleanOfflineWindowsUndo,
  runStateBaseRefusalReason,
  sweepWindowsRunState,
  windowsRunStateBase,
  type WindowsRunStatePorts,
} from "./opencodeWindowsRunState.js";
import { prepareWindowsRunStateCustody } from "./windowsHelperCopyCustody.js";

vi.mock("@oscharko-dev/keiko-security/fs-atomic-rename", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-security/fs-atomic-rename")>();
  return { ...actual, atomicPublishTreeSwap: vi.fn(actual.atomicPublishTreeSwap) };
});
vi.mock("../process-log-sink.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process-log-sink.js")>();
  return { ...actual, processServerLogSinkFor: vi.fn(actual.processServerLogSinkFor) };
});
vi.mock("./windowsHelperCopyCustody.js", () => ({ prepareWindowsRunStateCustody: vi.fn() }));

const runId = "run-340282366920938463463374607431768211455";
const protect = vi.fn<(base: string) => Promise<void>>();
const inspect = vi.fn<(parent: string, base?: string) => Promise<void>>();
const events: ServerLogEvent[] = [];
const refusals: ServerDiagnosticRecord[] = [];
let root: string;
let profile: string;
let old: string;

beforeEach(() => {
  vi.resetAllMocks();
  protect.mockResolvedValue();
  inspect.mockResolvedValue();
  events.length = 0;
  refusals.length = 0;
  root = realpathSync(mkdtempSync(join(tmpdir(), "undo-")));
  profile = join(root, "profile", "AppData", "Local");
  old = join(root, "project".repeat(12), ".keiko", "ui", "oc");
  mkdirSync(profile, { recursive: true });
  mkdirSync(old, { recursive: true });
  vi.mocked(prepareWindowsRunStateCustody).mockResolvedValue({
    localAppData: profile,
    protect,
    inspect,
  });
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

function ports(signal = new AbortController().signal): WindowsRunStatePorts {
  return {
    signal,
    diagnostics: { record: (record) => refusals.push(record) },
    activityLog: { write: (event) => events.push(event) },
  };
}

function choose(local = old, id = runId): Promise<string> {
  return windowsRunStateBase(local, id, ports());
}

function sweep(local = old, retained: (id: string) => boolean = () => false): Promise<void> {
  return sweepWindowsRunState(local, retained, ports());
}

function outcomes(): readonly unknown[] {
  return events.map(({ extra }) => extra?.outcome);
}

function refusedFor(): readonly unknown[] {
  return refusals.map(({ code }) => code);
}

function launchRefusal(reason: string): string {
  return `stage=launch:reason=run-state-base-${reason}`;
}

async function cleaned(): Promise<boolean | "refused"> {
  try {
    return await cleanOfflineWindowsUndo(dirname(old), false);
  } catch {
    return "refused";
  }
}

function koc(): string {
  return join(profile, "Koc");
}

function ownershipFile(base: string): string {
  const [owner] = readdirSync(base);
  if (owner === undefined) throw new Error("expected an ownership marker");
  return owner;
}

it.each([
  ["abcdefghijklmnopqrst", 15],
  ["abcdefghijklmnopqrst.COMPANYDOMAIN1", 0],
] as const)(
  "fits the full Git init tree for profile %s with a maximum run id",
  async (folder, spare) => {
    const account = win32.join("C:\\Users", folder);
    const start = win32.join(account, "Documents", "Projects", "customer-portal-backend");
    const base = await choose();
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
    expect(protect).toHaveBeenCalledWith(`${base}.new`);
    expect(inspect).toHaveBeenCalledWith(dirname(base), `${base}.new`);
    expect(events).toEqual([
      expect.objectContaining({
        op: "coding-runtime.run-state-base",
        correlationId: runId,
        extra: expect.objectContaining({ outcome: "allocated", passedOverCount: 0 }) as unknown,
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain(basename(base));
  },
);

it("bounds the private snapshot independently of a project on a different drive", async () => {
  const account = String.raw`C:\Users\abcdefghijklmnopqrst`;
  const project = win32.join("D:\\repo", "project".repeat(12));
  const local = win32.join(project, ".keiko", "ui", "oc");
  const short = win32.join(account, "AppData", "Local", "Koc", basename(await choose()));
  expect(win32.parse(local).root).not.toBe(win32.parse(short).root);
  const data = openCodeDataDirectory(openCodeRunRoot(short, runId, true), "standalone");
  expect(openCodeUndoRecordFits(data)).toBe(true);
  expect(win32.relative(project, data)).toBe(win32.normalize(data));
});

it("points the OpenCode launch and the snapshot reader at the same private run", async () => {
  const stateRoot = openCodeRunRoot(await choose(), runId, true);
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

it("falls back without allocating or writing a marker when Local AppData is longer", async () => {
  const localAppData = join(profile, "extra".repeat(22));
  vi.mocked(prepareWindowsRunStateCustody).mockResolvedValue({ localAppData, protect, inspect });
  expect(await choose()).toBe(old);
  expect(outcomes()).toEqual(["longer"]);
  expect(refusals).toEqual([]);
  expect(readdirSync(old)).toEqual([]);
  expect(protect).not.toHaveBeenCalled();
});

it("keeps a shallow launch local without touching the profile", async () => {
  expect(await choose("oc")).toBe("oc");
  expect(prepareWindowsRunStateCustody).not.toHaveBeenCalled();
});

it("keeps the existing notice eligible if the account profile is itself too deep", async () => {
  const deep = join(profile, "u".repeat(35));
  mkdirSync(deep);
  vi.mocked(prepareWindowsRunStateCustody).mockResolvedValue({
    localAppData: deep,
    protect,
    inspect,
  });
  const chosen = await choose();
  const data = openCodeDataDirectory(openCodeRunRoot(chosen, runId, true), "standalone");
  expect(openCodeUndoRecordFits(data)).toBe(false);
});

it("keeps a previous version's run readable even after another run chose the short base", async () => {
  const base = await choose();
  const legacy = openCodeRunRoot(old, "run-12", true);
  mkdirSync(join(legacy, "d", "opencode", "snapshot"), { recursive: true });
  expect(await choose(old, "run-12")).toBe(old);
  expect(await choose()).toBe(base);
  expect(outcomes()).toEqual(["allocated", "reused"]);
  expect(existsSync(join(legacy, "d", "opencode", "snapshot"))).toBe(true);
});

it("keeps the live run and drops the dead one after a crash, by the original run id", async () => {
  await sweep();
  expect(existsSync(koc())).toBe(false);
  const base = await choose();
  const kept = openCodeRunRoot(base, runId, true);
  const lost = openCodeRunRoot(base, "run-2", true);
  mkdirSync(kept);
  mkdirSync(join(lost, "state"), { recursive: true });
  await sweep(old, (id) => id === runId);
  expect(existsSync(kept)).toBe(true);
  expect(existsSync(lost)).toBe(false);
  await sweep();
  expect(existsSync(base)).toBe(false);
  expect(readdirSync(old)).toEqual([]);
  expect(readdirSync(koc())).toEqual([]);
  expect(outcomes()).toEqual(["allocated", "kept", "removed"]);
});

function simulateCollision(base: string): void {
  const owner = ownershipFile(base);
  const other = owner.slice(0, -1) + (owner.endsWith("0") ? "1" : "0");
  renameSync(join(base, owner), join(base, other));
}

it("starts in the ordinary folder and says why when both names belong to someone else", async () => {
  const first = await choose();
  simulateCollision(first);
  const second = await choose();
  simulateCollision(second);
  expect(await choose()).toBe(old);
  expect(refusedFor()).toEqual([launchRefusal("names-taken")]);
  expect(refusals[0]).toMatchObject({ correlationId: runId });
  await sweep();
  expect(readdirSync(koc()).sort()).toEqual([basename(first), basename(second)].sort());
});

it("keeps to the second name even after the first becomes free", async () => {
  const first = await choose();
  simulateCollision(first);
  const foreign = openCodeRunRoot(first, runId, true);
  mkdirSync(foreign);
  const second = await choose();
  expect(second).not.toBe(first);
  expect(basename(second)).toHaveLength(8);
  expect(existsSync(foreign)).toBe(true);
  expect(events.at(-1)?.extra).toMatchObject({ outcome: "allocated", passedOverCount: 1 });
  const line = events.at(-1);
  if (line === undefined) throw new Error("expected an activity line");
  expectActivityLogProof(
    "coding-runtime.run-state-base.emitted-line",
    formatActivityLogProofLine(line),
  );
  rmSync(first, { recursive: true });
  expect(await choose()).toBe(second);
  expect(await cleanOfflineWindowsUndo(dirname(old), false)).toBe(true);
  expect(existsSync(second)).toBe(false);
});

it.each<[string, (base: string) => void, readonly string[]]>([
  [
    "a written ownership file",
    (base): void => {
      writeFileSync(join(base, ownershipFile(base)), "invalid");
    },
    [expect.stringMatching(/^\.owner-/u) as string],
  ],
  [
    "a replacement without ownership",
    (base): void => {
      rmSync(base, { recursive: true });
      mkdirSync(join(base, "run-1"), { recursive: true });
    },
    ["run-1"],
  ],
])("never touches %s and uses the second name", async (_name, change, left) => {
  const base = await choose();
  change(base);
  const second = await choose();
  expect(second).not.toBe(base);
  expect(dirname(second)).toBe(koc());
  expect(await cleaned()).toBe("refused");
  expect(existsSync(second)).toBe(false);
  expect(readdirSync(base)).toEqual(left);
  // The marker stays, so every later cleanup still says that something is left.
  expect(await cleaned()).toBe("refused");
  expect(refusedFor()).toEqual([]);
});

it("does not report run data as removed whose ownership file is gone", async () => {
  const base = await choose();
  mkdirSync(openCodeRunRoot(base, "run-2", true));
  rmSync(join(base, ownershipFile(base)));
  expect(await cleaned()).toBe("refused");
  expect(existsSync(openCodeRunRoot(base, "run-2", true))).toBe(true);
  expect(await cleaned()).toBe("refused");
  expect(outcomes()).toEqual(["allocated"]);
});

it("makes the shared folder private again when the first start stopped before that", async () => {
  protect.mockRejectedValueOnce(new Error("busy"));
  expect(await choose()).toBe(old);
  expect(readdirSync(koc())).toEqual([]);
  protect.mockClear();
  const base = await choose();
  expect(protect.mock.calls).toEqual([[koc()], [`${base}.new`]]);
});

it("does not make a shared folder private again that holds an installation", async () => {
  await choose();
  protect.mockClear();
  const other = join(root, "another".repeat(18), "oc");
  mkdirSync(other, { recursive: true });
  const base = await choose(other);
  expect(protect.mock.calls).toEqual([[`${base}.new`]]);
});

it("says that the folder is in use when Windows keeps refusing its final name", async () => {
  vi.mocked(atomicPublishTreeSwap).mockImplementationOnce(() => {
    throw Object.assign(new Error("PRIVATE_LOCATION"), { code: "EBUSY" });
  });
  expect(await choose()).toBe(old);
  expect(refusedFor()).toEqual([launchRefusal("in-use")]);
  vi.mocked(atomicPublishTreeSwap).mockImplementationOnce(() => {
    throw Object.assign(new Error("PRIVATE_LOCATION"), { code: "EIO" });
  });
  expect(await choose()).toBe(old);
  expect(refusedFor().at(-1)).toBe(launchRefusal("access-unproven"));
  expect(dirname(await choose())).toBe(koc());
});

it("does not call an empty folder under its name remaining data", async () => {
  const base = await choose();
  rmSync(base, { recursive: true });
  mkdirSync(base);
  expect(await cleaned()).toBe(true);
  expect(readdirSync(koc())).toEqual([]);
});

it("ties every line of one command together", async () => {
  await choose();
  vi.mocked(processServerLogSinkFor).mockClear();
  await sweepWindowsRunState(old, () => false, { ...ports(), correlationId: "command-1" });
  expect(events.at(-1)).toMatchObject({ correlationId: "command-1" });
  expect(vi.mocked(prepareWindowsRunStateCustody).mock.lastCall?.[1]).toBe("command-1");
  expect(processServerLogSinkFor).toHaveBeenCalledExactlyOnceWith("command-1");
});

it("makes the folder again when its empty name was left behind", async () => {
  const base = await choose();
  rmSync(base, { recursive: true });
  mkdirSync(base);
  expect(await choose()).toBe(base);
  expect(ownershipFile(base)).toMatch(/^\.owner-/u);
});

it.each(["protect", "inspect"] as const)(
  "makes the folder on the next start after %s stopped the first one",
  async (step) => {
    if (step === "protect")
      protect.mockResolvedValueOnce().mockRejectedValueOnce(new Error("busy"));
    else inspect.mockResolvedValueOnce().mockRejectedValueOnce(new Error("busy"));
    expect(await choose()).toBe(old);
    expect(refusedFor()).toEqual([launchRefusal("access-unproven")]);
    expect(readdirSync(koc())).toEqual([expect.stringMatching(/^[a-z0-9]{8}\.new$/u)]);
    const base = await choose();
    expect(readdirSync(koc())).toEqual([basename(base)]);
    expect(outcomes()).toEqual(["allocated"]);
  },
);

it("removes what a stopped start left behind", async () => {
  protect.mockResolvedValueOnce().mockRejectedValueOnce(new Error("busy"));
  await choose();
  expect(await cleanOfflineWindowsUndo(dirname(old), false)).toBe(true);
  expect(readdirSync(koc())).toEqual([]);
  expect(existsSync(old)).toBe(false);
});

it("finishes a removal that stopped halfway, on the next start and in the offline command", async () => {
  const base = await choose();
  renameSync(base, `${base}.new`);
  expect(await choose()).toBe(base);
  renameSync(base, `${base}.new`);
  expect(await cleanOfflineWindowsUndo(dirname(old), false)).toBe(true);
  expect(readdirSync(koc())).toEqual([]);
});

it("does not clear a half-made folder that holds anything else", async () => {
  const base = await choose();
  renameSync(base, `${base}.new`);
  writeFileSync(join(`${base}.new`, "note.txt"), "KEEP");
  expect(await choose()).toBe(old);
  await expect(sweep()).rejects.toThrow();
  expect(refusedFor()).toEqual([launchRefusal("leftover-files")]);
  expect(existsSync(join(`${base}.new`, "note.txt"))).toBe(true);
});

it("refuses a redirected profile data directory before allocating a run", async () => {
  const foreign = join(root, "foreign");
  mkdirSync(foreign);
  plantDirectoryRedirect(foreign, koc());
  expect(await choose()).toBe(old);
  expect(refusedFor()).toEqual([launchRefusal("not-a-folder")]);
  expect(readdirSync(foreign)).toEqual([]);
});

it("uses and sweeps an existing folder only after its access is proven", async () => {
  const base = await choose();
  const run = openCodeRunRoot(base, "run-2", true);
  mkdirSync(run);
  inspect.mockRejectedValue(new Error("PRIVATE_LOCATION"));
  expect(await choose()).toBe(old);
  await expect(sweep()).rejects.toThrow();
  expect(refusedFor()).toEqual([launchRefusal("access-unproven")]);
  expect(JSON.stringify(refusals)).not.toContain("PRIVATE_LOCATION");
  expect(existsSync(run)).toBe(true);
});

it("keeps a second installation's run out of the first one's sweep", async () => {
  const first = await choose();
  const secondLocal = join(root, "another".repeat(18), "oc");
  mkdirSync(secondLocal, { recursive: true });
  const second = await choose(secondLocal);
  expect(second).not.toBe(first);
  const kept = openCodeRunRoot(second, runId, true);
  mkdirSync(kept);
  await sweep();
  expect(existsSync(first)).toBe(false);
  expect(existsSync(kept)).toBe(true);
});

it("refuses a second local ownership marker", async () => {
  const base = await choose();
  mkdirSync(join(old, `.undo-${"0".repeat(32)}`));
  await expect(sweep()).rejects.toThrow();
  expect(await choose()).toBe(old);
  expect(refusedFor()).toEqual([launchRefusal("ambiguous-marker")]);
  expect(existsSync(base)).toBe(true);
});

it("refuses a marker that is not an empty file", async () => {
  mkdirSync(join(old, `.undo-${"0".repeat(32)}`));
  await expect(sweep()).rejects.toThrow();
  expect(existsSync(koc())).toBe(false);
});

it("keeps a home-folder installation separate even when another start uses its copied marker", async () => {
  const local = join(root, "home", ".keiko", "ui", "oc");
  mkdirSync(local, { recursive: true });
  // A shallow home launch has its ordinary state here. The deep installation must stay separate.
  const homeRun = openCodeRunRoot(local, runId, true);
  mkdirSync(homeRun);
  expect(await choose(local)).toBe(local);
  const first = await choose();
  const other = join(root, "other".repeat(22), "oc");
  cpSync(old, other, { recursive: true });
  await sweep(other);
  expect(existsSync(first)).toBe(true);
  cpSync(old, other, { recursive: true });
  const copied = await choose(other);
  expect([other, first]).not.toContain(copied);
  expect(existsSync(homeRun)).toBe(true);
});

it("does not mistake a restored installation marker for a live Undo session", async () => {
  const base = await choose();
  const before = openCodeRunRoot(base, runId, true);
  mkdirSync(join(before, "snapshot"), { recursive: true });
  const backup = join(root, "backup");
  cpSync(old, backup, { recursive: true });
  rmSync(old, { recursive: true });
  cpSync(backup, old, { recursive: true });
  expect(readdirSync(old)).toEqual([expect.stringMatching(/^\.undo-/u)]);
  await sweep();
  expect(existsSync(before)).toBe(false);
  expect(readdirSync(old)).toEqual([]);
});

it("lets starts and the sweep take turns, also after one of them failed", async () => {
  protect.mockResolvedValueOnce().mockRejectedValueOnce(new Error("busy"));
  const [first, second, , third] = await Promise.all([choose(), choose(), sweep(), choose()]);
  expect(first).toBe(old);
  expect(existsSync(second)).toBe(false);
  expect(readdirSync(koc())).toEqual([basename(third)]);
  expect(outcomes()).toEqual(["allocated", "removed", "allocated"]);
});

it("does not hold a start back whose time is up while another check still waits", async () => {
  let release = (): void => undefined;
  protect.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const slow = choose();
  const limit = new AbortController();
  const waiting = windowsRunStateBase(old, runId, ports(limit.signal));
  limit.abort(new DOMException("late", "TimeoutError"));
  expect(await waiting).toBe(old);
  expect(refusedFor()).toEqual([launchRefusal("access-unproven")]);
  release();
  expect(dirname(await slow)).toBe(koc());
  expect(outcomes()).toEqual(["allocated"]);
});

it("does not call a start the person stopped a failure, but a check that ran out of time", async () => {
  expect(await windowsRunStateBase(old, runId, ports(AbortSignal.abort()))).toBe(old);
  expect(refusals).toEqual([]);
  const late = AbortSignal.abort(new DOMException("late", "TimeoutError"));
  expect(await windowsRunStateBase(old, runId, ports(late))).toBe(old);
  expect(refusedFor()).toEqual([launchRefusal("access-unproven")]);
  expect(readdirSync(old)).toEqual([]);
});

it("names an error of its own by its closed reason only", () => {
  expect(runStateBaseRefusalReason(new Error("C:\\PRIVATE"))).toBe("access-unproven");
});

it("previews and then cleans only the selected offline installation", async () => {
  const base = await choose();
  mkdirSync(openCodeRunRoot(base, runId, true));
  expect(await cleanOfflineWindowsUndo(dirname(old), true)).toBe(true);
  expect(existsSync(base)).toBe(true);
  expect(await cleanOfflineWindowsUndo(dirname(old), false)).toBe(true);
  expect(existsSync(base)).toBe(false);
  expect(existsSync(old)).toBe(false);
  expect(await cleanOfflineWindowsUndo(dirname(old), false)).toBe(false);
  expect(await cleanOfflineWindowsUndo(join(root, "missing"), false)).toBe(false);
});

it("leaves an ordinary run beside the marker when it cleans offline", async () => {
  await choose();
  mkdirSync(join(old, "other"));
  expect(await cleanOfflineWindowsUndo(dirname(old), false)).toBe(true);
  expect(readdirSync(old)).toEqual(["other"]);
});

it("leaves foreign folders and the binding intact for a retry", async () => {
  const base = await choose();
  mkdirSync(join(base, "documents"));
  mkdirSync(join(base, "run-999"));
  await expect(cleanOfflineWindowsUndo(dirname(old), false)).rejects.toThrow();
  expect(existsSync(join(base, "documents"))).toBe(true);
  expect(existsSync(join(base, "run-999"))).toBe(true);
  expect(await choose()).toBe(base);
});
