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
import { join, parse } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";
import { claimOutputDirectory, parseArgs } from "../testing/release-lab/prepare-artifact.mjs";
import {
  splitArgs,
  releaseLabExitCode,
  journeyReport,
  collectResults,
} from "../testing/release-lab/run.mjs";
import { hostCommand } from "../testing/release-lab/windows-command.mjs";

// On Windows the lab runs npm.cmd and npx.cmd through cmd.exe, which receives the arguments joined
// with spaces. Each argument is quoted, and a value a quoted cmd.exe argument cannot carry
// literally is refused before any command runs (#4857).
describe("release lab commands", () => {
  it("passes arguments unchanged and without a shell outside Windows", () => {
    expect(hostCommand("npx", ["--grep", "@smoke uf-4757"], "darwin")).toEqual({
      command: "npx",
      args: ["--grep", "@smoke uf-4757"],
      shell: false,
    });
  });

  it("quotes every argument for cmd.exe, so spaces and & stay inside one argument", () => {
    expect(
      hostCommand(
        "npm",
        ["install", "C:\\Users\\Jane Doe\\a&b.tgz", "--grep", "@smoke uf-4757"],
        "win32",
      ),
    ).toEqual({
      command: "npm",
      args: ['"install"', '"C:\\Users\\Jane Doe\\a&b.tgz"', '"--grep"', '"@smoke uf-4757"'],
      shell: true,
    });
  });

  it("refuses an argument a quoted cmd.exe argument cannot carry", () => {
    for (const value of ['a"b', "a%PATH%", "a!b", "a^b", "a\nb", "a\0b"]) {
      expect(() => hostCommand("npm", [value], "win32")).toThrow(/must not contain/u);
    }
  });

  it("keeps a spaced grep and refuses one cmd.exe cannot carry only on Windows", () => {
    expect(splitArgs(["--grep", "@smoke uf-4757"], "win32").run.grep).toBe("@smoke uf-4757");
    expect(() => splitArgs(["--grep", "a%PATH%"], "win32")).toThrow(/--grep must not contain/u);
    expect(splitArgs(["--grep", "^uf-4757"], "darwin").run.grep).toBe("^uf-4757");
  });

  it("refuses an existing tarball whose path cmd.exe cannot carry", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-release-lab-args-"));
    try {
      const plain = join(dir, "keiko & co.tgz");
      const hostile = join(dir, "keiko%PATH%.tgz");
      writeFileSync(plain, "");
      writeFileSync(hostile, "");
      const out = join(dir, "out");
      expect(parseArgs(["--from", "tarball", plain, "--out", out], "win32").source).toBe(plain);
      expect(() => parseArgs(["--from", "tarball", hostile, "--out", out], "win32")).toThrow(
        /tarball path must not contain/u,
      );
      expect(parseArgs(["--from", "tarball", hostile, "--out", out], "linux").source).toBe(hostile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a filesystem root and the working directory or its parents even with a valid claim", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-release-lab-cwd-"));
    try {
      claimOutputDirectory(dir);
      const cwd = join(dir, "run");
      claimOutputDirectory(cwd);
      const script = fileURLToPath(
        new URL("../testing/release-lab/prepare-artifact.mjs", import.meta.url),
      );
      for (const target of [parse(dir).root, ".", cwd, ".."]) {
        // Even a broken guard cannot remove files or run an install in this child.
        const result = spawnSync(
          process.execPath,
          ["--permission", "--allow-fs-read=*", script, "--out", target],
          { cwd, encoding: "utf8" },
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          "refusing a filesystem root, working directory or its parent",
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a link to a claimed output directory and preserves the original files", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-release-lab-link-"));
    try {
      const out = join(dir, "out");
      claimOutputDirectory(out);
      const witness = join(out, "partial.tgz");
      writeFileSync(witness, "");
      const link = join(dir, "alias");
      symlinkSync(out, link, "junction");
      expect(() => claimOutputDirectory(link)).toThrow(/symbolic link/u);
      expect(existsSync(witness)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Creating a file symlink on Windows can require elevation. Directory junctions above do not.
  it.skipIf(process.platform === "win32")("refuses a borrowed ownership marker", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-release-lab-marker-"));
    try {
      const out = join(dir, "owned");
      claimOutputDirectory(out);
      const foreign = join(dir, "foreign");
      mkdirSync(foreign);
      const marker = ".keiko-release-lab-output";
      symlinkSync(join(out, marker), join(foreign, marker));
      expect(() => claimOutputDirectory(foreign)).toThrow(/not claimed by this release lab/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces only an output directory the lab claimed, also after a failed run", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-release-lab-out-"));
    try {
      const foreign = join(dir, "foreign");
      mkdirSync(foreign);
      // A file of the same name as the lab's result does not make a directory the lab's.
      writeFileSync(join(foreign, "artifact.json"), "{}");
      expect(() => claimOutputDirectory(foreign)).toThrow(/not claimed by this release lab/u);
      expect(existsSync(join(foreign, "artifact.json"))).toBe(true);

      const out = join(dir, "out");
      claimOutputDirectory(out);
      // A run that stopped before writing artifact.json leaves a claimed directory behind.
      writeFileSync(join(out, "partial.tgz"), "");
      claimOutputDirectory(out);
      expect(existsSync(join(out, "partial.tgz"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("default release smoke evidence", () => {
  const catalogue = JSON.parse(
    readFileSync(new URL("../../tests/e2e/journeys/catalogue.json", import.meta.url), "utf8"),
  );
  const clock = catalogue.journeys
    .flatMap((j) => j.cases)
    .find((c) => c.title.startsWith("uf-4630 "));
  function report(status, grep = splitArgs([]).run.grep, expectedStatus = "passed") {
    const results = collectResults({
      specs: [
        { file: "release-smoke.spec.ts", title: "unrelated pass", tests: [{ status: "expected" }] },
        ...(status === undefined
          ? []
          : [{ file: clock.spec, title: clock.title, tests: [{ status, expectedStatus }] }]),
      ],
    });
    return {
      grep,
      globalErrors: 0,
      counts: { passed: 1, failed: 0, flaky: 0 },
      journeys: journeyReport(catalogue, results),
    };
  }

  it.each([undefined, "skipped"])(
    "rejects a green report without the time advance case (%s)",
    (status) => {
      expect(releaseLabExitCode(report(status), 0)).toBe(2);
    },
  );
  it.each(["@smoke", "uf-4757"])("rejects a mixed pass and skip in %s", (grep) => {
    const green = report("expected", grep);
    const mixed = { ...green, counts: { ...green.counts, skipped: 1 } };
    expect(releaseLabExitCode(mixed, 0)).toBe(2);
    expect(releaseLabExitCode(mixed, 1)).toBe(1);
    expect(releaseLabExitCode({ ...mixed, counts: { ...mixed.counts, failed: 1 } }, 0)).toBe(1);
  });

  it("accepts the time advance case only when the rest of the lab passes too", () => {
    expect(releaseLabExitCode(report("expected"), 0)).toBe(0);
    expect(releaseLabExitCode(report("expected"), 1)).toBe(1);
    expect(releaseLabExitCode(report(undefined, "uf-4757"), 0)).toBe(0);
    expect(releaseLabExitCode({ ...report("expected"), journeys: [] }, 0)).toBe(2);
  });
  it("does not count an expected failure as proof of time advance", () => {
    expect(releaseLabExitCode(report("expected", "@smoke", "failed"), 0)).not.toBe(0);
  });
  it("requires the unique J22 time advance case", () => {
    const result = report("expected");
    const journey = result.journeys.find((item) => item.id === "J22");
    expect(releaseLabExitCode({ ...result, journeys: [journey, journey] }, 0)).toBe(2);
    expect(releaseLabExitCode({ ...result, journeys: [{ ...journey, id: "J23" }] }, 0)).toBe(2);
  });
});
