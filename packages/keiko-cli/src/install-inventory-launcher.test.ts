// `loadState` is best-effort by contract and never throws today; the inventory still turns a
// throwing reader into a finding instead of a crash. This file pins that fallback.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectInstallInventory,
  defaultInstallInventoryContext,
  type InstallInventory,
} from "./install-inventory.js";

const reader = vi.hoisted(() => ({ error: new Error("unset") }));

vi.mock("./launcher-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./launcher-state.js")>()),
  loadState: (): never => {
    throw reader.error;
  },
}));

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function inventoryWithStateFolder(): InstallInventory {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "keiko-inventory-launcher-")));
  tempRoots.push(cwd);
  mkdirSync(join(cwd, ".keiko"));
  return collectInstallInventory(
    defaultInstallInventoryContext({
      cwd,
      env: { PATH: "" },
      argv: [process.execPath],
      home: cwd,
      nodeVersion: "v26.13.1",
      runningVersion: "1.7.2",
    }),
  );
}

describe("launcher records when the reader throws", () => {
  it("reports records it may not read as unreadable, with the closed read failure", () => {
    reader.error = Object.assign(new Error("EACCES: /home/dev/.keiko"), { code: "EACCES" });
    const inventory = inventoryWithStateFolder();
    expect(inventory.entries).toEqual([
      expect.objectContaining({
        kind: "launcher-record",
        reason: "launcher-state-unreadable",
        status: "ambiguous",
      }),
    ]);
    expect(inventory.readFailures).toEqual([
      { step: "launcher-state", errorKind: "permission-denied" },
    ]);
  });

  it("reports records that are not JSON as damaged, never a crash", () => {
    reader.error = new SyntaxError("Unexpected token");
    const inventory = inventoryWithStateFolder();
    expect(inventory.entries).toEqual([
      expect.objectContaining({ kind: "launcher-record", reason: "launcher-state-damaged" }),
    ]);
    expect(inventory.readFailures).toEqual([
      { step: "launcher-state", errorKind: "validation-failed" },
    ]);
  });
});
