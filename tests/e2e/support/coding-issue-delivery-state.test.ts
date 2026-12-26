import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  initializeProviderState,
  readState,
  recordLocalGitFailure,
  updateRecords,
  writeHeadRef,
} from "../servers/coding-issue-delivery-transport.mjs";
import { deliveryModeFile } from "./coding-issue-delivery.js";

const interception = vi.hoisted(() => ({ afterWrite: undefined as (() => void) | undefined }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>): void => {
      fs.writeFileSync(...args);
      const callback = interception.afterWrite;
      interception.afterWrite = undefined;
      callback?.();
    },
  };
});

const directories: string[] = [];
afterEach(() => {
  interception.afterWrite = undefined;
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function initializedStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "keiko-delivery-state-"));
  directories.push(dir);
  initializeProviderState(dir);
  return dir;
}

describe("delivery provider fixture state", () => {
  it("publishes complete snapshots when another writer finishes before the first rename", () => {
    const dir = initializedStateDir();
    const initial = readState(dir);
    interception.afterWrite = (): void => {
      expect(readState(dir)).toEqual(initial);
      writeHeadRef(dir, "inner");
      expect(readState(dir).headRef).toBe("inner");
    };
    expect(() => {
      writeHeadRef(dir, "outer-longer-ref");
    }).not.toThrow();
    expect(readState(dir)).toEqual({ ...initial, headRef: "outer-longer-ref" });
  });

  // Each writer below is a wrapped git process that has read its state and not yet replaced it when
  // the e2e server selects the next run's branch and the spec changes the mode.
  it.each([
    [
      "a failed local git call",
      (dir: string): void => {
        recordLocalGitFailure(dir, "rev-parse", 128);
      },
    ],
    [
      "a counted push",
      (dir: string): void => {
        updateRecords(dir, (records) => ({ pushes: records.pushes + 1 }));
      },
    ],
  ])("keeps the selected branch and mode set during %s", (_name, write) => {
    const dir = initializedStateDir();
    writeHeadRef(dir, "previous-run");
    interception.afterWrite = (): void => {
      writeHeadRef(dir, "current-run");
      deliveryModeFile.write(dir, "push-response-loss");
    };
    write(dir);
    expect(readState(dir)).toMatchObject({ headRef: "current-run", mode: "push-response-loss" });
  });

  it("keeps the provider's counters when local git fails while a push is counted", () => {
    const dir = initializedStateDir();
    interception.afterWrite = (): void => {
      updateRecords(dir, (records) => ({ pushes: records.pushes + 1 }));
    };
    recordLocalGitFailure(dir, "rev-parse", null);
    expect(readState(dir).pushes).toBe(1);
  });
});
