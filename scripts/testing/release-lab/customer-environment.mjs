import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { platformRuntimePackageName } from "../../release-workspace-policy.mjs";
import { startCustomerShapeLiteLlmTwin } from "../../lib/customer-shape-litellm-twin.mjs";
import { qualifyDailyStart } from "./customer-daily-start.mjs";
import { assertMacHost } from "./customer-mac-host.mjs";
import { installRequestedPackage } from "./customer-package.mjs";
import { reportTimeline, setupProduct } from "./customer-product.mjs";
import {
  archiveVersion,
  customerProfile,
  profileCases,
  releaseIdentity,
} from "./customer-receipts.mjs";
import { qualifyPodTurns } from "./customer-pod.mjs";
import { qualifyLittleMemory } from "./customer-low-memory.mjs";
import { qualifyPublish } from "./customer-publish.mjs";
import { qualifyReplacedPrograms } from "./customer-replaced-programs.mjs";
import { qualifyRunRecovery } from "./customer-run-recovery.mjs";
import {
  qualifyRecovery,
  qualifySmallMachine,
  qualifyWorkbenchBoundary,
} from "./customer-workbench.mjs";
import { judgeScriptAnswers } from "./script-answers.mjs";

const WINDOWS_ACCOUNT_PROFILES = new Set([
  "windows-application-control",
  "windows-daily-start",
  "windows-publish",
  "windows-ordinary-pc",
  "windows-replaced-programs",
  "windows-run-recovery",
]);
const SCENARIOS = {
  "windows-application-control": (context) => qualifyWorkbenchBoundary(context, judgeScriptAnswers),
  "windows-daily-start": qualifyDailyStart,
  "windows-publish": qualifyPublish,
  "windows-ordinary-pc": (context) => qualifyPublish(context, { guarded: true }),
  "windows-replaced-programs": qualifyReplacedPrograms,
  "windows-run-recovery": qualifyRunRecovery,
  "macos-seatbelt": qualifyWorkbenchBoundary,
  "macos-daily-start": qualifyDailyStart,
  "workbench-recovery": qualifyRecovery,
  "workbench-memory": qualifySmallMachine,
  "workbench-little-memory": qualifyLittleMemory,
  "pod-turns": qualifyPodTurns,
};

function assertNoMacProcessSupervisor(artifact) {
  const packageName = platformRuntimePackageName(`macos-${process.arch}`);
  const root = join(artifact.installDir, "node_modules");
  const platformPackages = [
    join(root, packageName),
    join(root, "@oscharko-dev", "keiko", "node_modules", packageName),
  ].filter((entry) => existsSync(join(entry, "package.json")));
  if (
    platformPackages.length !== 1 ||
    existsSync(join(platformPackages[0], "runtime", "native", "keiko-runtime-supervisor"))
  ) {
    throw new Error(
      "the macOS case needs the installed runtime without a Keiko process supervisor",
    );
  }
}

/** The program each condition takes away, as protection software does with an unsigned file. */
const REMOVED_PROGRAMS = Object.freeze({
  "helper-missing": "keiko-runtime-supervisor.exe",
  "reader-missing": "keiko-secure-workspace-read.exe",
});

function removeProgram(artifact, name) {
  const root = join(artifact.installDir, "node_modules");
  const found = readdirSync(root, { recursive: true }).filter((entry) => basename(entry) === name);
  if (found.length !== 1) throw new Error(`expected one installed ${name} to remove`);
  rmSync(join(root, found[0]));
}

async function exercise(root, profile, artifact, condition) {
  const twin = await startCustomerShapeLiteLlmTwin({
    pod: profile === "pod-turns",
    recovery: profile === "workbench-recovery",
  });
  let context;
  try {
    const another = async (name) => {
      const folder = join(root, name);
      mkdirSync(folder);
      return setupProduct(folder, profile, artifact, twin);
    };
    context = { ...(await setupProduct(root, profile, artifact, twin)), condition, another };
    // Starting is what a daily start judges.
    if (SCENARIOS[profile] !== qualifyDailyStart) context.start();
    return await SCENARIOS[profile](context);
  } finally {
    try {
      context?.stop();
    } finally {
      await twin.close();
    }
  }
}

async function executeCase({ profile, output, identity, test, stage }) {
  const started = performance.now();
  // A person installs below the own home, and Keiko keeps its state only there. On Windows AppLocker
  // must also decide on exactly these paths.
  const root = mkdtempSync(join(realpathSync(homedir()), "keiko-customer-lab-"));
  try {
    const artifact = installRequestedPackage(join(root, "consumer"), test, stage);
    if (profile === "macos-seatbelt") assertNoMacProcessSupervisor(artifact);
    const removed = REMOVED_PROGRAMS[test.condition];
    if (removed !== undefined) removeProgram(artifact, removed);
    const verdict = await exercise(root, profile, artifact, test.condition);
    const elapsedMs = Math.ceil(performance.now() - started);
    const receipt = {
      ...identity,
      schemaVersion: 1,
      profile,
      file: test.file,
      version: test.version,
      verdict,
      tarballSha256: artifact.tarballSha256,
      buildCommit: stage?.buildCommit ?? "published",
      elapsedMs,
    };
    writeFileSync(join(output, `${test.file}.json`), `${JSON.stringify(receipt, null, 2)}\n`, {
      flag: "wx",
    });
    process.stdout.write(`${profile} ${test.file} ${test.version} ${verdict} ${elapsedMs} ms\n`);
    if (verdict !== test.verdict) throw new Error(`expected ${test.verdict}, received ${verdict}`);
  } finally {
    // Also for a case that met its expectation: the log then names why a control failed.
    reportTimeline(join(root, "state"));
    rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  }
}

function inputs() {
  const [profile, directory, archive, sha256] = process.argv.slice(2);
  if (
    !Object.hasOwn(SCENARIOS, profile) ||
    directory === undefined ||
    (archive === undefined) !== (sha256 === undefined)
  ) {
    throw new Error("usage: customer-environment.mjs PROFILE OUTPUT [TARBALL SHA256]");
  }
  if (process.platform !== customerProfile(profile).platform)
    throw new Error("unexpected scenario platform");
  const stage =
    archive === undefined
      ? undefined
      : {
          archive: resolve(archive),
          sha256,
          version: archiveVersion(resolve(archive)),
          buildCommit: process.env.KEIKO_CUSTOMER_BUILD_COMMIT,
        };
  return { profile, output: resolve(directory), identity: releaseIdentity(), stage };
}

const input = inputs();
if (process.platform === "darwin") assertMacHost();
const selectedCase = process.env.KEIKO_CUSTOMER_CASE;
if (selectedCase !== undefined && !WINDOWS_ACCOUNT_PROFILES.has(input.profile)) {
  throw new Error("only the Windows account script can select one customer case");
}
mkdirSync(input.output, { recursive: selectedCase !== undefined });
const cases = profileCases(input.profile, input.stage?.version).filter(
  ({ file }) => selectedCase === undefined || file === selectedCase,
);
if (cases.length === 0) throw new Error("unknown customer case");
for (const test of cases) {
  await executeCase({ ...input, test });
}
if (process.platform === "darwin") assertMacHost();
