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

const CI = readFileSync(join(import.meta.dirname, "..", "..", ".github/workflows/ci.yml"), "utf8");
const job = parse(CI).jobs["secret-scan"];

describe("the scanner the quick check takes", () => {
  it("is the release ci.yml pins, on every machine it names", () => {
    expect(ARCHIVES.version).toBe(job.env.GITLEAKS_VERSION);
    expect(scannerFor(CI, "linux-x64")).toEqual({
      version: job.env.GITLEAKS_VERSION,
      name: "linux_x64.tar.gz",
      sha256: job.env.GITLEAKS_LINUX_X64_SHA256,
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

  it("is none when ci.yml has no secret scan", () => {
    expect(scannerFor("jobs: {}", "linux-x64")).toBeUndefined();
    expect(secretScan({ base: "x", cwd: tmpdir(), workflow: "jobs: {}" })).toBeUndefined();
  });
});

// The fake scanner is a shell script.
describe.skipIf(process.platform === "win32")("the secret scan", () => {
  let root;
  let repository;
  let archive;
  let cache;
  let log;
  let base;
  let downloads;

  const git = (...args) => execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();

  const workflow = (file = archive) => {
    const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
    return JSON.stringify({
      jobs: {
        "secret-scan": {
          env: { GITLEAKS_VERSION: ARCHIVES.version, GITLEAKS_LINUX_X64_SHA256: sha },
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
    downloads = [];
    const binary = join(root, "gitleaks");
    writeFileSync(
      binary,
      '#!/bin/sh\necho "$* config=${GITLEAKS_CONFIG:-none}" >> "$FAKE_LOG"\n' +
        'echo "leaks: ${FAKE_EXIT:-0}"\nexit "${FAKE_EXIT:-0}"\n',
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
    vi.stubEnv("GITLEAKS_CONFIG", "/elsewhere.toml");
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
    expect(history).toBe(`${flags} --log-opts=${base}..HEAD . config=none`);
    const squash = squashed.match(/\.\.([0-9a-f]{40}) /u)[1];
    expect(git("rev-parse", `${squash}^`)).toBe(base);
    expect(git("rev-parse", `${squash}^{tree}`)).toBe(git("rev-parse", "HEAD^{tree}"));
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
