import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateInstallMode } from "@oscharko-dev/keiko-contracts";
import { CommandDeniedError } from "@oscharko-dev/keiko-security/errors/tools";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import type { ServerLogEvent } from "./observability/index.js";
import { impactCatalog, impactEntry } from "./test-support/npm-registry.js";
import { digestUpdateCandidate } from "./update-candidate-authority.js";
import { detectUpdateInstallMode } from "./update-install-mode.js";
import {
  readPendingActivation,
  stagedPackageRoot,
  type PackageActivationResult,
} from "./update-package-activator.js";
import { packageInstallationAt, type PackageInstallation } from "./update-package-layout.js";
import {
  createPackageUpdateStager,
  type PackageStage,
  type PackageStageRequest,
  type PackageUpdateStager,
  type PackageUpdateStagerOptions,
} from "./update-package-stage.js";
import { impactFromCatalog } from "./update-preflight-impact.js";

// The install step without npm: the test writes what npm would have written.

const NAME = "@oscharko-dev/keiko";
const RUNTIME = "@oscharko-dev/keiko-test-runtime";
const OLD = "1.0.0";
const NEW = "1.1.0";
const DAY_MS = 24 * 60 * 60_000;
const CATALOG = impactCatalog(impactEntry(OLD, OLD), impactEntry(NEW, OLD));
const REQUEST: PackageStageRequest = {
  sessionId: "session-1",
  correlationId: "update-correlation",
  currentVersion: OLD,
  targetVersion: NEW,
  releaseImpactDigest: digestUpdateCandidate(impactFromCatalog(CATALOG, OLD, NEW).impact),
};

let root = "";
let installation: PackageInstallation;
let mode: UpdateInstallMode;
let events: ServerLogEvent[] = [];
let diagnostics: ServerDiagnosticRecord[] = [];

const never = (): boolean => false;

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function writeRuntime(packageRoot: string): void {
  writeJson(join(packageRoot, "node_modules", RUNTIME, "package.json"), { name: RUNTIME });
}

function stager(patch: Partial<PackageUpdateStagerOptions> = {}): PackageUpdateStager {
  return createPackageUpdateStager({
    environment: () => ({ npm_config_registry: "https://r.example.test/" }),
    activityLog: { write: (event): void => void events.push(event) },
    diagnostics: { record: (event): void => void diagnostics.push(event) },
    activatorSource: join(root, "activator.js"),
    ...patch,
  });
}

async function prepared(
  of: PackageUpdateStager,
  request: PackageStageRequest = REQUEST,
): Promise<PackageStage> {
  const stage = await of.prepare(mode, request);
  if (stage === undefined) throw new Error("test installation is not covered");
  return stage;
}

/** What npm leaves in the prefix it was given. */
function installInto(
  stage: PackageStage,
  version = NEW,
  catalog: unknown = CATALOG,
  runtime = true,
): string {
  const prefix = stage.environment.npm_config_prefix ?? "";
  const staged = stagedPackageRoot(dirname(prefix), prefix.slice(-7), process.platform);
  writeJson(join(staged, "package.json"), {
    name: NAME,
    version,
    optionalDependencies: { [RUNTIME]: "1.0.0" },
  });
  writeJson(join(staged, "release-impact.catalog.json"), catalog);
  mkdirSync(join(staged, "dist", "cli"), { recursive: true });
  writeFileSync(join(staged, "dist", "cli", "index.js"), "");
  if (runtime) writeRuntime(staged);
  return staged;
}

function taken(
  subject: PackageUpdateStager,
  sessionId: string | undefined,
): PackageActivationResult | undefined {
  const settle = vi.fn<(result: PackageActivationResult | undefined) => void>();
  subject.takeResult(mode, sessionId, settle);
  expect(settle).toHaveBeenCalledTimes(1);
  return settle.mock.calls[0]?.[0];
}

function stageLines(): readonly unknown[] {
  return events
    .filter(({ op }) => op === "update.package.stage")
    .map(({ extra, correlationId, errorKind }) => [
      extra?.outcome,
      extra?.reason,
      correlationId,
      errorKind,
    ]);
}

/** A person who gives up after the lock was looked at four times. */
function afterFourLooks(): () => boolean {
  let looks = 0;
  return () => {
    looks += 1;
    return looks > 4;
  };
}

const inWork = (name: string): string => join(installation.work, name);
const folders = (): readonly string[] =>
  readdirSync(installation.work).filter((name) => /^s[0-9a-f]{6}$/u.test(name));

