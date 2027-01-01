// These fixtures pin the inventory verdict when the launcher state reader throws.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent, SecurityLogSink } from "@oscharko-dev/keiko-security";
import {
  collectInstallInventory,
  defaultInstallInventoryContext,
  type InstallInventory,
} from "./install-inventory.js";
import { runRepairCli } from "./repair.js";
import { runLauncherCli } from "./launcher.js";
import { makeCapturedIo } from "./test-support/cli-io.js";

const reader = vi.hoisted(() => ({ accessDenied: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      if (reader.accessDenied && String(args[0]).endsWith("launcher-state.json")) {
        throw Object.assign(new Error("EACCES: launcher records"), { code: "EACCES" });
      }
      return actual.openSync(...args);
    },
  };
});

const tempRoots: string[] = [];

afterEach(() => {
  reader.accessDenied = false;
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function inventoryWithStateFolder(raw: string): { cwd: string; inventory: InstallInventory } {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "keiko-inventory-launcher-")));
  tempRoots.push(cwd);
  mkdirSync(join(cwd, ".keiko"));
  writeFileSync(join(cwd, ".keiko", "launcher-state.json"), raw);
  const inventory = collectInstallInventory(
    defaultInstallInventoryContext({
      cwd,
      env: { PATH: "" },
      argv: [process.execPath],
      home: cwd,
      nodeVersion: "v26.13.1",
      runningVersion: "1.7.2",
    }),
  );
  return { cwd, inventory };
}

describe("launcher records when the reader throws", () => {
  it("reports unreadable records in doctor and repair and preserves the records", async () => {
    const raw = '{"version":1,"entries":[]}';
    reader.accessDenied = true;
    const { cwd, inventory } = inventoryWithStateFolder(raw);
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
    expect(inventory.entries[0]?.recommendation).toContain("Run `keiko repair --dry-run`");
    const out: string[] = [];
    const events: SecurityLogEvent[] = [];
    expect(
      await runRepairCli(
        ["--dry-run"],
        { out: (line) => void out.push(line), err: () => undefined },
        {},
        {
          cwd,
          homedir: () => cwd,
          argv: [process.execPath, "keiko"],
          securityLogSinkFactory: (): SecurityLogSink => ({
            write(event): void {
              events.push(event);
            },
          }),
        },
      ),
    ).toBe(1);
    expect(out.join("")).toContain("[action] Launcher records:");
    expect(events.filter(({ op }) => op === "cli.repair.records")).toMatchObject([
      {
        op: "cli.repair.records",
        errorKind: "permission-denied",
        extra: { records: "launcher-records", outcome: "unreadable" },
      },
    ]);
    reader.accessDenied = false;
    expect(readFileSync(join(cwd, ".keiko", "launcher-state.json"), "utf8")).toBe(raw);
  });

  it("reports records that are not JSON as damaged, never a crash", () => {
    const { inventory } = inventoryWithStateFolder("{ incomplete");
    expect(inventory.entries).toEqual([
      expect.objectContaining({ kind: "launcher-record", reason: "launcher-state-damaged" }),
    ]);
    expect(inventory.readFailures).toEqual([
      { step: "launcher-state", errorKind: "validation-failed" },
    ]);
  });

  it("reports unreadable launcher status and keeps the original records", async () => {
    const raw = '{"version":1,"entries":[]}';
    const { cwd } = inventoryWithStateFolder(raw);
    reader.accessDenied = true;
    const io = makeCapturedIo();
    expect(await runLauncherCli(["status"], io.io, {}, { cwd, homedir: () => cwd })).toBe(1);
    expect(io.err()).toContain(
      "launcher-state.json or a recorded shortcut could not be read safely",
    );
    expect(io.out()).not.toContain("no shortcuts recorded");
    reader.accessDenied = false;
    expect(readFileSync(join(cwd, ".keiko", "launcher-state.json"), "utf8")).toBe(raw);
  });

  it("counts no failed read for records that were read but are not usable", () => {
    const { inventory } = inventoryWithStateFolder('{"version":7,"entries":[]}');
    expect(inventory.entries).toEqual([
      expect.objectContaining({ kind: "launcher-record", reason: "launcher-state-damaged" }),
    ]);
    expect(inventory.readFailures).toEqual([]);
  });
});
