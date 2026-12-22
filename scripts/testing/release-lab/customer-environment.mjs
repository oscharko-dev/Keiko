import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { platformRuntimePackageName } from "../../release-workspace-policy.mjs";
import { activityLogLines, assertNpmReleaseTarball } from "../../lib/customer-shape-evidence.mjs";
import {
  startCustomerShapeLiteLlmTwin,
  writeCustomerShapeGatewayConfig,
} from "../../lib/customer-shape-litellm-twin.mjs";
import {
  createRepository,
  lifecycle,
  reservePort,
} from "../qualify-coding-workbench-customer-shape.mjs";
import { prepareArtifact } from "./prepare-artifact.mjs";
import { addCodingProject } from "./customer-coding-task.mjs";
import { PROFILES, profileCases, releaseIdentity } from "./customer-receipts.mjs";
import { qualifyPodTurns } from "./customer-pod.mjs";
import {
  qualifyRecovery,
  qualifySmallMachine,
  qualifyWorkbenchBoundary,
} from "./customer-workbench.mjs";

const SCENARIOS = {
  "windows-application-control": qualifyWorkbenchBoundary,
  "macos-seatbelt": qualifyWorkbenchBoundary,
  "workbench-recovery": qualifyRecovery,
  "workbench-memory": qualifySmallMachine,
  "pod-turns": qualifyPodTurns,
};

function assertMacHost() {
  const groups = execFileSync("/usr/bin/id", ["-Gn"], { encoding: "utf8" }).trim().split(/\s+/u);
  const extensions = execFileSync("/usr/bin/systemextensionsctl", ["list"], { encoding: "utf8" });
  if (
    process.getuid() === 0 ||
    groups.includes("admin") ||
    extensions.includes("com.oscharko.keiko.runtime-monitor")
  ) {
    throw new Error("macOS case requires a standard account and no Keiko system extension");
  }
}

function installation(root, test, stage) {
  const out = join(root, "consumer");
  if (test.file !== "staged") return prepareArtifact({ out, from: "npm", source: test.version });
  assertNpmReleaseTarball(stage.archive, stage.sha256);
  return prepareArtifact({ out, from: "tarball", source: stage.archive, sha256: stage.sha256 });
}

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

async function setupProduct(root, profile, artifact, twin) {
  const stateDir = join(root, "state");
  const config = join(root, "gateway.json");
  const repository = join(root, "project");
  const port = await reservePort();
  const pairingSecret = randomBytes(32).toString("hex");
  writeCustomerShapeGatewayConfig(config, twin.baseUrl, {
    pod: profile === "pod-turns",
    recovery: profile === "workbench-recovery",
  });
  createRepository(repository, "https://code.example.invalid/team/synthetic.git");
  if (profile === "windows-application-control") addCodingProject(repository);
  const cli = lifecycle(artifact.installDir, stateDir, port, config, pairingSecret, {
    npmRuntime: true,
  });
  let running = false;
  return {
    profile,
    stateDir,
    repository,
    pairingSecret,
    twin,
    port,
    start() {
      running = true;
      cli("start");
    },
    stop() {
      if (!running) return;
      cli("stop");
      running = false;
    },
  };
}

async function exercise(root, profile, artifact) {
  const twin = await startCustomerShapeLiteLlmTwin({
    pod: profile === "pod-turns",
    recovery: profile === "workbench-recovery",
  });
  let context;
  try {
    context = await setupProduct(root, profile, artifact, twin);
    context.start();
    return await SCENARIOS[profile](context);
  } finally {
    try {
      context?.stop();
    } finally {
      await twin.close();
    }
  }
}

const FAILURE_FIELDS = [
  ...["reason", "reasonCode", "errorKind", "outcome", "state", "stage", "code", "launchPhase"],
  ...["verificationOutcome", "resultStatus"],
];
const CLOSED_WORD = /^[A-Za-z0-9_.-]{1,64}$/u;
const FRAME = /^[A-Za-z0-9_@./:-]{1,200}$/u;

/** The body-free warnings and errors of the case's own server; the job deletes its state. */
function failureTimeline(lines) {
  return lines
    .filter(({ level }) => level === "warn" || level === "error")
    .slice(-40)
    .map((line) => {
      const fields = FAILURE_FIELDS.map((name) => [name, line[name] ?? line.extra?.[name]]).filter(
        ([, value]) => typeof value === "string" && CLOSED_WORD.test(value),
      );
      const frames = [line.frames ?? line.extra?.frames ?? []].flat().filter((f) => FRAME.test(f));
      return JSON.stringify({ op: line.op, ...Object.fromEntries(fields), frames });
    });
}

function reportTimeline(stateDir) {
  try {
    process.stderr.write(`${failureTimeline(activityLogLines(stateDir)).join("\n")}\n`);
  } catch {
    process.stderr.write("the installed app left no readable Activity Log\n");
  }
}

async function executeCase({ profile, output, identity, test, stage }) {
  const started = performance.now();
  // AppLocker must decide on the paths produced below the customer profile by the installed app.
  const scratch = profile === "windows-application-control" ? homedir() : tmpdir();
  const root = mkdtempSync(join(realpathSync(scratch), "keiko-customer-lab-"));
  try {
    const artifact = installation(root, test, stage);
    if (artifact.productVersion !== test.version)
      throw new Error("unexpected installed Keiko version");
    if (profile === "macos-seatbelt") assertNoMacProcessSupervisor(artifact);
    const verdict = await exercise(root, profile, artifact);
    const elapsedMs = Math.ceil(performance.now() - started);
    const receipt = {
      ...identity,
      schemaVersion: 1,
      profile,
      file: test.file,
      version: test.version,
      verdict,
      tarballSha256: artifact.tarballSha256,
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
    !Object.hasOwn(PROFILES, profile) ||
    directory === undefined ||
    (archive === undefined) !== (sha256 === undefined)
  ) {
    throw new Error("usage: customer-environment.mjs PROFILE OUTPUT [TARBALL SHA256]");
  }
  if (process.platform !== PROFILES[profile].platform)
    throw new Error("unexpected scenario platform");
  const stage =
    archive === undefined
      ? undefined
      : {
          archive: resolve(archive),
          sha256,
          version: JSON.parse(readFileSync("package.json", "utf8")).version,
        };
  return { profile, output: resolve(directory), identity: releaseIdentity(), stage };
}

const input = inputs();
if (process.platform === "darwin") assertMacHost();
const selectedCase = process.env.KEIKO_CUSTOMER_CASE;
if (selectedCase !== undefined && input.profile !== "windows-application-control") {
  throw new Error("only the Windows policy verifier can select one customer case");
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
