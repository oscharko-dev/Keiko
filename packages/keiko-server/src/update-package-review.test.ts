import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandTimeoutError, type CommandResult } from "@oscharko-dev/keiko-tools";
import type { ServerLogEvent } from "./observability/index.js";
import { impactCatalog, impactEntry, tarball } from "./test-support/npm-registry.js";
import { packageInstallationAt, type PackageInstallation } from "./update-package-layout.js";
import type { NpmRunInput, NpmRunner } from "./update-package-npm.js";
import { createPackageReviewer, type PackageReviewer } from "./update-package-review.js";

const NAME = "@oscharko-dev/keiko";
const TARGET = "1.1.0";
const PLENTY = 10_000_000_000;

let root = "";
let installation: PackageInstallation;
let events: ServerLogEvent[] = [];

beforeEach(() => {
  events = [];
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-review-")));
  const packageRoot = join(root, "lib", "node_modules", "@oscharko-dev", "keiko");
  mkdirSync(packageRoot, { recursive: true });
  mkdirSync(join(root, "bin"));
  const found = packageInstallationAt(packageRoot, "linux");
  if (found === undefined) throw new Error("test installation is not covered");
  installation = found;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const done = (exitCode: number, stderr = ""): CommandResult => ({
  command: "npm",
  args: [],
  exitCode,
  signal: null,
  stdout: "",
  stderr,
  durationMs: 1,
  timedOut: false,
  truncated: false,
});

function archiveOf(manifest: Readonly<Record<string, unknown>> = {}): Buffer {
  return tarball({
    "package.json": JSON.stringify({
      name: NAME,
      version: TARGET,
      bin: { keiko: "dist/cli/index.js" },
      ...manifest,
    }),
    "release-impact.catalog.json": JSON.stringify(impactCatalog(impactEntry(TARGET, "1.0.0"))),
  });
}

/** An npm that packs `bytes` into the folder it is given. */
function packing(bytes: Buffer): NpmRunner {
  return (input: NpmRunInput) => {
    writeFileSync(join(input.args.at(-1) ?? "", "keiko.tgz"), bytes);
    return Promise.resolve(done(0));
  };
}

function reviewer(runNpm: NpmRunner, freeBytes = PLENTY): PackageReviewer {
  return createPackageReviewer({
    runNpm,
    freeBytes: () => Promise.resolve(freeBytes),
    activityLog: { write: (event): void => void events.push(event) },
  });
}

function review(of: PackageReviewer): ReturnType<PackageReviewer["review"]> {
  return of.review({
    installation,
    targetVersion: TARGET,
    environment: {},
    correlationId: "review-correlation",
  });
}

describe("createPackageReviewer", () => {
  it("downloads a version once, however often and however many at a time ask for it", async () => {
    const runNpm = vi.fn(packing(archiveOf()));
    const subject = reviewer(runNpm);
    expect(subject.known({ targetVersion: TARGET })).toBeUndefined();
    const [first, second] = await Promise.all([review(subject), review(subject)]);
    expect(first.status).toBe("reviewed");
    expect(second).toBe(first);
    expect(await review(subject)).toBe(first);
    expect(subject.known({ targetVersion: TARGET })).toBe(first);
    expect(runNpm).toHaveBeenCalledTimes(1);
    expect(readdirSync(installation.work)).toEqual([]);
  });

  it("asks again after a refusal instead of remembering it", async () => {
    const runNpm = vi
      .fn<NpmRunner>()
      .mockResolvedValueOnce(done(1, "npm error code ECONNRESET\n"))
      .mockImplementation(packing(archiveOf()));
    const subject = reviewer(runNpm);
    expect(await review(subject)).toEqual({ status: "refused", code: "package-download-failed" });
    expect(subject.known({ targetVersion: TARGET })).toBeUndefined();
    expect((await review(subject)).status).toBe("reviewed");
  });

  it("refuses before anything is downloaded when the disk is too small", async () => {
    const runNpm = vi.fn<NpmRunner>();
    expect(await review(reviewer(runNpm, 1_000_000))).toEqual({
      status: "refused",
      code: "package-disk-space-low",
    });
    expect(runNpm).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      op: "update.package.review",
      correlationId: "review-correlation",
      extra: { reason: "disk-space-low" },
    });
  });

  it("refuses before anything is downloaded when the command folder is missing", async () => {
    rmSync(join(root, "bin"), { recursive: true });
    const runNpm = vi.fn<NpmRunner>();
    expect(await review(reviewer(runNpm))).toEqual({
      status: "refused",
      code: "package-folder-not-writable",
    });
    expect(runNpm).not.toHaveBeenCalled();
  });

  it.each([
    ["a policy that forbids npm", new Error("spawn EPERM"), "package-manager-unavailable"],
    ["npm's time limit", new CommandTimeoutError("npm", 1), "package-download-failed"],
  ])("names %s", async (_name, error, code) => {
    expect(await review(reviewer(() => Promise.reject(error)))).toEqual({
      status: "refused",
      code,
    });
  });

  it.each([
    ["another version", { version: "1.0.9" }],
    ["another package", { name: "@oscharko-dev/other" }],
    ["a second command", { bin: { keiko: "dist/cli/index.js", other: "x.js" } }],
    ["a moved command", { bin: { keiko: "cli.js" } }],
    ["no command", { bin: undefined }],
  ])("does not offer a package with %s", async (_name, manifest) => {
    expect(await review(reviewer(packing(archiveOf(manifest))))).toEqual({
      status: "refused",
      code: "one-click-ineligible",
    });
  });

  it("does not trust a package without its reviewed description or one it cannot read", async () => {
    const bare = tarball({
      "package.json": JSON.stringify({
        name: NAME,
        version: TARGET,
        bin: { keiko: "dist/cli/index.js" },
      }),
    });
    expect(await review(reviewer(packing(bare)))).toEqual({
      status: "refused",
      code: "release-impact-missing",
    });
    expect(await review(reviewer(packing(Buffer.from("<html>"))))).toEqual({
      status: "refused",
      code: "package-checksum-mismatch",
    });
  });
});
