import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { URL } from "node:url";
import { isLabEntryPoint } from "../entry-point.mjs";
import {
  isTrustedProvisionedUsearchFile,
  provisionedUsearchBinaryPath,
} from "../../../provision-usearch.mjs";
import { startAndSearch } from "../../../smoke-portable-ripgrep.mjs";
import {
  usearchRuntimeApproval,
  usearchRuntimeTargetKey,
} from "../../../../packages/keiko-local-knowledge/src/retrieval/usearch-runtime-manifest.ts";
import {
  ripgrepProvisionedBinaryPath,
  ripgrepRuntimeApproval,
  ripgrepRuntimeTargetKey,
  RIPGREP_BINARY_MAX_BYTES,
  verifyRipgrepExecutable,
} from "../../../../packages/keiko-server/src/coding-runtime/ripgrepRuntime.ts";
import {
  registerProblems,
  releaseBlockers,
  REGISTER_PATH,
} from "../../../check-instrument-register.mjs";
import { check, failureCode, mustReject } from "../desktop/proof.mjs";
import { coordinates, exactJob, executed, listed } from "../publication/capture.mjs";
import { digest, directory, json } from "../workbench/evidence.mjs";
import {
  copyVerifiedCapture,
  header,
  readJson,
  repo,
  recordReceipt,
  requireFreshReceipt,
} from "./installed.mjs";
import { registrationProblems } from "./registration.mjs";

const checkoutRelease = {
  tree: "055dabef81916472970f57d6e2e25f5af4b8fd88",
  ci: { id: 50643209520, sha: "69e09a71edbfa5164aacbb7665107ec03d60dfda", path: "ci.yml" },
  portable: {
    id: 50647984814,
    sha: "a45e891f50028f0abb61d29681695532c25eec42",
    path: "portable-assets.yml",
  },
};
const checkoutCapturePin = "56aa5ca256208931e7103ae8df9d5f9af02041d6b4414cfacdb2a2bae2460f3d";

// With a pull-request base set, the performance gates skip the ruler digest check for an
// untouched toolchain. A release judgment always makes it. Windows names are case-insensitive.
function childEnvironment() {
  const inherited = Object.entries(process.env).filter(
    ([name]) => name.toUpperCase() !== "KEIKO_PERF_EVIDENCE_BASE_REF",
  );
  return { ...Object.fromEntries(inherited), KEIKO_OS_KEYCHAIN: "off" };
}

function runNode(args, timeout) {
  const run = spawnSync(process.execPath, args, {
    cwd: repo,
    stdio: "ignore",
    env: childEnvironment(),
    timeout,
    killSignal: "SIGKILL",
  });
  return run.status === 0 && !run.error && !run.signal;
}

// A bound for a hung gate only.
export function runGate(args, timeout = 30 * 60_000) {
  return runNode(args, timeout);
}

export function approvedCheckoutRun(run, target, commit) {
  const { repository, sha } = coordinates(run);
  check(
    repository === "oscharko-dev/Keiko" &&
      run.id === target.id &&
      run.run_attempt === 1 &&
      sha === target.sha &&
      run.path === ".github/workflows/" + target.path &&
      run.status === "completed" &&
      run.conclusion === "success",
    "checkout-hosted-run",
  );
  check(commit.sha === sha && commit.tree?.sha === checkoutRelease.tree, "checkout-hosted-tree");
}

export function requiredCheckoutSteps(job, names) {
  executed(job);
  let previous = 0;
  for (const name of names) {
    const steps = job.steps.filter((step) => step.name === name);
    check(
      steps.length === 1 &&
        steps[0].status === "completed" &&
        steps[0].conclusion === "success" &&
        Number.isSafeInteger(steps[0].number) &&
        steps[0].number > previous,
      "checkout-hosted-step-missing",
    );
    previous = steps[0].number;
  }
}

