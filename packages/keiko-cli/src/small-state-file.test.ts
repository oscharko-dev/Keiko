import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type * as NodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSmallStateFile } from "./small-state-file.js";

// Runs a writer between the look at the path and its opening, as a concurrent rename does.
let beforeOpen: (() => void) | undefined;
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>): number => {
      beforeOpen?.();
      return fs.openSync(...args);
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  beforeOpen = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function stateFile(): { readonly path: string; readonly replace: () => void } {
  const root = mkdtempSync(join(tmpdir(), "keiko-small-state-"));
  roots.push(root);
  const path = join(root, "state.json");
  writeFileSync(path, "old", "utf8");
  const replace = (): void => {
    // The old file stays alive under another name, so the new one cannot take its number.
    renameSync(path, join(root, `previous-${String(Math.random())}`));
    writeFileSync(path, "new", "utf8");
  };
  return { path, replace };
}

describe("readSmallStateFile", () => {
  it("reads again when a writer replaced the file under it", () => {
    const { path, replace } = stateFile();
    let replaced = 0;
    beforeOpen = (): void => {
      if (replaced++ === 0) replace();
    };

    expect(readSmallStateFile(path)).toBe("new");
    expect(replaced).toBe(2);
  });

  it("gives up after three reads of a file that keeps changing", () => {
    const { path, replace } = stateFile();
    let reads = 0;
    beforeOpen = (): void => {
      reads += 1;
      replace();
    };

    expect(() => readSmallStateFile(path)).toThrow("identity changed");
    expect(reads).toBe(3);
  });
});
