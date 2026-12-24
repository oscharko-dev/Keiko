import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keepInstalledRecord } from "./installedRecord.js";

const RECORD = "node_modules/.package-lock.json";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, path: string, content = "x"): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const writtenAt = (root: string): bigint => lstatSync(join(root, RECORD), { bigint: true }).mtimeNs;

const changedAt = (root: string, path: string): bigint =>
  lstatSync(join(root, path), { bigint: true }).ctimeNs;

// The file system's clock is coarse: a change is only visibly later than the record once the clock
// has moved on, so it moves first and the change then happens at a later instant.
function writeAfterTheRecord(root: string, path: string): void {
  do write(root, "clock");
  while (changedAt(root, "clock") <= writtenAt(root));
  write(root, path, "changed");
}

// npm writes its record last, after every package.
function installed(recorded: readonly string[], files: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-record-"));
  roots.push(root);
  for (const file of files) write(root, file);
  const packages: Record<string, object> = { "": {} };
  for (const location of recorded) packages[location] = {};
  write(root, RECORD, JSON.stringify({ packages }));
  return root;
}

const PLAIN = ["node_modules/a", "node_modules/@s/b", "node_modules/a/node_modules/c"];
const PLAIN_FILES = [
  "node_modules/a/index.js",
  "node_modules/a/lib/deep.js",
  "node_modules/@s/b/index.js",
  "node_modules/a/node_modules/c/index.js",
  "node_modules/.bin/a",
];
const MEMBER = ["node_modules/a", "packages/m/node_modules/c"];
const MEMBER_FILES = ["node_modules/a/index.js", "packages/m/node_modules/c/index.js"];

const report = vi.fn<(error: unknown) => void>();
const keep = (root: string): ReturnType<typeof keepInstalledRecord> =>
  keepInstalledRecord(root, report);

function expectLeftAsItWas(root: string): void {
  const before = writtenAt(root);
  expect(keep(root)?.kept).toBe(false);
  expect(writtenAt(root)).toBe(before);
}