function checkoutRunIdentity({ id, run_attempt, head_sha, path, event, status, conclusion }) {
  return [id, run_attempt, head_sha, path, event, status, conclusion];
}

function checkoutJobIdentity({
  id,
  name,
  run_id,
  run_attempt,
  head_sha,
  status,
  conclusion,
  steps,
}) {
  const observations = steps
    .map(({ number, name, status, conclusion }) => [number, name, status, conclusion])
    .sort((a, b) => a[0] - b[0]);
  return [id, name, run_id, run_attempt, head_sha, status, conclusion, observations];
}

function checkoutCaptureDigest(runs, jobs) {
  return digest(
    JSON.stringify({
      runs: runs.map(checkoutRunIdentity),
      jobs: jobs.toSorted((a, b) => a.id - b.id).map(checkoutJobIdentity),
    }),
  );
}

function provisionedCheckoutJob(portable, portableJobs) {
  const native = exactJob(
    portableJobs,
    portable,
    "Stage and smoke portable asset (macos-arm64)",
    1,
  );
  requiredCheckoutSteps(native, [
    "Install dependencies",
    "Provision the pinned USearch native addon",
    "Provision the pinned ripgrep runtime",
    "Stage stable unsigned runtime for Keiko release trust",
    "Functionally smoke the staged USearch addon",
    "Functionally smoke the staged ripgrep executable",
  ]);
  return native;
}

function checkHostedCheckout({ ci, portable, ciCommit, portableCommit, ciJobs, portableJobs }) {
  approvedCheckoutRun(ci, checkoutRelease.ci, ciCommit);
  approvedCheckoutRun(portable, checkoutRelease.portable, portableCommit);
  const core = exactJob(ciJobs, ci, "Core quality", 1);
  const build = exactJob(ciJobs, ci, "Build, scan, SBOM, smoke", 1);
  requiredCheckoutSteps(core, [
    "Run npm ci --ignore-scripts",
    "Run npm run typecheck",
    "Run npm run lint",
    "Run npm run format:check",
    "Activity Log implementation gate",
  ]);
  requiredCheckoutSteps(build, [
    "Run npm ci --ignore-scripts",
    "Build",
    "Prepare packaged CLI and UI assets",
  ]);
  const shards = Array.from({ length: 6 }, (_, index) =>
    exactJob(ciJobs, ci, `Coverage shard (packages ${index + 1}/6)`, 1),
  );
  for (const coverage of shards) {
    requiredCheckoutSteps(coverage, [
      "Run npm ci --ignore-scripts",
      "Provision the USearch HNSW runtime (Epic",
      "Measure package coverage shard",
    ]);
  }
  const native = provisionedCheckoutJob(portable, portableJobs);
  const captureSha256 = checkoutCaptureDigest([ci, portable], [core, build, ...shards, native]);
  check(captureSha256 === checkoutCapturePin, "checkout-hosted-capture");
  return {
    core: core.id,
    build: build.id,
    native: native.id,
    coverageShards: shards.length,
    captureSha256,
  };
}

function approvedCheckoutUsearch(provisioned) {
  const approval = usearchRuntimeApproval(usearchRuntimeTargetKey(process.platform, process.arch));
  const path = provisionedUsearchBinaryPath(provisioned, process.platform, process.arch);
  check(
    path && approval && isTrustedProvisionedUsearchFile(path, approval.binarySha256),
    "checkout-usearch-not-provisioned",
  );
  return { path, approval };
}

function approvedCheckoutRipgrep(provisioned) {
  const target = ripgrepRuntimeTargetKey(process.platform, process.arch);
  const approval = ripgrepRuntimeApproval(target);
  check(approval, "checkout-ripgrep-host-unsupported");
  const path = ripgrepProvisionedBinaryPath(provisioned, target);
  check(verifyRipgrepExecutable(path, target).ok, "checkout-ripgrep-not-provisioned");
  return { path, approval };
}

