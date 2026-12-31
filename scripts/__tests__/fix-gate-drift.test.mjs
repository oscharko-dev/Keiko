import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  DRIFT_REPAIRS,
  FRESHNESS_CHECKS,
  changedPaths,
  contentDigest,
  formatChanged,
  gitStatus,
  main,
  newlyChanged,
  runChecks,
  runRepairs,
} from "../fix-gate-drift.mjs";

// Quality-gate hardening plan 2026-11-21, P4: one command repairs every drift gate whose expected
// state is derived from the tree, and `verify:generated` fails while any of them is stale. It must
// never record a measurement or a new ratchet entry, which could bless a regression.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("drift repairs", () => {
  it("runs only repository scripts that exist, after the build the generators read", () => {
    expect(DRIFT_REPAIRS.slice(0, 2).map((repair) => repair.script)).toStrictEqual([
      "scripts/check-typescript-toolchain.mjs",
      "scripts/build-packages.mjs",
    ]);
    for (const { script } of DRIFT_REPAIRS) {
      expect(existsSync(join(repoRoot, script))).toBe(true);
    }
  });

  it("runs what `npm run build:packages` runs, in the same order", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    expect(pkg.scripts["build:packages"]).toBe(
      "npm run check:typescript-toolchain && node scripts/build-packages.mjs",
    );
    expect(pkg.scripts["check:typescript-toolchain"]).toBe(
      "node scripts/check-typescript-toolchain.mjs",
    );
  });

  it("regenerates the release lab's driver module registry from its plan list", () => {
    expect(DRIFT_REPAIRS).toContainEqual(
      expect.objectContaining({
        script: "scripts/testing/release-lab/contracts/dispatch-source.mjs",
        args: ["--write"],
      }),
    );
  });

  it("never records a baseline; it only re-derives counts or shrinks a ledger", () => {
    // The one repair that writes a baseline file re-derives the coverage `files` counts and keeps
    // every measured value; it is pinned by its exact arguments. Every other repair that names a
    // baseline or register only prunes it and carries no writing flag.
    const coverage = DRIFT_REPAIRS.filter((repair) => repair.args.includes("--write-baseline"));
    expect(coverage.map((repair) => [repair.script, ...repair.args])).toStrictEqual([
      [
        "scripts/check-package-coverage.mjs",
        "--baseline",
        "docs/qa/package-coverage-baseline.json",
        "--write-baseline",
        "docs/qa/package-coverage-baseline.json",
        "--refresh-source-inventory",
      ],
    ]);
    for (const { script, args } of DRIFT_REPAIRS) {
      expect(args).not.toContain("--save-baseline");
      if (args.includes("--write-baseline")) continue;
      if (!/baseline|register/iu.test([script, ...args].join(" "))) continue;
      expect(args.filter((arg) => arg.startsWith("--prune-"))).toHaveLength(1);
      expect(args.some((arg) => /^--(write|save|fix|update)/u.test(arg))).toBe(false);
    }
  });

  it("checks only repository scripts that exist, and never writes from a check", () => {
    for (const { script, args } of FRESHNESS_CHECKS) {
      expect(existsSync(join(repoRoot, script))).toBe(true);
      expect(args.join(" ")).not.toMatch(/--(write|fix|prune|save|refresh)/u);
    }
  });

  it("is the command behind npm run fix:generated and npm run verify:generated", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    expect(pkg.scripts["fix:generated"]).toBe("node scripts/fix-gate-drift.mjs");
    expect(pkg.scripts["verify:generated"]).toBe("node scripts/fix-gate-drift.mjs --verify");
  });
});

