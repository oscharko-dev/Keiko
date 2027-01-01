import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plantDirectoryRedirect } from "../../../tests/support/symlink-fixture.js";
import { loadServer } from "./lazy-modules.js";
import { defaultUiDataDir } from "./state-paths.js";
import { maintainWindowsUndo, windowsUndoOfOwnFolder } from "./undo-maintenance.js";

vi.mock("./lazy-modules.js", () => ({ loadServer: vi.fn() }));

const clean = vi.fn<(ui: string, dryRun: boolean, correlationId?: string) => Promise<boolean>>();
let root: string;
let ui: string;

beforeEach(() => {
  vi.resetAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-undo-maintenance-")));
  ui = defaultUiDataDir(root);
  mkdirSync(ui, { recursive: true, mode: 0o700 });
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.mocked(loadServer).mockResolvedValue({
    cleanOfflineWindowsUndo: clean,
  } as unknown as Awaited<ReturnType<typeof loadServer>>);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("offline Undo maintenance", () => {
  it.each(["darwin", "linux"] as const)("does nothing on %s", async (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    mkdirSync(join(ui, "oc"));
    expect(await maintainWindowsUndo(root, false)).toBe("none");
    expect(await windowsUndoOfOwnFolder(root, join(root, "own"))).toBe(false);
    expect(loadServer).not.toHaveBeenCalled();
  });

  it("does not load the server for a state without Windows runs", async () => {
    expect(await maintainWindowsUndo(root, false)).toBe("none");
    expect(loadServer).not.toHaveBeenCalled();
  });

  it.each([
    [true, "cleaned"],
    [false, "none"],
  ] as const)("answers a finished cleanup (%s) with %s", async (found, answer) => {
    mkdirSync(join(ui, "oc"), { mode: 0o700 });
    clean.mockResolvedValue(found);
    expect(await maintainWindowsUndo(root, true, "command-1")).toBe(answer);
    expect(clean).toHaveBeenCalledExactlyOnceWith(ui, true, "command-1");
  });

  it("answers a refused cleanup without stopping the command", async () => {
    mkdirSync(join(ui, "oc"), { mode: 0o700 });
    clean.mockRejectedValue(new Error("refused"));
    expect(await maintainWindowsUndo(root, false)).toBe("left");
  });

  it("follows no link and touches no file in the folder's place", async () => {
    const foreign = join(root, "foreign");
    mkdirSync(foreign);
    plantDirectoryRedirect(foreign, join(ui, "oc"));
    expect(await maintainWindowsUndo(root, false)).toBe("left");
    rmSync(join(ui, "oc"), { recursive: true });
    writeFileSync(join(ui, "oc"), "");
    expect(await maintainWindowsUndo(root, false)).toBe("left");
    expect(clean).not.toHaveBeenCalled();
  });
});

describe("Undo data of a data folder the person chose", () => {
  it.each([undefined, "", "relative"])("ignores %j", async (own) => {
    expect(await windowsUndoOfOwnFolder(root, own)).toBe(false);
    expect(clean).not.toHaveBeenCalled();
  });

  it("does not count the installation's own folder twice", async () => {
    expect(await windowsUndoOfOwnFolder(root, ui)).toBe(false);
  });

  it("only looks, and removes nothing", async () => {
    const own = join(root, "own");
    clean.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await windowsUndoOfOwnFolder(root, own, "command-1")).toBe(true);
    expect(await windowsUndoOfOwnFolder(root, own)).toBe(false);
    expect(clean.mock.calls).toEqual([
      [own, true, "command-1"],
      [own, true, undefined],
    ]);
  });
});
