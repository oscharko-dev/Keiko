import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UpdateInstallMode, UpdateSession } from "@oscharko-dev/keiko-contracts";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  impactCatalog,
  impactEntry,
  startTestRegistry,
  type TestRegistry,
} from "./test-support/npm-registry.js";
import type { ServerLogEvent } from "./observability/index.js";
import { detectUpdateInstallMode, type UpdateRuntimeFacts } from "./update-install-mode.js";
import { createUpdateCandidateAuthority } from "./update-candidate-authority.js";
import { createUpdateLocalStateManager } from "./update-local-state.js";
import { installedVersion } from "./update-package-activator.js";
import { packageInstallationAt, type PackageInstallation } from "./update-package-layout.js";
import { NpmUpdateAuthDeniedError } from "./package-source-resolution.js";
import { createPackageUpdates, type PackageUpdates } from "./update-package-updates.js";
import { impactFromCatalog, packageReviewBlocked } from "./update-preflight-impact.js";
import { reportBase, updateAvailableReportFromOutcomes } from "./update-preflight-report.js";
import { fallbackReleaseFromImpact } from "./update-preflight-registry.js";
import { createUpdateSessionManager, type UpdateSessionManager } from "./update-session.js";

// The whole way of an npm update with the real npm, a registry on the loopback interface and a tiny
// package that carries Keiko's name: review, install beside the running version, switch at the
// start, prove. Nothing leaves this machine.

const NAME = "@oscharko-dev/keiko";
const RUNTIME = "@oscharko-dev/keiko-test-runtime";
const OLD = "1.0.0";
const NEW = "1.1.0";
// npm repeats a failed download after ten and sixty seconds.
const QUICK_RETRIES = "fetch-retry-mintimeout=1\nfetch-retry-maxtimeout=1\n";
const TOKEN = ["registry", "token", "of", "a", "test"].join("-");

