import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cliControlStateConflictsWithTarget, cliDirectoryIsWithin } from "./cli-control-state.js";

const aliases = vi.hoisted(() => new Map<string, string>());
const refused = vi.hoisted(() => new Map<string, string>());
const roots: string[] = [];

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    statSync: (path: unknown, ...args: unknown[]): unknown => {
      const code = typeof path === "string" ? refused.get(path) : undefined;
      if (code !== undefined) throw Object.assign(new Error(`stat refused: ${code}`), { code });
      const resolved = typeof path === "string" ? (aliases.get(path) ?? path) : path;
      return Reflect.apply(fs.statSync, fs, [resolved, ...args]);
    },
  };
});

afterEach(() => {
  aliases.clear();
  refused.clear();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

it("refuses physical overlap when filesystem aliases have distinct canonical paths", () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "keiko-control-alias-"));
  roots.push(root);
  const target = join(root, "first-spelling");
  const alias = join(root, "second-spelling");
  mkdirSync(target);
  mkdirSync(alias);
  // A bind-mounted or firmlinked directory can keep its own realpath spelling.
  aliases.set(alias, target);
  expect(realpathSync.native(alias)).not.toBe(realpathSync.native(target));
  expect(statSync(alias).ino).toBe(statSync(target).ino);
  expect(statSync(alias).dev).toBe(statSync(target).dev);

  const control = join(target, "control");
  const unrelated = join(root, "outside", "control");
  expect(cliControlStateConflictsWithTarget(control, alias)).toBe(true);
  expect(cliControlStateConflictsWithTarget(alias, control)).toBe(true);
  expect(cliControlStateConflictsWithTarget(unrelated, alias)).toBe(false);

  const alternateControl = join(alias, "control");
  expect(cliControlStateConflictsWithTarget(control, alternateControl)).toBe(true);
  expect(cliControlStateConflictsWithTarget(join(control, "nested"), alternateControl)).toBe(true);
  expect(cliControlStateConflictsWithTarget(control, join(alias, "other"))).toBe(false);
});

it("compares the parents of a candidate beneath a folder it may not search", () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "keiko-control-refused-"));
  roots.push(root);
  const candidate = join(root, "locked", "control");

  refused.set(candidate, "EACCES");
  expect(cliDirectoryIsWithin(candidate, root)).toBe(true);

  refused.set(candidate, "EPERM");
  expect(() => cliDirectoryIsWithin(candidate, root)).toThrow("stat refused: EPERM");
});
