// An empty KEIKO_STATE_DIR names no folder. Read as one, it is the start folder itself, and `repair`
// and `uninstall` would then work on the person's own files there.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runRepairCli } from "./repair.js";
import { resolveStateDir } from "./state-paths.js";
import { runUninstallCli } from "./uninstall.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-empty-state-"));
  roots.push(root);
  return root;
}

// A folder of the person's own that happens to hold files under Keiko's names.
function ownFolder(): string {
  const folder = makeRoot();
  chmodSync(folder, 0o755);
  writeFileSync(join(folder, "notes.txt"), "mine");
  writeFileSync(join(folder, "ui.pid"), "999999999");
  writeFileSync(join(folder, "ui.log"), "my own log");
  mkdirSync(join(folder, "ui"));
  writeFileSync(join(folder, "ui", "mine.txt"), "x");
  return folder;
}

const quiet = { out: (): void => undefined, err: (): void => undefined };

describe("an empty KEIKO_STATE_DIR", () => {
  it("names the default folder", () => {
    const start = makeRoot();

    expect(resolveStateDir(start, { KEIKO_STATE_DIR: "" })).toBe(join(start, ".keiko"));
  });

  it("leaves the start folder's own files alone during repair", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const folder = ownFolder();

    await runRepairCli([], quiet, { KEIKO_STATE_DIR: "" }, { cwd: folder, homedir: makeRoot });

    expect(statSync(folder).mode & 0o777).toBe(0o755);
    expect(existsSync(join(folder, "ui.pid"))).toBe(true);
  });

  it("leaves the start folder's own files alone during uninstall", async () => {
    const folder = ownFolder();
    const home = makeRoot();

    await runUninstallCli([], quiet, { KEIKO_STATE_DIR: "" }, { cwd: folder, homedir: () => home });

    expect(existsSync(join(folder, "ui.log"))).toBe(true);
    expect(existsSync(join(folder, "ui.pid"))).toBe(true);
  });
});