// Records every call and, for the version named in `broken`, refuses to start.
const CLI = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const [command] = process.argv.slice(2);
if (command === "--version") console.log(version);
appendFileSync(process.env.KEIKO_TEST_CALLS, version + " " + command + "\\n");
const broken = process.env.KEIKO_TEST_CALLS + ".broken";
if (command === "start" && existsSync(broken) && readFileSync(broken, "utf8") === version) process.exit(1);
`;

let root = "";
let registry: TestRegistry;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-journey-")));
  // What the package build does with it: the same module without its types.
  const activator = fileURLToPath(new URL("./update-package-activator.ts", import.meta.url));
  writeFileSync(join(root, "activator.js"), stripTypeScriptTypes(readFileSync(activator, "utf8")));
  registry = await startTestRegistry();
  registry.publish({ name: RUNTIME, version: "1.0.0", files: { "runtime.txt": "runtime" } });
  publishKeiko(OLD);
});

afterEach(async () => {
  await registry.close();
  rmSync(root, { recursive: true, force: true });
});

function publishKeiko(version: string, files: Readonly<Record<string, string>> = {}): void {
  registry.publish({
    name: NAME,
    version,
    manifest: {
      type: "module",
      bin: { keiko: "dist/cli/index.js" },
      optionalDependencies: { [RUNTIME]: "1.0.0" },
    },
    files: {
      "dist/cli/index.js": CLI,
      "release-impact.catalog.json": JSON.stringify(
        impactCatalog(
          impactEntry(OLD, OLD),
          ...(version === OLD ? [] : [impactEntry(version, OLD)]),
        ),
      ),
      ...files,
    },
  });
}

function testEnvironment(patch: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const userConfig = join(root, "user.npmrc");
  if (!existsSync(userConfig))
    writeFileSync(userConfig, `registry=${registry.url}\n${QUICK_RETRIES}`);
  return {
    PATH: [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
    ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
    ...(process.env.PATHEXT === undefined ? {} : { PATHEXT: process.env.PATHEXT }),
    npm_config_userconfig: userConfig,
    KEIKO_TEST_CALLS: join(root, "calls"),
    ...patch,
  };
}

/** Runs the person's own npm. Never synchronously: the registry answers from this same process. */
async function npm(args: readonly string[], prefix: string): Promise<string> {
  const child = spawn("npm", args, {
    cwd: root,
    shell: process.platform === "win32",
    env: {
      ...testEnvironment({ KEIKO_TEST_TOKEN: TOKEN }),
      HOME: root,
      npm_config_cache: join(root, "npm-cache"),
      npm_config_prefix: prefix,
    },
  });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
  const code = await new Promise((resolveExit) => {
    child.once("close", resolveExit);
  });
  const output = Buffer.concat(chunks).toString("utf8");
  if (code !== 0) throw new Error(output);
  return output;
}

async function installOld(folder = "global"): Promise<PackageInstallation> {
  const prefix = join(root, folder);
  await npm(["install", "--global", `${NAME}@${OLD}`], prefix);
  const nodeModules =
    process.platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib/node_modules");
  const installation = packageInstallationAt(join(nodeModules, "@oscharko-dev", "keiko"));
  if (installation === undefined) throw new Error("npm installed to an unexpected place");
  return installation;
}

function modeOf(installation: PackageInstallation): UpdateInstallMode {
  const facts: UpdateRuntimeFacts = {
    packageRoot: installation.packageRoot,
    packageManagerHint: "npm",
    installScope: "global",
  };
  return detectUpdateInstallMode(facts);
}

interface Keiko {
  readonly mode: UpdateInstallMode;
  readonly updates: PackageUpdates;
  readonly session: UpdateSessionManager;
  readonly events: ServerLogEvent[];
  readonly env: NodeJS.ProcessEnv;
  /** Reviews the new version and confirms it, as the update window does. */
  readonly update: () => Promise<void>;
}

/** One running Keiko of `version`; the state directory is shared by all of one test. */
function runningKeiko(
  installation: PackageInstallation,
  version: string,
  env: NodeJS.ProcessEnv = testEnvironment(),
): Keiko {
  const events: ServerLogEvent[] = [];
  const activityLog = { write: (event: ServerLogEvent): void => void events.push(event) };
  const updates = createPackageUpdates({
    env,
    activityLog,
    activatorSource: join(root, "activator.js"),
  });
  const mode = modeOf(installation);
  const authority = createUpdateCandidateAuthority();
  const session = createUpdateSessionManager({
    processEnv: env,
    detector: () => mode,
    currentVersion: () => version,
    candidateAuthority: authority,
    packageStager: updates.stager,
    portableCompletionGate: () => true,
    localState: createUpdateLocalStateManager({ stateDir: join(root, "state") }),
    activityLog,
  });
  session.settleAfterRestart?.(1);
  const update = async (): Promise<void> => {
    const review = await updates.impact.review(mode, NEW, "review-correlation");
    if (review?.status !== "reviewed") throw new Error("the new version was not reviewed");
    const impact = impactFromCatalog(review.catalog, version, NEW);
    const report = updateAvailableReportFromOutcomes(
      reportBase(version, "2026-12-22T00:00:00.000Z"),
      NEW,
      { status: "ok", latestVersion: NEW },
      { status: "unavailable" },
      fallbackReleaseFromImpact(NEW, impact.impact),
      impact,
    );
    const claim = authority.issue(report, mode, "review-correlation");
    if (claim === undefined) throw new Error("the update was not offered");
    session.start({ ...claim, requestId: "update-correlation" }, report);
  };
  return { mode, updates, session, events, env, update };
}

async function settled(session: UpdateSessionManager): Promise<UpdateSession> {
  for (;;) {
    const { activeSession, lastSession } = session.getStatus();
    const current = activeSession ?? lastSession;
    if (current !== undefined && current.phase !== "preparing" && current.phase !== "running")
      return current;
    await new Promise((resolveWait) => {
      setImmediate(resolveWait);
    });
  }
}

function command(installation: PackageInstallation): string {
  return join(installation.binDir, process.platform === "win32" ? "keiko.cmd" : "keiko");
}

/** What `keiko start` does once it found a prepared update. */
function startThroughActivator(
  installation: PackageInstallation,
  env: NodeJS.ProcessEnv,
): Promise<number | null> {
  const child = spawn(
    process.execPath,
    [join(installation.work, "activate.mjs"), "start", "--state-dir", join(root, "state")],
    { env, stdio: "ignore" },
  );
  return new Promise((resolveExit) => {
    child.once("exit", resolveExit);
  });
}

function calls(): readonly string[] {
  return readFileSync(join(root, "calls"), "utf8").trim().split("\n");
}

function lastLine(events: readonly ServerLogEvent[], op: string): ServerLogEvent {
  const event = events.filter((candidate) => candidate.op === op).at(-1);
  if (event === undefined) throw new Error(`no ${op} line`);
  return event;
}

describe("npm update from inside Keiko", { timeout: 60_000 }, () => {
  it("downloads nothing where IT turned in-app updates off", async () => {
    const installation = await installOld();
    publishKeiko(NEW);
    const env = testEnvironment({ KEIKO_UPDATE_MUTATION_DISABLED: "1" });
    const { updates, mode } = runningKeiko(installation, OLD, env);
    const asked = registry.requests.length;
    expect(updates.impact.known(mode, NEW)).toBeUndefined();
    expect(await updates.impact.review(mode, NEW, "review-correlation")).toBeUndefined();
    expect(registry.requests).toHaveLength(asked);
  });

  it("updates, restarts into the new version and leaves a normal npm installation", async () => {
    const installation = await installOld();
    publishKeiko(NEW);
    const before = runningKeiko(installation, OLD);
    await before.update();
    const prepared = await settled(before.session);
    expect(prepared).toMatchObject({ phase: "restart-required", targetVersion: NEW });
    // The running version is untouched until the restart, whatever happens to this computer.
    expect(installedVersion(installation.packageRoot)).toBe(OLD);
    expect(existsSync(join(installation.work, "cache"))).toBe(false);

    expect(await startThroughActivator(installation, before.env)).toBe(0);
    expect(calls()).toEqual([`${NEW} start`]);
    expect(installedVersion(installation.packageRoot)).toBe(NEW);
    expect(existsSync(join(installation.packageRoot, "node_modules", RUNTIME))).toBe(true);

    const after = runningKeiko(installation, NEW);
    expect(after.session.getStatus().lastSession).toMatchObject({
      phase: "succeeded",
      targetVersion: NEW,
    });

    const listed = JSON.parse(await npm(["ls", "--global", "--json"], installation.prefix)) as {
      readonly dependencies: Readonly<Record<string, { readonly version: string }>>;
    };
    expect(Object.keys(listed.dependencies)).toEqual([NAME]);
    expect(listed.dependencies[NAME]?.version).toBe(NEW);
    publishKeiko("1.2.0");
    await npm(["install", "--global", `${NAME}@1.2.0`], installation.prefix);
    expect(installedVersion(installation.packageRoot)).toBe("1.2.0");
    await npm(["uninstall", "--global", NAME], installation.prefix);
    expect(existsSync(installation.packageRoot)).toBe(false);
    expect(existsSync(command(installation))).toBe(false);

    const review = lastLine(before.events, "update.package.review");
    expect(review.correlationId).toBe("review-correlation");
    expectActivityLogProof("update.package.review.outcome", formatActivityLogProofLine(review));
    const stage = lastLine(before.events, "update.package.stage");
    expect(stage).toMatchObject({
      correlationId: "update-correlation",
      extra: { outcome: "staged", reason: "none" },
    });
    expectActivityLogProof("update.package.stage.outcome", formatActivityLogProofLine(stage));
    const activation = lastLine(after.events, "update.package.activation");
    expect(activation).toMatchObject({
      correlationId: "update-correlation",
      extra: { outcome: "activated", fromVersion: OLD, targetVersion: NEW },
    });
    expectActivityLogProof(
      "update.package.activation.outcome",
      formatActivityLogProofLine(activation),
    );
    const evidence = JSON.stringify([...before.events, ...after.events]);
    expect(evidence).not.toContain(root);
    expect(evidence).not.toContain("127.0.0.1");
  });

  it("goes back by itself when the new version does not start and says so", async () => {
    const installation = await installOld();
    publishKeiko(NEW);
    const before = runningKeiko(installation, OLD);
    await before.update();
    await settled(before.session);
    writeFileSync(join(root, "calls.broken"), NEW);
    expect(await startThroughActivator(installation, before.env)).toBe(0);
    expect(calls()).toEqual([`${NEW} start`, `${NEW} stop`, `${OLD} start`]);
    const after = runningKeiko(installation, OLD);
    expect(after.session.getStatus().lastSession).toMatchObject({
      phase: "failed",
      failureReason: "package-activation-failed",
      retryable: true,
    });
    expect(after.session.getStatus().lastSession?.message).toContain("went back");
  });

  it("leaves an update to the person whose sign-in only a variable names, and never hands it to npm", async () => {
    const installation = await installOld();
    publishKeiko(NEW);
    registry.requireToken(TOKEN);
    registry.requests.splice(0);
    const host = registry.url.replace("http:", "");
    writeFileSync(
      join(root, "user.npmrc"),
      `registry=${registry.url}\n${host}:_authToken=\${CORP_NPM_TOKEN}\n`,
    );
    const env = testEnvironment({ CORP_NPM_TOKEN: TOKEN });
    const keiko = runningKeiko(installation, OLD, env);
    expect(await keiko.updates.impact.review(keiko.mode, NEW, "review-correlation")).toEqual({
      status: "refused",
      code: "package-sign-in-required",
    });
    // The refused preparation holds nothing that would stop the next one.
    const request = {
      sessionId: "session",
      correlationId: "update-correlation",
      currentVersion: OLD,
      targetVersion: NEW,
      releaseImpactDigest: "none",
    };
    for (const _try of [1, 2])
      await expect(keiko.updates.stager.prepare(keiko.mode, request)).rejects.toThrow(
        NpmUpdateAuthDeniedError,
      );
    expect(registry.requests).toEqual([]);
    expect(installedVersion(installation.packageRoot)).toBe(OLD);
    expect(JSON.stringify(keiko.events)).not.toContain(TOKEN);
    const refusals = keiko.events.filter(({ op }) => op === "update.package.stage");
    expect(refusals).toHaveLength(2);
    expect(refusals[0]).toMatchObject({
      correlationId: "update-correlation",
      errorKind: "authority-denied",
      extra: { outcome: "discarded", reason: "sign-in" },
    });
  });

  it.each([
    [
      "the registry refuses the sign-in",
      "package-sign-in-required",
      (): void => {
        registry.requireToken(TOKEN);
      },
    ],
    [
      "the package does not match its checksum",
      "package-checksum-mismatch",
      (): void => {
        registry.corrupt(NAME, NEW);
      },
    ],
    [
      "the version has no reviewed description",
      "release-impact-missing",
      (): void => {
        publishKeiko(NEW, { "release-impact.catalog.json": JSON.stringify(impactCatalog()) });
      },
    ],
    [
      "the version changes the command it installs",
      "one-click-ineligible",
      (): void => {
        registry.publish({
          name: NAME,
          version: NEW,
          manifest: { bin: { keiko: "dist/cli/other.js" } },
          files: {},
        });
      },
    ],
  ] as const)("offers the manual way when %s", async (_name, code, prepare) => {
    const installation = await installOld();
    publishKeiko(NEW);
    prepare();
    const keiko = runningKeiko(installation, OLD);
    const review = await keiko.updates.impact.review(keiko.mode, NEW, "review-correlation");
    expect(review).toEqual({ status: "refused", code });
    expect(packageReviewBlocked(code).blockers[0]?.code).toBe(code);
    expect(installedVersion(installation.packageRoot)).toBe(OLD);
    expect(lastLine(keiko.events, "update.package.review").extra).toMatchObject({
      outcome: "refused",
    });
  });

  it("offers the manual way without a network and works again once it is back", async () => {
    const installation = await installOld();
    publishKeiko(NEW);
    const good = readFileSync(join(root, "user.npmrc"), "utf8");
    writeFileSync(join(root, "user.npmrc"), `registry=http://127.0.0.1:1/\n${QUICK_RETRIES}`);
    const keiko = runningKeiko(installation, OLD);
    expect(await keiko.updates.impact.review(keiko.mode, NEW, undefined)).toEqual({
      status: "refused",
      code: "package-download-failed",
    });
    writeFileSync(join(root, "user.npmrc"), good);
    expect(await keiko.updates.impact.review(keiko.mode, NEW, undefined)).toMatchObject({
      status: "reviewed",
    });
  });

  it("names a missing or forbidden npm before anything is changed", async () => {
    const installation = await installOld();
    publishKeiko(NEW);
    const empty = join(root, "empty");
    mkdirSync(empty);
    const keiko = runningKeiko(installation, OLD, testEnvironment({ PATH: empty }));
    expect(await keiko.updates.impact.review(keiko.mode, NEW, undefined)).toEqual({
      status: "refused",
      code: "package-manager-unavailable",
    });
    expect(installedVersion(installation.packageRoot)).toBe(OLD);
  });

  // An administrator account writes everywhere, so the refusal only shows for a standard one.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names a folder this account may not write to before it asks the registry",
    async () => {
      const installation = await installOld();
      publishKeiko(NEW);
      registry.requests.splice(0);
      chmodSync(installation.nodeModules, 0o555);
      try {
        const keiko = runningKeiko(installation, OLD);
        expect(await keiko.updates.impact.review(keiko.mode, NEW, undefined)).toEqual({
          status: "refused",
          code: "package-folder-not-writable",
        });
        expect(registry.requests).toEqual([]);
      } finally {
        chmodSync(installation.nodeModules, 0o755);
      }
    },
  );

  // npm's own default on Windows is such a name: `${APPDATA}\\npm`.
  it("installs beside itself when npm's configured folder cannot be resolved", async () => {
    const installation = await installOld();
    publishKeiko(NEW);
    const env = testEnvironment();
    appendFileSync(join(root, "user.npmrc"), "prefix=${KEIKO_TEST_UNSET}/npm\n");
    const keiko = runningKeiko(installation, OLD, env);
    await keiko.update();
    expect(await settled(keiko.session)).toMatchObject({ phase: "restart-required" });
    expect(await startThroughActivator(installation, env)).toBe(0);
    expect(installedVersion(installation.packageRoot)).toBe(NEW);
  });

  it("updates only the installation it runs from", async () => {
    const mine = await installOld("mine");
    const other = await installOld("other");
    publishKeiko(NEW);
    // npm's own configuration names the other installation.
    const env = testEnvironment({ npm_config_prefix: other.prefix });
    const keiko = runningKeiko(mine, OLD, env);
    await keiko.update();
    await settled(keiko.session);
    expect(await startThroughActivator(mine, env)).toBe(0);
    expect(installedVersion(mine.packageRoot)).toBe(NEW);
    expect(installedVersion(other.packageRoot)).toBe(OLD);
    expect(existsSync(other.work)).toBe(false);
  });

  it("loses nothing when npm is ended in the middle of the download", async () => {
    const installation = await installOld();
    publishKeiko(NEW);
    const keiko = runningKeiko(installation, OLD);
    await keiko.updates.impact.review(keiko.mode, NEW, undefined);
    rmSync(join(installation.work, "cache"), { recursive: true, force: true });
    const stalled = registry.stallArchives();
    await keiko.update();
    await stalled;
    expect(keiko.session.getStatus().activeSession).toMatchObject({ cancelable: true });
    keiko.session.cancel();
    expect(await settled(keiko.session)).toMatchObject({
      phase: "cancelled",
      failureReason: "cancelled",
    });
    expect(installedVersion(installation.packageRoot)).toBe(OLD);
    expect(
      spawnSync(command(installation), ["--version"], {
        encoding: "utf8",
        env: keiko.env,
        shell: process.platform === "win32",
      }).stdout.trim(),
    ).toBe(OLD);

    registry.resumeArchives();
    await keiko.update();
    expect(await settled(keiko.session)).toMatchObject({ phase: "restart-required" });
  });

  it("refuses what npm installed when it is not what was reviewed", async () => {
    const installation = await installOld();
    publishKeiko(NEW);
    const keiko = runningKeiko(installation, OLD);
    await keiko.updates.impact.review(keiko.mode, NEW, undefined);
    // The registry now serves another package under the same version.
    publishKeiko(NEW, {
      "release-impact.catalog.json": JSON.stringify(
        impactCatalog(impactEntry(NEW, OLD, { userVisibleSummary: "Something else." })),
      ),
    });
    rmSync(join(installation.work, "cache"), { recursive: true, force: true });
    await keiko.update();
    expect(await settled(keiko.session)).toMatchObject({
      phase: "failed",
      failureReason: "package-verification-failed",
    });
    expect(lastLine(keiko.events, "update.package.stage").extra).toMatchObject({
      reason: "impact-mismatch",
    });
    expect(installedVersion(installation.packageRoot)).toBe(OLD);
  });

  it("refuses a new version that lost the coding runtime", async () => {
    const installation = await installOld();
    publishKeiko(NEW);
    registry.corrupt(RUNTIME, "1.0.0");
    const keiko = runningKeiko(installation, OLD);
    await keiko.update();
    expect(await settled(keiko.session)).toMatchObject({ phase: "failed" });
    expect(installedVersion(installation.packageRoot)).toBe(OLD);
  });
});
