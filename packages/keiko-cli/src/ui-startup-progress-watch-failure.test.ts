// A long data upgrade must run even when the start cannot sign for it while it runs.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DataUpgradeWatchInput } from "./data-upgrade-watch.js";
import {
  duringDataUpgrade,
  setStoredDataObserver,
} from "@oscharko-dev/keiko-security/data-upgrade-notice";
import {
  beginUiStartupProgress,
  readUiStartupSign,
  UI_STARTUP_MAX_HORIZON_MS,
} from "./ui-startup-progress.js";

const watchDataUpgrade = vi.hoisted(() =>
  vi.fn<(input: DataUpgradeWatchInput, failed: () => void) => () => void>(),
);
vi.mock("./data-upgrade-watch.js", () => ({ watchDataUpgrade }));

const LAUNCH_ID = "ab".repeat(16);
let stateDir: string;
let failures: string[];

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "keiko-startup-watch-"));
  failures = [];
  watchDataUpgrade.mockReset();
});

afterEach(() => {
  setStoredDataObserver(undefined);
  rmSync(stateDir, { recursive: true, force: true });
});

function begin(launchId = LAUNCH_ID): ReturnType<typeof beginUiStartupProgress> {
  return beginUiStartupProgress(stateDir, launchId, {
    recordFailure: (failure) => failures.push(failure),
    registerLoadHook: () => (): void => undefined,
  });
}

describe("a data upgrade nobody can watch", () => {
  it("goes on when the watch cannot start, and names the failure once", () => {
    watchDataUpgrade.mockImplementation(() => {
      throw new Error("no worker thread");
    });
    const progress = begin();

    setStoredDataObserver(progress.watch);
    const upgrade = vi.fn(() => "upgraded");

    expect(duringDataUpgrade(upgrade)).toBe("upgraded");

    expect(upgrade).toHaveBeenCalledOnce();
    expect(failures).toEqual(["write-failed"]);
    // The start signed for the longest wait before it tried to watch, so its launcher still waits.
    expect(readUiStartupSign(stateDir, LAUNCH_ID)?.horizonMs).toBe(UI_STARTUP_MAX_HORIZON_MS);
    progress.stop();
  });

  it("names a watch that fails while the upgrade runs", () => {
    const ended = vi.fn();
    watchDataUpgrade.mockImplementation((_input, failed) => {
      failed();
      return ended;
    });
    const progress = begin();

    progress.watch("upgrade")();

    expect(failures).toEqual(["write-failed"]);
    expect(ended).toHaveBeenCalledOnce();
    progress.stop();
  });

  it("starts no watch without a launcher that waits, or once the start is over", () => {
    begin("not-a-launch-id").watch("upgrade")();
    const progress = begin();
    progress.stop();
    progress.watch("check")();

    expect(watchDataUpgrade).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
  });
});