// A loaded addon stays mapped until its process ends, and Windows refuses to delete a mapped
// file, so the copy in scratch is loaded by a child that has exited before the cleanup.
export function smokeUsearch(file, version) {
  const smoke = new URL("../../../smoke-portable-usearch.mjs", import.meta.url).href;
  const source =
    "import { loadAndSearch } from " +
    JSON.stringify(smoke) +
    "; loadAndSearch(process.argv[1], process.argv[2]);";
  const passed = runNode(["--input-type=module", "--eval", source, file, version], 5 * 60_000);
  check(passed, "checkout-usearch-smoke");
}

export function runProvisionedCheckoutTools(provisioned, root) {
  const usearch = approvedCheckoutUsearch(provisioned);
  const ripgrep = approvedCheckoutRipgrep(provisioned);
  const addon = copyVerifiedCapture(
    { file: usearch.path, sha256: usearch.approval.binarySha256 },
    join(root, basename(usearch.path)),
    { maximum: 64 * 1024 ** 2, code: "checkout-usearch-bytes" },
  );
  const executable = copyVerifiedCapture(
    { file: ripgrep.path, sha256: ripgrep.approval.binarySha256 },
    join(root, basename(ripgrep.path)),
    { maximum: RIPGREP_BINARY_MAX_BYTES, code: "checkout-ripgrep-bytes", executable: true },
  );
  smokeUsearch(addon.file, usearch.approval.version);
  startAndSearch(executable.file, ripgrep.approval);
  return {
    usearchSha256: usearch.approval.binarySha256,
    ripgrepSha256: ripgrep.approval.binarySha256,
  };
}

export async function rejectUncheckedCheckout(root, capture, nativeId, provisioned) {
  const missing = join(root, "unprovisioned");
  mkdirSync(missing, { mode: 0o700 });
  await mustReject("checkout-usearch-not-provisioned", () => approvedCheckoutUsearch(missing));
  await mustReject("checkout-ripgrep-not-provisioned", () => approvedCheckoutRipgrep(missing));
  const { path, approval } = approvedCheckoutRipgrep(provisioned);
  const original = approval.binarySha256;
  const sha256 = (original[0] === "0" ? "1" : "0") + original.slice(1);
  await mustReject("checkout-ripgrep-bytes", () =>
    copyVerifiedCapture({ file: path, sha256 }, join(missing, basename(path)), {
      maximum: RIPGREP_BINARY_MAX_BYTES,
      code: "checkout-ripgrep-bytes",
      executable: true,
    }),
  );
  const step = "Provision the pinned ripgrep runtime";
  const portableJobs = capture.portableJobs.map((job) =>
    job.id === nativeId ? { ...job, steps: job.steps.filter(({ name }) => name !== step) } : job,
  );
  await mustReject("checkout-hosted-step-missing", () =>
    checkHostedCheckout({ ...capture, portableJobs }),
  );
  const portableCommit = { ...capture.portableCommit, tree: { sha: "0".repeat(40) } };
  await mustReject("checkout-hosted-tree", () =>
    checkHostedCheckout({ ...capture, portableCommit }),
  );
}

export async function checkoutGates({ evidence, root }) {
  const ci = directory(evidence, "ci");
  const portable = directory(evidence, "portable");
  const capture = {
    ci: json(ci, "run.json"),
    portable: json(portable, "run.json"),
    ciCommit: json(ci, "commit.json"),
    portableCommit: json(portable, "commit.json"),
    ciJobs: listed(ci, "jobs"),
    portableJobs: listed(portable, "jobs"),
  };
  const hosted = checkHostedCheckout(capture);
  const provisioned = directory(evidence, "provisioned");
  const native = runProvisionedCheckoutTools(provisioned, root);
  await rejectUncheckedCheckout(root, capture, hosted.native, provisioned);
  return {
    status: "passed",
    negativeControl: "passed",
    checkoutGates: { ...checkoutRelease, hosted, native },
  };
}