beforeEach(() => {
  events = [];
  diagnostics = [];
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-stage-")));
  writeFileSync(join(root, "activator.js"), "// activator\n");
  const nodeModules =
    process.platform === "win32" ? join(root, "node_modules") : join(root, "lib", "node_modules");
  const packageRoot = join(nodeModules, "@oscharko-dev", "keiko");
  writeJson(join(packageRoot, "package.json"), { name: NAME, version: OLD });
  writeRuntime(packageRoot);
  mkdirSync(join(root, "bin"), { recursive: true });
  const found = packageInstallationAt(packageRoot);
  if (found === undefined) throw new Error("test installation is not covered");
  installation = found;
  mode = detectUpdateInstallMode({
    packageRoot,
    packageName: NAME,
    packageManagerHint: "npm",
    installScope: "global",
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the environment npm gets", () => {
  it.each([
    [
      "a refused npm configuration",
      new CommandDeniedError("no", "npm"),
      "npm-configuration",
      "validation-failed",
      0,
    ],
    ["a file that cannot be written", new Error("EACCES"), "write-failed", "write-failed", 1],
  ])(
    "records %s as what it is and frees the next try",
    async (_what, error, reason, kind, reported) => {
      const failing = stager({
        environment: () => {
          throw error;
        },
      });
      await expect(failing.prepare(mode, REQUEST)).rejects.toThrow();
      expect(stageLines()).toEqual([["discarded", reason, REQUEST.correlationId, kind]]);
      expect(diagnostics).toHaveLength(reported);
      await expect(prepared(stager())).resolves.toBeDefined();
    },
  );
});

describe("preparing and publishing", () => {
  it("hands a checked version to the next start and says so in one line", async () => {
    const subject = stager();
    const stage = await prepared(subject);
    expect(stage.environment.npm_config_registry).toBe("https://r.example.test/");
    expect(dirname(stage.environment.npm_config_prefix ?? "")).toBe(installation.work);
    installInto(stage);
    mkdirSync(inWork("cache"));
    writeJson(inWork("result.json"), { an: "older update" });
    await stage.publish(never);
    expect(readPendingActivation(installation.work)).toMatchObject({
      sessionId: "session-1",
      correlationId: "update-correlation",
      fromVersion: OLD,
      targetVersion: NEW,
    });
    expect(subject.isPending(mode, "session-1")).toBe(true);
    expect(subject.isPending(mode, "session-2")).toBe(false);
    expect(existsSync(inWork("cache"))).toBe(false);
    expect(existsSync(inWork("result.json"))).toBe(false);
    expect(existsSync(inWork("stage.lock"))).toBe(false);
    expect(readFileSync(inWork("activate.mjs"), "utf8")).toBe(
      "#!/usr/bin/env node\n// activator\n",
    );
    // The `keiko` command is linked straight to it while the folders are switched.
    if (process.platform !== "win32")
      expect(statSync(inWork("activate.mjs")).mode & 0o777).toBe(0o755);
    expect(stageLines()).toEqual([["staged", "none", "update-correlation", undefined]]);
  });

  it.each([
    ["another version", "version-mismatch", "1.2.0", CATALOG, true],
    [
      "another reviewed description",
      "impact-mismatch",
      NEW,
      impactCatalog(impactEntry(NEW, OLD, { userVisibleSummary: "Something else." })),
      true,
    ],
    ["no description", "impact-mismatch", NEW, {}, true],
    ["no coding runtime", "runtime-missing", NEW, CATALOG, false],
  ] as const)(
    "refuses %s, frees the folder and leaves nothing for the next start",
    async (_name, reason, version, catalog, runtime) => {
      const onReviewOutdated = vi.fn();
      const stage = await prepared(stager({ onReviewOutdated }));
      installInto(stage, version, catalog, runtime);
      await expect(stage.publish(never)).rejects.toMatchObject({ reason });
      expect(readPendingActivation(installation.work)).toBeUndefined();
      expect(folders()).toEqual([]);
      expect(existsSync(inWork("stage.lock"))).toBe(false);
      expect(stageLines()).toEqual([
        ["discarded", reason, "update-correlation", expect.any(String)],
      ]);
      // The next check has to read the package again, or it would offer the same mismatch for ever.
      expect(onReviewOutdated.mock.calls).toEqual(reason === "impact-mismatch" ? [[NEW]] : []);
    },
  );

  it("accepts a missing runtime that the running version does not have either", async () => {
    rmSync(join(installation.packageRoot, "node_modules"), { recursive: true });
    const stage = await prepared(stager());
    installInto(stage, NEW, CATALOG, false);
    await expect(stage.publish(never)).resolves.toBeUndefined();
  });

  it("lets the person cancel until the record is written", async () => {
    const stage = await prepared(stager());
    installInto(stage);
    let asked = 0;
    const cancelled = (): boolean => {
      asked += 1;
      // Everything else is done by now: this is the last step before the record.
      expect(existsSync(inWork("activate.mjs"))).toBe(true);
      expect(existsSync(inWork("pending.json"))).toBe(false);
      return true;
    };
    await expect(stage.publish(cancelled)).rejects.toMatchObject({ reason: "cancelled" });
    expect(asked).toBe(1);
    expect(readPendingActivation(installation.work)).toBeUndefined();
    expect(folders()).toEqual([]);
  });

  it("names a write failure as such, with a diagnostic and without a path", async () => {
    const stage = await prepared(stager({ activatorSource: join(root, "missing.js") }));
    installInto(stage);
    await expect(stage.publish(never)).rejects.toMatchObject({ reason: "write-failed" });
    expect(stageLines()).toEqual([
      ["discarded", "write-failed", "update-correlation", "write-failed"],
    ]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      operation: "update.package.stage",
      correlationId: "update-correlation",
    });
    expect(JSON.stringify([events, diagnostics])).not.toContain(root);
  });

  it("removes the npm folder when npm failed, once, and keeps the download for the retry", async () => {
    const stage = await prepared(stager());
    installInto(stage);
    mkdirSync(inWork("cache"));
    await stage.discard("npm-failed");
    await stage.discard("cancelled");
    expect(folders()).toEqual([]);
    expect(existsSync(inWork("cache"))).toBe(true);
    expect(stageLines()).toEqual([
      ["discarded", "npm-failed", "update-correlation", expect.any(String)],
    ]);
  });

  it("drops an earlier prepared update and its folder before it installs another", async () => {
    const first = await prepared(stager());
    installInto(first);
    await first.publish(never);
    const second = await prepared(stager(), { ...REQUEST, sessionId: "session-2" });
    expect(readPendingActivation(installation.work)).toBeUndefined();
    expect(folders()).toEqual([]);
    installInto(second);
    await second.publish(never);
    expect(folders()).toHaveLength(1);
    expect(readPendingActivation(installation.work)?.sessionId).toBe("session-2");
  });

  it("waits while another Keiko prepares an update of the same installation", async () => {
    const first = await prepared(stager());
    installInto(first);
    // Without the first one's lock it would be in after the first look instead of asking on.
    const second = { ...REQUEST, sessionId: "session-2", cancelled: afterFourLooks() };
    await expect(stager().prepare(mode, second)).rejects.toMatchObject({ reason: "cancelled" });
    expect(folders()).toHaveLength(1);
    await first.publish(never);
    expect(folders()).toHaveLength(1);
  });

  it("does not touch an update a start is switching to right now", async () => {
    const first = await prepared(stager());
    installInto(first);
    await first.publish(never);
    writeFileSync(inWork("activate.lock"), `${String(process.pid)} switching`);
    const second = { ...REQUEST, cancelled: afterFourLooks() };
    await expect(stager().prepare(mode, second)).rejects.toMatchObject({ reason: "cancelled" });
    expect(readPendingActivation(installation.work)?.sessionId).toBe(REQUEST.sessionId);
    expect(folders()).toHaveLength(1);
    // How long it waited is in the line, and its own lock is given back.
    expect(events.at(-1)?.extra?.durationMs).toBeGreaterThan(0);
    expect(existsSync(inWork("stage.lock"))).toBe(false);
  });

  it("keeps a published version whatever fails after it", async () => {
    const stage = await prepared(stager());
    installInto(stage);
    await stage.publish(never);
    await stage.discard("npm-failed");
    expect(folders()).toHaveLength(1);
    expect(readPendingActivation(installation.work)).toBeDefined();
    expect(stageLines()).toHaveLength(1);
  });

  it("covers no installation but one of npm", async () => {
    const subject = stager();
    const yarn = { ...mode, packageManager: "yarn" as const };
    expect(subject.covers(mode)).toBe(true);
    expect(subject.covers(yarn)).toBe(false);
    expect(await subject.prepare(yarn, REQUEST)).toBeUndefined();
    expect(await subject.otherPorts(yarn)).toEqual([]);
    // Below no global folder of npm there is no installation whose folder could be moved.
    await subject.announce(join(root, "project", "node_modules", "@oscharko-dev", "keiko"), 1);
    await subject.announce(undefined, 1);
    expect(existsSync(installation.work)).toBe(false);
  });

  it("refuses a work folder it cannot create before npm runs, with the reason in the log", async () => {
    writeFileSync(installation.work, "a file of somebody else");
    await expect(stager().prepare(mode, REQUEST)).rejects.toMatchObject({ reason: "write-failed" });
    expect(stageLines()).toEqual([
      ["discarded", "write-failed", "update-correlation", "write-failed"],
    ]);
    expect(diagnostics).toHaveLength(1);
    expect(readFileSync(installation.work, "utf8")).toBe("a file of somebody else");
  });
});

describe("the Keikos of one installation", () => {
  it("names this process with its port, drops ended ones and does not count itself", async () => {
    const subject = stager();
    const ended = inWork("running/2147483000.json");
    writeJson(ended, { pid: 2_147_483_000, port: 1 });
    // A crashed Keiko's number belongs to another live program now, but its port is this one's.
    const reused = inWork(`running/${String(process.ppid)}.json`);
    writeJson(reused, { pid: process.ppid, port: 4100 });
    await subject.announce(installation.packageRoot, 4100);
    expect(JSON.parse(readFileSync(inWork(`running/${String(process.pid)}.json`), "utf8"))).toEqual(
      { pid: process.pid, port: 4100 },
    );
    expect(existsSync(ended)).toBe(false);
    expect(existsSync(reused)).toBe(false);
    expect(await subject.otherPorts(mode)).toEqual([]);
  });

  it("reports what keeps it from doing so, and goes on", async () => {
    mkdirSync(installation.work, { recursive: true });
    writeFileSync(inWork("running"), "");
    await expect(stager().announce(installation.packageRoot, 4100)).resolves.toBeUndefined();
    expect(diagnostics).toHaveLength(1);
    expect(JSON.stringify(diagnostics)).not.toContain(root);
  });
});

describe("the result of a switch", () => {
  const RESULT = {
    schemaVersion: 1,
    sessionId: "session-1",
    correlationId: "update-correlation",
    fromVersion: OLD,
    targetVersion: NEW,
    outcome: "not-activated",
    reason: "files-in-use",
    failureCode: "EBUSY",
    durationMs: 12,
  };

  it("is reported once, only to the Keiko that prepared the update, and logged with its cause", () => {
    writeJson(inWork("result.json"), RESULT);
    const subject = stager();
    expect(taken(subject, "session-2")).toBeUndefined();
    expect(taken(subject, undefined)).toBeUndefined();
    expect(() => {
      subject.takeResult(mode, "session-1", () => {
        throw new Error("the session could not be saved");
      });
    }).toThrow();
    expect(events).toEqual([]);
    expect(taken(subject, "session-1")).toEqual(RESULT);
    expect(taken(subject, "session-1")).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "update.package.activation",
      correlationId: "update-correlation",
      errorKind: "unavailable",
      extra: { outcome: "not-activated", reason: "files-in-use", failureCode: "EBUSY" },
    });
  });

  it.each([
    ["an unknown outcome", { outcome: "fine" }],
    ["an unknown reason", { reason: "/home/sample" }],
    ["an unknown failure code", { failureCode: "/home/sample" }],
    ["a text as version", { targetVersion: "a b" }],
    ["another schema", { schemaVersion: 2 }],
    ["no duration", { durationMs: undefined }],
  ])("is not believed with %s", (_name, patch) => {
    writeJson(inWork("result.json"), { ...RESULT, ...patch });
    expect(taken(stager(), "session-1")).toBeUndefined();
    expect(events).toEqual([]);
  });
});