describe("keepInstalledRecord", () => {
  it.each([
    "node_modules/.vite/results.json",
    "node_modules/.vitest-cache/results.json",
    "node_modules/.cache/results.json",
    "node_modules/.bin/b",
    "node_modules/a/node_modules/.cache/results.json",
  ])("renews the record's time after %s was written, which is no package", (path) => {
    const root = installed(PLAIN, PLAIN_FILES);
    writeAfterTheRecord(root, path);
    const folder = path.slice(0, path.lastIndexOf("node_modules/") + "node_modules".length);
    const folderTime = lstatSync(join(root, folder), { bigint: true }).mtimeNs;
    const before = writtenAt(root);

    expect(keep(root)?.kept).toBe(true);
    expect(writtenAt(root)).toBeGreaterThan(before);
    expect(writtenAt(root)).toBeGreaterThanOrEqual(folderTime);
  });

  // `resolve`, for one, ships `node_modules` folders as test fixtures.
  it("reads a folder named node_modules deep inside a package as its content", () => {
    const fixture = "node_modules/a/test/shadowed/node_modules/util/index.js";
    const root = installed(PLAIN, [...PLAIN_FILES, fixture]);
    writeAfterTheRecord(root, "node_modules/.vite/results.json");

    expect(keep(root)?.kept).toBe(true);
  });

  it("leaves the record as it is when such a fixture was written", () => {
    const fixture = "node_modules/a/test/shadowed/node_modules/util/index.js";
    const root = installed(PLAIN, [...PLAIN_FILES, fixture]);
    writeAfterTheRecord(root, fixture);

    expectLeftAsItWas(root);
  });

  it.each([
    ["a package file was written", "node_modules/a/lib/deep.js"],
    ["a file was added inside a package", "node_modules/@s/b/extra.js"],
    ["a nested package file was written", "node_modules/a/node_modules/c/index.js"],
    ["a package wrote into a dot folder of its own", "node_modules/a/.cache/results.json"],
    ["a package was added", "node_modules/planted/index.js"],
    ["a package was added inside a scope", "node_modules/@s/p/index.js"],
  ])("leaves the record as it is when %s", (_case, path) => {
    const root = installed(PLAIN, PLAIN_FILES);
    writeAfterTheRecord(root, path);

    expectLeftAsItWas(root);
  });

  it("leaves the record as it is when a package was removed", () => {
    const root = installed(PLAIN, PLAIN_FILES);
    rmSync(join(root, "node_modules/@s/b"), { recursive: true });

    expectLeftAsItWas(root);
  });

  // npm compares the record with a member's own folder too, which any new source file changes.
  it("renews the record's time beyond a member folder that was written in", () => {
    const root = installed(
      ["node_modules/a", "packages/m"],
      ["node_modules/a/index.js", "packages/m/package.json"],
    );
    writeAfterTheRecord(root, "packages/m/coverage/summary.json");
    const memberTime = lstatSync(join(root, "packages/m"), { bigint: true }).mtimeNs;

    expect(keep(root)?.kept).toBe(true);
    expect(writtenAt(root)).toBeGreaterThanOrEqual(memberTime);
  });

  it("leaves the record as it is when a member holds a package the record does not name", () => {
    const root = installed(
      ["node_modules/a", "packages/m"],
      ["node_modules/a/index.js", "packages/m/package.json"],
    );
    write(root, "packages/m/node_modules/planted/index.js");

    expectLeftAsItWas(root);
  });

  it("never follows a record that is a link", () => {
    const root = installed(PLAIN, PLAIN_FILES);
    const outside = installed(PLAIN, PLAIN_FILES);
    const before = writtenAt(outside);
    rmSync(join(root, RECORD));
    symlinkSync(join(outside, RECORD), join(root, RECORD), "file");

    expect(keep(root)?.kept).toBe(false);
    expect(writtenAt(outside)).toBe(before);
  });

  it("leaves a record that is too large to read as it is", () => {
    const root = installed(PLAIN, PLAIN_FILES);
    truncateSync(join(root, RECORD), 64 * 1_048_576 + 1);

    expectLeftAsItWas(root);
  });

  it("reads a workspace member's own packages too", () => {
    const root = installed(MEMBER, MEMBER_FILES);
    writeAfterTheRecord(root, "packages/m/node_modules/.vite/results.json");

    expect(keep(root)?.kept).toBe(true);
  });

  it("leaves the record as it is when a member's package was written", () => {
    const root = installed(MEMBER, MEMBER_FILES);
    writeAfterTheRecord(root, "packages/m/node_modules/c/index.js");

    expectLeftAsItWas(root);
  });

  it("never touches a record reached through a linked node_modules", () => {
    const root = installed(PLAIN, PLAIN_FILES);
    const outside = installed(PLAIN, PLAIN_FILES);
    const before = writtenAt(outside);
    renameSync(join(root, "node_modules"), join(root, "old_modules"));
    symlinkSync(join(outside, "node_modules"), join(root, "node_modules"), "junction");

    expect(keep(root)?.kept).toBe(false);
    expect(writtenAt(outside)).toBe(before);
  });

  it.each([
    ["a location outside the root", "../x/node_modules/c"],
    ["an absolute location", "/x/node_modules/c"],
  ])("leaves a record with %s as it is", (_case, location) => {
    expectLeftAsItWas(installed(["node_modules/a", location], ["node_modules/a/index.js"]));
  });

  it.each(["null", "{}", '{"packages":1}'])("leaves the record %s as it is", (text) => {
    const root = installed([], []);
    write(root, RECORD, text);

    expectLeftAsItWas(root);
  });

  it("reports a record it cannot read and leaves it as it is", () => {
    report.mockClear();
    const root = installed([], []);
    write(root, RECORD, "not json");

    expectLeftAsItWas(root);
    expect(report).toHaveBeenCalledWith(expect.any(SyntaxError));
  });

  // A workspace member that was removed is an ordinary change, not a failure.
  it("leaves the record of a removed member as it is without reporting", () => {
    report.mockClear();
    const root = installed(
      ["node_modules/a", "packages/gone/node_modules/c"],
      ["node_modules/a/index.js"],
    );

    expectLeftAsItWas(root);
    expect(report).not.toHaveBeenCalled();
  });

  // Many cycles: a time given back even a fraction early shows as a tree written after its record.
  it("gives the record its own time back when the install did not complete", () => {
    const root = installed(PLAIN, PLAIN_FILES);
    writeAfterTheRecord(root, "node_modules/.vite/results.json");
    const before = writtenAt(root);

    for (let cycle = 0; cycle < 300; cycle += 1) {
      const given = writtenAt(root);
      const record = keep(root);
      expect(record?.kept).toBe(true);
      record?.settle(false);
      expect(writtenAt(root)).toBeGreaterThanOrEqual(given);
    }
    // Some microseconds per cycle at most.
    expect(writtenAt(root) - before).toBeLessThan(300n * 5_000n);
  });

  it("leaves the renewed time when the install completed", () => {
    const root = installed(PLAIN, PLAIN_FILES);
    writeAfterTheRecord(root, "node_modules/.vite/results.json");
    const before = writtenAt(root);

    keep(root)?.settle(true);

    expect(writtenAt(root)).toBeGreaterThan(before);
  });

  it("leaves a record that npm wrote since as npm wrote it", () => {
    const root = installed(PLAIN, PLAIN_FILES);
    writeAfterTheRecord(root, "node_modules/.vite/results.json");
    const record = keep(root);
    const rewritten = new Date("2010-01-01T00:00:00Z");
    utimesSync(join(root, RECORD), rewritten, rewritten);

    record?.settle(false);

    expect(lstatSync(join(root, RECORD)).mtimeMs).toBe(rewritten.getTime());
  });

  it("has nothing to keep without a record", () => {
    const root = installed([], []);
    rmSync(join(root, RECORD));

    expect(keep(root)).toBeUndefined();
    expect(keep(join(root, "no-such-folder"))).toBeUndefined();
  });
});
