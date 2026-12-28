import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { ARCHIVES, scannerFor, secretScan } from "../lib/secret-scan.mjs";
import { gitFixtureEnv } from "../../tests/support/git-fixture-env.ts";

const CI = readFileSync(join(import.meta.dirname, "..", "..", ".github/workflows/ci.yml"), "utf8");
const job = parse(CI).jobs["secret-scan"];

describe("the scanner the quick check takes", () => {
  it("is the release ci.yml pins, on every machine it names", () => {
    expect(ARCHIVES.version).toBe(job.env.GITLEAKS_VERSION);
    expect(scannerFor(CI, "linux-x64")).toEqual({
      version: job.env.GITLEAKS_VERSION,
      name: "linux_x64.tar.gz",
      sha256: job.env.GITLEAKS_LINUX_X64_SHA256,
      logOptions: job.env.GITLEAKS_LOG_OPTS,
      attrSource: job.env.GIT_ATTR_SOURCE,
    });
    for (const platform of ["darwin-arm64", "darwin-x64", "linux-arm64", "win32-x64"]) {
      expect(scannerFor(CI, platform).sha256).toMatch(/^[0-9a-f]{64}$/u);
    }
  });

  it("is run with the flags of both scans of the job", () => {
    const scans = job.steps.filter((step) => step.run?.includes('/gitleaks" git '));
    expect(scans).toHaveLength(2);
    for (const { run } of scans) {
      expect(run).toContain("git --redact=100 --no-banner --timeout=120 \\");
      expect(run).toContain('--log-opts="${GITLEAKS_LOG_OPTS} ${QUALITY_BASE_SHA}..');
    }
  });

  it("refuses a job that does not say how Git reads the range", () => {
    for (const name of ["GITLEAKS_LOG_OPTS:", "GIT_ATTR_SOURCE:"]) {
      expect(() => scannerFor(CI.replace(name, "OTHER:"), "linux-x64")).toThrow(name.slice(0, -1));
    }
  });

  // The scanner reads `git log -p`. What Git leaves out of it, no rule can find.
  it("has Git hand over every committed file as text", () => {
    const repository = mkdtempSync(join(tmpdir(), "secret-scan-text-"));
    const git = (...args) =>
      execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=t", ...args], {
        cwd: repository,
        encoding: "utf8",
        env: {
          ...gitFixtureEnv(),
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@keiko.invalid",
        },
      });
    try {
      git("init", "--quiet");
      // A converter would hand over its own text in place of the file's.
      git("config", "diff.hide.textconv", "true");
      const attributes = "*.cfg binary\n*.ini -diff\n*.dat diff=hide\n";
      writeFileSync(join(repository, ".gitattributes"), attributes);
      writeFileSync(join(repository, "d.dat"), "fourth-content\n");
      writeFileSync(join(repository, "a.cfg"), "first-content\n");
      writeFileSync(join(repository, "b.ini"), "second-content\n");
      writeFileSync(join(repository, "c.txt"), "\0\nthird-content\n");
      git("add", ".");
      git("-c", "user.email=t@keiko.invalid", "commit", "--quiet", "-m", "add");
      const read = git("log", "-p", "-U0", ...job.env.GITLEAKS_LOG_OPTS.split(" "), "HEAD");
      const committed = ["first-content", "second-content", "third-content", "fourth-content"];
      for (const content of committed) {
        expect(read).toContain(`+${content}`);
      }
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  it("refuses a version whose digests it does not hold, and an unknown machine", () => {
    const moved = CI.replace(
      `GITLEAKS_VERSION: "${ARCHIVES.version}"`,
      'GITLEAKS_VERSION: "9.0.0"',
    );
    expect(() => scannerFor(moved, "darwin-arm64")).toThrow("add its digests");
    expect(() => scannerFor(CI, "sunos-x64")).toThrow("No pinned Gitleaks archive");
  });

  it("refuses a secret scan that pins no version, instead of counting it as absent", () => {
    for (const bare of ["{ runs-on: x }", "{ env: {} }", "{ env: { OTHER: y } }", ""]) {
      const workflow = `jobs:\n  secret-scan: ${bare}\n`;
      expect(() => scannerFor(workflow, "linux-x64"), bare).toThrow("pins no Gitleaks version");
    }
  });

  it("is none when ci.yml has no secret scan", () => {
    expect(scannerFor("jobs: {}", "linux-x64")).toBeUndefined();
    expect(secretScan({ base: "x", cwd: tmpdir(), workflow: "jobs: {}" })).toBeUndefined();
  });
});

// Git reads GIT_ATTR_SOURCE from 2.41 on; an older one still ends red on the scanner's error line.
const [major, minor] = execFileSync("git", ["--version"], {
  env: gitFixtureEnv(),
  encoding: "utf8",
})
  .match(/\d+/gu)
  .map(Number);

describe.skipIf(major === 2 && minor < 41)("attributes of the tree", () => {
  // The scanner stops reading a range at an error line of Git and still exits 0.
  it("cannot make Git write one while the job reads the range", () => {
    const repository = mkdtempSync(join(tmpdir(), "secret-scan-attributes-"));
    const env = { ...gitFixtureEnv(), GIT_ATTR_SOURCE: job.env.GIT_ATTR_SOURCE };
    const git = (...args) =>
      spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=t", ...args], {
        cwd: repository,
        encoding: "utf8",
        env: { ...env, GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@keiko.invalid" },
      });
    try {
      git("init", "--quiet");
      writeFileSync(join(repository, ".gitattributes"), "!negated text\n");
      writeFileSync(join(repository, "a.ts"), "content\n");
      git("add", ".");
      git("-c", "user.email=t@keiko.invalid", "commit", "--quiet", "-m", "add");
      const read = git("log", "-p", "-U0", ...job.env.GITLEAKS_LOG_OPTS.split(" "), "HEAD");
      expect(read.stderr).toBe("");
      expect(read.stdout).toContain("+content");
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });
});

// The fake scanner is a shell script.
describe.skipIf(process.platform === "win32")("the secret scan", () => {
  let root;
  let repository;
  let archive;
  let cache;
  let log;
  let seen;
  let base;
  let downloads;

  const git = (...args) =>
    execFileSync("git", args, { env: gitFixtureEnv(), cwd: repository, encoding: "utf8" }).trim();

  const workflow = (file = archive) => {
    const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
    return JSON.stringify({
      jobs: {
        "secret-scan": {
          env: {
            GITLEAKS_VERSION: ARCHIVES.version,
            GITLEAKS_LINUX_X64_SHA256: sha,
            GITLEAKS_LOG_OPTS: job.env.GITLEAKS_LOG_OPTS,
            GIT_ATTR_SOURCE: job.env.GIT_ATTR_SOURCE,
          },
        },
      },
    });
  };

  /** Real programs, except that a download copies `served` to where curl would write it. */
  const runWith =
    (served = archive) =>
    (program, args, options) => {
      if (basename(program) !== "curl") return spawnSync(program, args, options);
      downloads.push(args.find((arg) => arg.startsWith("https://")));
      if (served === null) return { status: 22, stderr: "404" };
      copyFileSync(served, args.at(-1));
      return { status: 0 };
    };

  const scan = (options) =>
    secretScan({
      base,
      cwd: repository,
      workflow: workflow(),
      platform: "linux-x64",
      cache,
      run: runWith(),
      ...options,
    });

  const calls = () => readFileSync(log, "utf8").trim().split("\n");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "secret-scan-"));
    repository = join(root, "repository");
    cache = join(root, "cache");
    log = join(root, "calls.log");
    seen = join(root, "seen.log");
    downloads = [];
    const binary = join(root, "gitleaks");
    // It records its arguments, and what it sees of this machine's settings.
    writeFileSync(
      binary,
      [
        "#!/bin/sh",
        'echo "$*" >> "$FAKE_LOG"',
        '{ env | grep -E "^(GIT|GITLEAKS)_" | sort; echo "PWD=$PWD"; ls -A;',
        '  git config --get color.ui || echo "color unset"; } >> "$FAKE_SEEN"',
        'echo "${FAKE_OUTPUT:-1 commits scanned. leaks: ${FAKE_EXIT:-0}}"',
        'exit "${FAKE_EXIT:-0}"',
        "",
      ].join("\n"),
    );
    chmodSync(binary, 0o755);
    archive = join(root, "scanner.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", root, "gitleaks"]);
    mkdirSync(repository);
    git("init", "--quiet", "--initial-branch=dev");
    git("config", "user.email", "t@keiko.invalid");
    git("config", "user.name", "t");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(repository, "a.txt"), "a");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    base = git("rev-parse", "HEAD");
    writeFileSync(join(repository, "b.txt"), "b");
    git("add", ".");
    git("commit", "--quiet", "-m", "change");
    vi.stubEnv("FAKE_LOG", log);
    vi.stubEnv("FAKE_SEEN", seen);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("scans the branch's commits and the one commit a squash merge would add", () => {
    expect(scan().code).toBe(0);
    expect(downloads).toEqual([
      `https://github.com/gitleaks/gitleaks/releases/download/v${ARCHIVES.version}/` +
        `gitleaks_${ARCHIVES.version}_linux_x64.tar.gz`,
    ]);
    const [history, squashed] = calls();
    const flags = "git --redact=100 --no-banner --timeout=120";
    const options = job.env.GITLEAKS_LOG_OPTS;
    expect(history).toBe(`${flags} --log-opts=${options} ${base}..HEAD .`);
    // The probe commit lives in the scan's own checkout, which is gone by now.
    expect(squashed).toMatch(
      new RegExp(`^${flags} --log-opts=${options} ${base}\\.\\.[0-9a-f]{40} \\.$`, "u"),
    );
  });

  it("scans a fresh checkout with none of this user's Git or Gitleaks settings", () => {
    git("config", "color.ui", "always");
    // The user's own settings, outside the repository: a fresh checkout alone would keep them.
    writeFileSync(join(root, ".gitconfig"), "[color]\n\tui = always\n");
    vi.stubEnv("HOME", root);
    writeFileSync(join(repository, ".gitleaksignore"), "everything\n");
    vi.stubEnv("GITLEAKS_CONFIG", "/elsewhere.toml");
    vi.stubEnv("GITLEAKS_CONFIG_TOML", "[allowlist]");
    vi.stubEnv("GIT_EXTERNAL_DIFF", "false");
    expect(scan().code).toBe(0);
    const view = readFileSync(seen, "utf8");
    expect(view).not.toMatch(/GITLEAKS_|GIT_EXTERNAL_DIFF|\.gitleaksignore/u);
    expect(view).toContain("color unset");
    expect(view).toContain("GIT_CONFIG_NOSYSTEM=1");
    expect(view).toContain("GIT_ATTR_NOSYSTEM=1");
    expect(view).toContain(`GIT_ATTR_SOURCE=${job.env.GIT_ATTR_SOURCE}\n`);
    expect(view).toMatch(/^PWD=.*keiko-gitleaks-.*\/checkout$/mu);
  });

  it("is red when the scanner reports an error and still exits 0", () => {
    vi.stubEnv("FAKE_OUTPUT", "\u001B[31mERR\u001B[0m stderr is not empty\nno leaks found");
    expect(scan().code).toBe(1);
  });

  it("is red when a scan read no commit although text was added", () => {
    vi.stubEnv("FAKE_OUTPUT", "0 commits scanned. no leaks found");
    expect(scan().code).toBe(1);
  });

  it("is red when a scan read only a part of the commits that add text", () => {
    writeFileSync(join(repository, "c.txt"), "more\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "second addition");
    vi.stubEnv("FAKE_OUTPUT", "1 commits scanned. no leaks found");
    expect(scan().code).toBe(1);
  });

  // Git numbers no lines of such a file, and the job's options have the scanner read it all the same.
  it("is red when a commit that only adds a file Git calls binary was not read", () => {
    writeFileSync(join(repository, "c.bin"), "c\0d\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "binary addition");
    vi.stubEnv("FAKE_OUTPUT", "1 commits scanned. no leaks found");
    expect(scan().code).toBe(1);
    vi.stubEnv("FAKE_OUTPUT", "2 commits scanned. no leaks found");
    expect(scan().code).toBe(0);
  });

  it("counts a commit once that adds both a text file and a binary file", () => {
    writeFileSync(join(repository, "c.bin"), "c\0d\n");
    writeFileSync(join(repository, "d.txt"), "d\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "both kinds");
    vi.stubEnv("FAKE_OUTPUT", "2 commits scanned. no leaks found");
    expect(scan().code).toBe(0);
  });

  it("accepts that nothing was read when a binary file was only removed", () => {
    writeFileSync(join(repository, "c.bin"), "c\0d\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "binary");
    base = git("rev-parse", "HEAD");
    git("rm", "--quiet", "c.bin");
    git("commit", "--quiet", "-m", "remove binary");
    vi.stubEnv("FAKE_OUTPUT", "0 commits scanned. no leaks found");
    expect(scan().code).toBe(0);
  });

  it("accepts that nothing was read when nothing was added", () => {
    base = git("rev-parse", "HEAD");
    git("rm", "--quiet", "b.txt");
    git("commit", "--quiet", "-m", "remove");
    vi.stubEnv("FAKE_OUTPUT", "0 commits scanned. no leaks found");
    expect(scan().code).toBe(0);
  });

  it("is red in a shallow clone, which lacks history the job scans", () => {
    const shallow = join(root, "shallow");
    execFileSync("git", ["clone", "--quiet", "--depth=2", `file://${repository}`, shallow], {
      env: gitFixtureEnv(),
    });
    const result = scan({ cwd: shallow });
    expect(result.code).toBe(1);
    expect(result.output).toContain("git fetch --unshallow");
  });

  it("is red when either scan finds something, and says what the scanner printed", () => {
    vi.stubEnv("FAKE_EXIT", "1");
    const result = scan();
    expect(result.code).toBe(1);
    expect(result.output).toContain("leaks: 1");
    expect(calls()).toHaveLength(2);
  });

  it("keeps the verified archive, and downloads again when it no longer matches", () => {
    scan();
    expect(scan({ run: runWith(null) }).code).toBe(0);
    expect(downloads).toHaveLength(1);
    const [kept] = readdirSync(cache);
    writeFileSync(join(cache, kept), "tampered");
    expect(scan().code).toBe(0);
    expect(downloads).toHaveLength(2);
  });

  it("runs nothing from a download with another digest, and keeps none of it", () => {
    const other = join(root, "other.tar.gz");
    writeFileSync(other, "not the release");
    const result = scan({ run: runWith(other) });
    expect(result).toMatchObject({ code: 1 });
    expect(result.output).toContain("does not have the pinned SHA-256");
    expect(readdirSync(cache)).toEqual([]);
    expect(existsSync(log)).toBe(false);
  });

  it("is red, never skipped, when the scanner cannot be downloaded", () => {
    const result = scan({ run: runWith(null) });
    expect(result.code).toBe(1);
    expect(result.output).toBe("Downloading Gitleaks failed: 404");
  });
});