describe("removeLeftovers", () => {
  const later = (days: number): PackageUpdateStager =>
    stager({ now: () => Date.now() + days * DAY_MS });

  function leftovers(): void {
    for (const name of ["previous", "s012345", "cache", "review-abc", "running"])
      mkdirSync(inWork(name), { recursive: true });
    for (const name of ["activate.lock", "stage.lock", "activate.mjs"])
      writeFileSync(inWork(name), "");
  }

  it("frees everything of an ended update after a day, but no sign of a running Keiko", async () => {
    leftovers();
    await later(0.9).removeLeftovers(mode);
    expect(readdirSync(installation.work)).toHaveLength(8);
    await later(1.1).removeLeftovers(mode);
    expect(readdirSync(installation.work).sort()).toEqual([
      "activate.lock",
      "running",
      "stage.lock",
    ]);
    expect(diagnostics).toEqual([]);
  });

  it("frees nothing while a prepared version waits", async () => {
    leftovers();
    writeFileSync(inWork("pending.json"), "{");
    await later(30).removeLeftovers(mode);
    expect(readdirSync(installation.work)).toHaveLength(9);
  });

  it.skipIf(process.platform === "win32")(
    "frees nothing while the `keiko` command still leads through the folder",
    async () => {
      leftovers();
      symlinkSync(
        "../lib/node_modules/.keiko-update/activate.mjs",
        join(installation.binDir, "keiko"),
      );
      await later(30).removeLeftovers(mode);
      expect(readdirSync(installation.work)).toHaveLength(8);
    },
  );

  it("does nothing where no update ever was", async () => {
    await later(30).removeLeftovers(mode);
    expect(existsSync(installation.work)).toBe(false);
  });
});