const gates = new Map([
  [
    "perf-coding-runtime",
    ["check:perf-evidence:coding-runtime", "scripts/coding-runtime-performance-gate.mjs"],
  ],
  [
    "perf-tool-catalog",
    ["check:tool-catalog-performance", "scripts/check-tool-catalog-performance.mjs"],
  ],
  [
    "perf-editor-d12",
    ["check:perf-evidence:editor", "scripts/perf-evidence-gate.mjs", "--target", "editor"],
  ],
  [
    "perf-workspace",
    ["check:perf-evidence:workspace", "scripts/perf-evidence-gate.mjs", "--target", "workspace"],
  ],
]);

export function gateState(id, scripts, run = runGate) {
  const [script, ...args] = gates.get(id);
  check(scripts[script] === "node " + args.join(" "), "measurement-command-drift");
  return run(args);
}

export function critical(register) {
  check(registerProblems(register, repo).length === 0, "invalid-register");
  const entries = register.instruments.filter((entry) => entry.releaseCritical);
  check(
    entries.length === gates.size && entries.every((entry) => gates.has(entry.id)),
    "measurement-set",
  );
  return entries;
}

export function judgment(entry, automated, today) {
  const blocked = releaseBlockers({ instruments: [entry] }, today).length > 0;
  const verified = entry.verification.lastVerified;
  const current = verified !== null && verified <= today && !blocked;
  return {
    id: entry.id,
    status: entry.status,
    verified,
    current,
    automated,
    passed: automated === true && current,
  };
}

function accept(result) {
  check(result.passed === true, "measurement-not-qualified");
}

// Exercise the register's own date arithmetic on an isolated copy. The fictional released
// baseline exists only inside this self-test. A real decision always uses the untouched register.
export async function distinguish(entry) {
  const ready = {
    ...entry,
    status: "released",
    verification: { lastVerified: "2024-02-28", intervalDays: 1 },
  };
  const day = "2024-02-29";
  accept(judgment(ready, true, day));
  await mustReject("measurement-not-qualified", () =>
    accept(judgment({ ...ready, status: "provisional" }, true, day)),
  );
  await mustReject("measurement-not-qualified", () => accept(judgment(ready, true, "2024-03-01")));
  await mustReject("measurement-not-qualified", () => accept(judgment(ready, false, day)));
}

export function allPassed(rows) {
  return rows.every((row) => row.passed);
}

// The command line passes neither argument: the gates and the register entries as committed. A test
// hands in calibrated entries, because a verdict that is never reached cannot be observed.
export async function rehearsal(run = runGate, calibrate = (entry) => entry) {
  const version = header("critical-measurement-rehearsal", "release-lab-critical-rehearsal");
  const today = new Date().toISOString().slice(0, 10);
  check(registrationProblems().length === 0, "register-extension");
  const register = readJson(join(repo, REGISTER_PATH));
  const entries = critical(register);
  const { scripts } = readJson(join(repo, "package.json"));
  const rows = [];
  for (const entry of entries) {
    await distinguish(entry);
    rows.push(judgment(calibrate(entry), gateState(entry.id, scripts, run), today));
  }
  return {
    ...version,
    id: "LAB-0081",
    today,
    rows,
    negativeControl: "passed",
    passed: allPassed(rows),
  };
}

if (isLabEntryPoint(import.meta.url)) {
  try {
    check(process.argv.length === 4 && process.argv[2] === "--out", "rehearsal-output");
    requireFreshReceipt(process.argv[3]);
    const result = await rehearsal();
    recordReceipt(process.argv[3], result);
    process.exitCode = result.passed ? 0 : 1;
    process.stdout.write(
      result.passed ? "PASS critical measurements\n" : "FAIL unqualified critical measurements\n",
    );
  } catch (error) {
    process.stderr.write("FAIL measurement rehearsal unavailable " + failureCode(error) + "\n");
    process.exitCode = 2;
  }
}