describe("changed-path accounting", () => {
  it("reads modified, added, untracked, renamed and copied paths, skipping each origin", () => {
    expect(
      changedPaths(
        [
          " M docs/a.json",
          "A  b.ts",
          "?? new/c.json",
          "R  moved.md",
          "old.md",
          "C  copy.ts",
          "b.ts",
          "",
        ].join("\0"),
      ),
    ).toStrictEqual(["b.ts", "copy.ts", "docs/a.json", "moved.md", "new/c.json"]);
  });

  // CodeRabbit on #4513: line-based porcelain quotes such names, and the quoted path then read as
  // deleted, so a repair's edit to it went unreported.
  // Windows forbids a tab and a double quote in a file name, and a directory link needs privileges.
  const posixIt = it.skipIf(process.platform === "win32");

  posixIt("reads the names git would quote exactly as they are on disk", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-drift-git-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      for (const name of ["café.json", "tab\tname.json", 'quote".json']) {
        writeFileSync(join(root, name), "{}\n");
      }
      const status = spawnSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
        cwd: root,
        encoding: "utf8",
      });
      const paths = changedPaths(status.stdout);
      expect(paths).toStrictEqual(["café.json", 'quote".json', "tab\tname.json"]);
      for (const path of paths) expect(contentDigest(root, path)).not.toBe("deleted");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  posixIt(
    "digests a symbolic link to a directory by its target instead of failing to read it",
    () => {
      const root = mkdtempSync(join(tmpdir(), "keiko-drift-link-"));
      try {
        mkdirSync(join(root, "target"));
        symlinkSync("target", join(root, "link"), "dir");
        writeFileSync(join(root, "file.json"), "{}\n");
        expect(contentDigest(root, "link")).toMatch(/^link:[0-9a-f]{64}$/u);
        expect(contentDigest(root, "target")).toBe("directory");
        expect(contentDigest(root, "file.json")).toMatch(/^[0-9a-f]{64}$/u);
        expect(contentDigest(root, "absent.json")).toBe("deleted");
        // A path below a file is no deletion: its error is not ENOENT and is passed on.
        expect(() => contentDigest(root, "file.json/inner")).toThrow(/ENOTDIR/u);
        expect(spawnSync("mkfifo", [join(root, "pipe")]).status).toBe(0);
        expect(contentDigest(root, "pipe")).toBe("other");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("attributes to a repair only what it changed, a restored file included", () => {
    const before = new Map([
      ["kept.json", "1"],
      ["restored.json", "2"],
      ["edited.json", "3"],
    ]);
    const after = new Map([
      ["kept.json", "1"],
      ["edited.json", "4"],
      ["new.json", "5"],
    ]);
    expect(newlyChanged(before, after)).toStrictEqual(["edited.json", "new.json", "restored.json"]);
    expect(newlyChanged(before, before)).toStrictEqual([]);
  });
});

describe("runRepairs", () => {
  it("runs every repair, names each failure and reports each repair's changes", () => {
    const x = new Map([["x.json", "1"]]);
    const xy = new Map([
      ["x.json", "1"],
      ["y.json", "2"],
    ]);
    const states = [new Map(), x, x, x, x, xy];
    const lines = [];
    const ran = [];
    const failed = runRepairs({
      repairs: [
        { label: "first", script: "one", args: [] },
        { label: "second", script: "two", args: [] },
        { label: "third", script: "three", args: [] },
      ],
      run: ({ script }) => {
        ran.push(script);
        return script === "two" ? 1 : 0;
      },
      status: () => states.shift() ?? new Map(),
      log: (line) => lines.push(line),
    });

    expect(ran).toStrictEqual(["one", "two", "three"]);
    expect(failed).toStrictEqual(["second"]);
    expect(lines).toStrictEqual([
      "fix-gate-drift: first",
      "fix-gate-drift:   changed x.json",
      "fix-gate-drift: second",
      "fix-gate-drift: third",
      "fix-gate-drift:   changed y.json",
    ]);
  });
});

describe("main", () => {
  // Stands in for git and the repair scripts: each repair writes its file, and git status reports
  // every file in the directory as untracked.
  function checkout(statuses) {
    const root = mkdtempSync(join(tmpdir(), "keiko-drift-main-"));
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, cwd: options.cwd });
      if (command === "git") {
        const files = ["a.json", "b.json"].filter((name) => existsSync(join(root, name)));
        return { status: 0, stdout: files.map((name) => `?? ${name}\0`).join("") };
      }
      const [script] = args;
      writeFileSync(join(root, script), "{}\n");
      return { status: statuses[script] ?? null };
    };
    return { root, calls, spawn };
  }

  const repairs = [
    { label: "first", script: "a.json", args: ["--write"] },
    { label: "second", script: "b.json", args: [] },
  ];

  const ignore = () => undefined;
  // No freshness checks and no formatting: only the repairs above, against the stand-in git.
  const quiet = { argv: [], git: "git", repairs, checks: [], format: () => 0 };

  function capture() {
    const lines = [];
    return { lines, sink: (line) => lines.push(line) };
  }

  it("runs every repair with this Node.js binary and names what each one changed", () => {
    const { root, calls, spawn } = checkout({ "a.json": 0, "b.json": 0 });
    try {
      const log = capture();
      const error = capture();
      expect(main({ ...quiet, root, spawn, log: log.sink, error: error.sink })).toBe(0);
      const node = calls.filter((call) => call.command === process.execPath);
      expect(node.map((call) => call.args)).toEqual([["a.json", "--write"], ["b.json"]]);
      expect(calls.every((call) => call.cwd === root)).toBe(true);
      expect(log.lines).toEqual([
        "fix-gate-drift: first",
        "fix-gate-drift:   changed a.json",
        "fix-gate-drift: second",
        "fix-gate-drift:   changed b.json",
        "fix-gate-drift: PASS — review the changed files, then commit them",
      ]);
      expect(error.lines).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails with every failed repair, a killed one included, and a failed git status", () => {
    const { root, spawn } = checkout({ "a.json": 3 });
    try {
      const log = capture();
      const error = capture();
      expect(main({ ...quiet, root, spawn, log: log.sink, error: error.sink })).toBe(1);
      expect(error.lines).toEqual(["fix-gate-drift: FAIL — first, second"]);
      expect(() => gitStatus(root, "git", () => ({ status: 128, stdout: "" }))).toThrow(
        "git status failed",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifies: names every file the repairs made stale and fails, after running every repair", () => {
    const { root, spawn } = checkout({ "a.json": 0, "b.json": 0 });
    try {
      const log = capture();
      const error = capture();
      const argv = ["--verify"];
      expect(main({ ...quiet, argv, root, spawn, log: log.sink, error: error.sink })).toBe(1);
      expect(log.lines).not.toContain(
        "fix-gate-drift: PASS — review the changed files, then commit them",
      );
      expect(error.lines).toEqual([
        "verify:generated:   stale a.json",
        "verify:generated:   stale b.json",
        "verify:generated: FAIL — 2 file(s) were stale and are now regenerated in the working tree; " +
          "review and commit them (or run npm run fix:generated).",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifies: passes when the repairs change nothing, and fails on a failed freshness check", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-drift-verify-"));
    try {
      const spawn = (command, args) =>
        command === "git" ? { status: 0, stdout: "" } : { status: args[0] === "stale" ? 1 : 0 };
      const argv = ["--verify"];
      const log = capture();
      const error = capture();
      expect(main({ ...quiet, argv, root, spawn, log: log.sink, error: error.sink })).toBe(0);
      expect(log.lines.at(-1)).toBe(
        "verify:generated: PASS — every generated and derived file is current",
      );
      const checks = [{ label: "stale evidence", script: "stale", args: [] }];
      const failing = capture();
      expect(main({ ...quiet, argv, checks, root, spawn, log: ignore, error: failing.sink })).toBe(
        1,
      );
      expect(failing.lines).toEqual(["fix-gate-drift: FAIL — check stale evidence"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("formats exactly the files the repairs changed and fails when formatting fails", () => {
    const { root, spawn } = checkout({ "a.json": 0, "b.json": 0 });
    try {
      const formatted = [];
      const format = ({ paths }) => {
        formatted.push(...paths);
        return 2;
      };
      const error = capture();
      expect(main({ ...quiet, format, root, spawn, log: ignore, error: error.sink })).toBe(1);
      expect(formatted).toEqual(["a.json", "b.json"]);
      expect(error.lines).toEqual(["fix-gate-drift: FAIL — formatting the regenerated files"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("runChecks and formatChanged", () => {
  it("runs every check, even after one fails, and names the failures", () => {
    const ran = [];
    const lines = [];
    const failed = runChecks({
      checks: [
        { label: "one", script: "1", args: [] },
        { label: "two", script: "2", args: [] },
      ],
      run: ({ script }) => {
        ran.push(script);
        return script === "1" ? 1 : 0;
      },
      log: (line) => lines.push(line),
    });
    expect(ran).toEqual(["1", "2"]);
    expect(failed).toEqual(["one"]);
    expect(lines).toEqual(["fix-gate-drift: check one", "fix-gate-drift: check two"]);
  });

  it("runs Prettier only on changed files that still exist", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-drift-format-"));
    try {
      writeFileSync(join(root, "kept.json"), "{}\n");
      const calls = [];
      const spawn = (command, args, options) => {
        calls.push({ command, args, cwd: options.cwd });
        return { status: 0 };
      };
      expect(formatChanged({ root, paths: ["gone.json"], spawn })).toBe(0);
      expect(calls).toEqual([]);
      expect(formatChanged({ root, paths: ["gone.json", "kept.json"], spawn })).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0].command).toBe(process.execPath);
      expect(calls[0].args[0]).toMatch(/prettier[\\/]bin[\\/]prettier\.cjs$/u);
      expect(calls[0].args.slice(1)).toEqual([
        "--write",
        "--ignore-unknown",
        "--log-level",
        "warn",
        "kept.json",
      ]);
      expect(calls[0].cwd).toBe(root);
      expect(formatChanged({ root, paths: ["kept.json"], spawn: () => ({ status: null }) })).toBe(
        1,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
