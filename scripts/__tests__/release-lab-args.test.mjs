import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertCheckoutBuilt,
  assertLabOutputPath,
  claimOutputDirectory,
  parseArgs,
} from "../testing/release-lab/prepare-artifact.mjs";
import * as releaseLab from "../testing/release-lab/run.mjs";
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
    expect(releaseLab.splitArgs(["--grep", "@smoke uf-4757"], "win32").run.grep).toBe(
      "@smoke uf-4757",
    );
    expect(() => releaseLab.splitArgs(["--grep", "a%PATH%"], "win32")).toThrow(
      /--grep must not contain/u,
    );
    expect(releaseLab.splitArgs(["--grep", "^uf-4757"], "darwin").run.grep).toBe("^uf-4757");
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

  it("retains an owned output directory if its stored artifact record is invalid", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-release-lab-record-")));
    try {
      const out = join(dir, "out");
      claimOutputDirectory(out);
      writeFileSync(join(out, "artifact.json"), '{"schemaVersion":2}');
      expect(() => claimOutputDirectory(out)).toThrow(/invalid artifact record/u);
      expect(existsSync(join(out, "artifact.json"))).toBe(true);
      const alias = join(dir, "alias");
      symlinkSync(out, alias, "junction");
      expect(() => claimOutputDirectory(alias)).toThrow(/symbolic link/u);
      expect(existsSync(join(out, "artifact.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the build commands when the checkout UI has not been built", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-release-lab-build-"));
    try {
      expect(() => assertCheckoutBuilt(dir)).toThrow(/npm run build.*npm run build:ui/u);
      const staticUi = join(dir, "dist", "ui", "static");
      mkdirSync(staticUi, { recursive: true });
      writeFileSync(join(staticUi, "index.html"), "");
      expect(() => assertCheckoutBuilt(dir)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses the working directory and filesystem root as lab output", () => {
    expect(() => assertLabOutputPath(".")).toThrow(/dedicated --out directory/u);
    expect(() => assertLabOutputPath(parse(process.cwd()).root)).toThrow(
      /dedicated --out directory/u,
    );
  });

  it("passes the configured browser location but removes Keiko, Node and proxy overrides", () => {
    expect(
      releaseLab.labTestEnvironment({
        Path: "tools",
        PLAYWRIGHT_BROWSERS_PATH: "browsers",
        KEIKO_CONFIG_FILE: "caller.json",
        KEIKO_E2E_ARTIFACT: "another-package.json",
        NODE_OPTIONS: "--inspect",
        https_proxy: "http://proxy.invalid",
        npm_config_registry: "https://registry.invalid",
      }),
    ).toStrictEqual({ Path: "tools", PLAYWRIGHT_BROWSERS_PATH: "browsers" });
  });
});
import { spawnSync } from "node:child_process";

describe("release lab evidence", () => {
  it("includes untracked sources, omits deleted and ignored sources and hashes binary bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-release-lab-version-"));
    const git = (...args) => expect(spawnSync("git", args, { cwd: root }).status).toBe(0);
    try {
      git("init", "--quiet");
      const e2e = join(root, "tests", "e2e");
      mkdirSync(join(e2e, "journeys"), { recursive: true });
      writeFileSync(join(e2e, "journeys", "catalogue.json"), '{"labVersion":"42"}');
      writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
      const tracked = join(e2e, "old.spec.ts");
      writeFileSync(tracked, "old test");
      git("add", "tests");
      const before = releaseLab.labVersion(root);
      expect(before).toMatch(/^42\+/u);
      writeFileSync(join(e2e, "ignored.txt"), "ignored");
      expect(releaseLab.labVersion(root)).toBe(before);
      rmSync(tracked);
      const without = releaseLab.labVersion(root);
      expect(without).not.toBe(before);
      const fixture = join(e2e, "fixture.bin");
      writeFileSync(fixture, Uint8Array.of(0x80));
      const withFixture = releaseLab.labVersion(root);
      expect(withFixture).not.toBe(without);
      writeFileSync(fixture, Uint8Array.of(0x81));
      expect(releaseLab.labVersion(root)).not.toBe(withFixture);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const reference = { spec: "example.spec.ts", title: "opens ${fixture}" };
  const catalogue = {
    journeys: [
      {
        id: "J01",
        goal: "Open the fixture",
        status: "covered",
        cases: [reference],
        userFindings: [4757],
      },
    ],
  };
  const specs = (...statuses) =>
    statuses.map((status, index) => ({
      title: `opens fixture ${index + 1}`,
      tests: [{ status }],
    }));
  const report = (...statuses) => ({
    config: { version: "1.59.0" },
    suites: [{ file: reference.spec, suites: [{ specs: specs(...statuses) }] }],
  });

  it("attributes every concrete case and keeps a failing negative control trustworthy", () => {
    const mixed = releaseLab.reportOutcome(report("expected", "flaky"), catalogue, 1);
    expect(mixed).toMatchObject({ exitCode: 1, trustworthy: true, journeyCounts: { red: 1 } });
    expect(mixed.journeys[0].cases[0].outcome).toBe("flaky");
    expect(mixed.failures).toMatchObject([{ title: "opens fixture 2", status: "flaky" }]);
    expect(releaseLab.reportOutcome(report("unexpected"), catalogue, 1)).toMatchObject({
      exitCode: 1,
      trustworthy: true,
    });
  });

  it("treats a missing, empty or wholly skipped report as untrustworthy", () => {
    for (const json of [undefined, report(), report("skipped")]) {
      expect(releaseLab.reportOutcome(json, catalogue, 0)).toMatchObject({
        exitCode: 2,
        trustworthy: false,
        journeyCounts: { "not-run": 1 },
      });
    }
    expect(releaseLab.reportOutcome(report("expected", "skipped"), catalogue, 0)).toMatchObject({
      exitCode: 0,
      trustworthy: true,
      counts: { passed: 1, skipped: 1 },
    });
  });

  it("replaces stale success evidence with an untrustworthy result when preparation fails", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-release-lab-stale-report-"));
    try {
      const artifact = join(root, "artifact");
      mkdirSync(artifact);
      const preserved = join(artifact, "keep.txt");
      writeFileSync(preserved, "not claimed by the release lab");
      const old = join(root, "playwright.json");
      writeFileSync(old, JSON.stringify(report("expected")));
      writeFileSync(join(root, "result.json"), '{"trustworthy":true,"exitCode":0}');
      const run = new URL("../testing/release-lab/run.mjs", import.meta.url);
      const child = spawnSync(
        process.execPath,
        [fileURLToPath(run), "--out", root, "--from", "tarball", preserved],
        { encoding: "utf8" },
      );
      expect(child.status, child.stderr).toBe(2);
      expect(existsSync(old)).toBe(false);
      expect(readFileSync(preserved, "utf8")).toBe("not claimed by the release lab");
      const evidence = JSON.parse(readFileSync(join(root, "result.json"), "utf8"));
      expect(evidence).toMatchObject({ trustworthy: false, exitCode: 2, counts: { passed: 0 } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
