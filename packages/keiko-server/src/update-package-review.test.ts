import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CommandCancelledError,
  CommandTimeoutError,
  type CommandResult,
} from "@oscharko-dev/keiko-tools";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import type { ServerLogEvent } from "./observability/index.js";
import { impactCatalog, impactEntry, tarball } from "./test-support/npm-registry.js";
import { packageInstallationAt, type PackageInstallation } from "./update-package-layout.js";
import type { NpmRunInput, NpmRunner } from "./update-package-npm.js";
import { createPackageReviewer, type PackageReviewer } from "./update-package-review.js";
import { NpmRunFolderError } from "./update-package-npm.js";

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
    environment: () => ({}),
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

  it("names a full disk, and never npm, when its working folder cannot be made", async () => {
    const full = Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    const runNpm = vi.fn<NpmRunner>().mockRejectedValue(new NpmRunFolderError(full));
    expect(await review(reviewer(runNpm))).toEqual({
      status: "refused",
      code: "package-disk-space-low",
    });
  });

  it("does not say npm could not be started when its working folder is refused", async () => {
    const denied = Object.assign(new Error("EACCES"), { code: "EACCES" });
    const runNpm = vi.fn<NpmRunner>().mockRejectedValue(new NpmRunFolderError(denied));
    const answer = await review(reviewer(runNpm));
    expect(answer.status).toBe("refused");
    expect(answer).not.toMatchObject({ code: "package-manager-unavailable" });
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

  it("does not blame the registry for a work folder it cannot create", async () => {
    writeFileSync(installation.work, "a file of somebody else");
    const runNpm = vi.fn<NpmRunner>();
    expect(await review(reviewer(runNpm))).toEqual({
      status: "refused",
      code: "package-folder-not-writable",
    });
    expect(runNpm).not.toHaveBeenCalled();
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
      code: "package-unreadable",
    });
    expect(events.at(-1)).toMatchObject({
      errorKind: expect.any(String) as string,
      extra: { outcome: "refused", reason: "package-malformed", packageBytes: 6 },
    });
  });

  it("asks npm for exactly this version, without running anything of it", async () => {
    const runNpm = vi.fn(packing(archiveOf()));
    await review(reviewer(runNpm));
    const { args } = runNpm.mock.calls[0]?.[0] ?? { args: [] };
    expect(args.slice(0, 4)).toEqual([
      "pack",
      `${NAME}@${TARGET}`,
      "--ignore-scripts",
      "--pack-destination",
    ]);
    expect(dirname(args[4] ?? "")).toBe(installation.work);
  });

  it("needs one and a half gigabytes, not a byte more", async () => {
    expect((await review(reviewer(packing(archiveOf()), 1_500_000_000))).status).toBe("reviewed");
    expect(await review(reviewer(packing(archiveOf()), 1_499_999_999))).toEqual({
      status: "refused",
      code: "package-disk-space-low",
    });
  });

  it.each([
    ["a cancelled npm", new CommandCancelledError("npm"), "package-download-failed", "cancelled"],
  ])("names %s in the log", async (_name, error, code, reason) => {
    expect(await review(reviewer(() => Promise.reject(error)))).toEqual({
      status: "refused",
      code,
    });
    expect(events.at(-1)?.extra).toMatchObject({ reason });
  });

  it.each([
    ["ENOSPC", "package-disk-space-low"],
    ["EACCES", "package-folder-not-writable"],
    ["E401", "package-sign-in-required"],
    ["EINTEGRITY", "package-checksum-mismatch"],
  ])("turns npm's %s into %s", async (npmCode, code) => {
    const failing: NpmRunner = () => Promise.resolve(done(1, `npm error code ${npmCode}\n`));
    expect(await review(reviewer(failing))).toEqual({ status: "refused", code });
    expect(readdirSync(installation.work)).toEqual([]);
  });

  it("does not guess which of two archives is the package", async () => {
    const runNpm: NpmRunner = (input) => {
      writeFileSync(join(input.args.at(-1) ?? "", "other.tgz"), archiveOf());
      return packing(archiveOf())(input);
    };
    expect((await review(reviewer(runNpm))).status).toBe("refused");
  });

  it("checks again whether a known version can still be installed", async () => {
    const runNpm = vi.fn(packing(archiveOf()));
    let free = PLENTY;
    const subject = createPackageReviewer({
      runNpm,
      freeBytes: () => Promise.resolve(free),
      activityLog: { write: (event): void => void events.push(event) },
    });
    const first = await review(subject);
    free = 1;
    expect(await review(subject)).toEqual({ status: "refused", code: "package-disk-space-low" });
    free = PLENTY;
    expect(await review(subject)).toBe(first);
    expect(runNpm).toHaveBeenCalledTimes(1);
    expect(events.map(({ extra }) => extra?.outcome)).toEqual(["reviewed", "refused", "reviewed"]);
  });

  it("reads the package again once npm installed something else than was reviewed", async () => {
    const runNpm = vi.fn(packing(archiveOf()));
    const subject = reviewer(runNpm);
    await review(subject);
    subject.forget(TARGET);
    expect(subject.known({ targetVersion: TARGET })).toBeUndefined();
    await review(subject);
    expect(runNpm).toHaveBeenCalledTimes(2);
  });

  it("lets two Keikos of one installation read at the same time", async () => {
    let arrived = 0;
    let bothArrived = (): void => undefined;
    const both = new Promise<void>((resolveBoth) => {
      bothArrived = resolveBoth;
    });
    const together: NpmRunner = async (input) => {
      arrived += 1;
      if (arrived === 2) bothArrived();
      await both;
      return packing(archiveOf())(input);
    };
    const results = await Promise.all([review(reviewer(together)), review(reviewer(together))]);
    expect(results.map(({ status }) => status)).toEqual(["reviewed", "reviewed"]);
    expect(readdirSync(installation.work)).toEqual([]);
  });

  it("reports an unexpected failure with its cause and without the path", async () => {
    const diagnostics: ServerDiagnosticRecord[] = [];
    const subject = createPackageReviewer({
      runNpm: packing(archiveOf()),
      freeBytes: () => Promise.reject(new Error(`statfs ${root}`)),
      activityLog: { write: (event): void => void events.push(event) },
      diagnostics: { record: (event): void => void diagnostics.push(event) },
    });
    expect(await review(subject)).toEqual({ status: "refused", code: "package-download-failed" });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      operation: "update.package.review",
      correlationId: "review-correlation",
    });
    expect(JSON.stringify([diagnostics, events])).not.toContain(root);
  });

  // An administrator account writes everywhere, so the refusal only shows for a standard one.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
    ["the global folder", (): string => installation.nodeModules],
    ["Keiko's own folder", (): string => dirname(installation.packageRoot)],
    ["the command folder", (): string => installation.binDir],
  ])("refuses before the download when %s is not writable", async (_name, folder) => {
    const runNpm = vi.fn<NpmRunner>();
    chmodSync(folder(), 0o555);
    try {
      expect(await review(reviewer(runNpm))).toEqual({
        status: "refused",
        code: "package-folder-not-writable",
      });
      expect(runNpm).not.toHaveBeenCalled();
    } finally {
      chmodSync(folder(), 0o755);
    }
  });
});
