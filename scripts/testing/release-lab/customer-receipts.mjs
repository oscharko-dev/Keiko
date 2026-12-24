import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { labVersion } from "./run.mjs";

const SHA256 = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const POSITIVE_ID = /^[1-9]\d*$/u;

// `reference` names a published release that already passes the profile. The two AppLocker profiles
// have none yet. npm 1.7.2 is their negative control: Windows refuses its supervisor synchronously
// and the run ends at its start, and its browser start ends at its own limit.
export const PROFILES = Object.freeze({
  "windows-application-control": {
    negative: { version: "1.7.2", verdict: "supervisor-blocked" },
    positive: "process-guard-unavailable",
    platform: "win32",
    // The same journey on further machines: one with an installed Docker that does not run, one
    // whose protection software removed the helper from the installation, one whose policy also
    // covers scripts, which puts PowerShell into Constrained Language Mode, and one whose policy
    // allows the programs of the runtime package. npm 1.7.2 is guarded there and still refuses every
    // edit of its coding task. The last machine allows them too, and only the program that reads
    // project files is gone.
    conditions: {
      "container-stopped": { negative: "supervisor-blocked" },
      "helper-missing": { negative: "runtime-unavailable" },
      "script-rules": { negative: "supervisor-blocked" },
      "programs-allowed": { negative: "edits-refused", positive: "process-guard-active" },
      "reader-missing": { negative: "runtime-unavailable", positive: "process-guard-active" },
    },
  },
  // Start, browser, second start, stop and the chosen model after a restart, as the same standard
  // account, once more while AppLocker controls scripts. Its job proves that language mode itself.
  "windows-daily-start": {
    negative: {
      version: "1.7.2",
      verdict: "browser-not-opened+second-browser-not-opened",
    },
    positive: "daily-start-complete",
    platform: "win32",
    conditions: { "script-rules": { negative: "browser-not-opened+second-start-refused" } },
  },
  // The coding task in the window up to its end: the change is committed and pushed to a Git server
  // that asks for a login, while AppLocker refuses the supervisor.
  "windows-publish": {
    negative: { version: "1.7.2", verdict: "publish-full-access-task-unfinished" },
    positive: "commit-on-server",
    platform: "win32",
  },
  // The same task on a person's own PC: no application control, and Node.js from its official
  // installer, whose folder a standard account cannot share with the sandbox. The second state is
  // the same PC after an administrator shared that folder. The process guard has to work in both.
  // npm 1.7.2 is refused its first check in the first and passes the second: only the rights decide.
  "windows-ordinary-pc": {
    negative: { version: "1.7.2", verdict: "publish-full-access-checks-unavailable" },
    positive: "commit-on-server",
    platform: "win32",
    conditions: { "shared-node": { negative: "commit-on-server" } },
  },
  // A read-only task and the coding task, both under Seatbelt, without any container program.
  "macos-seatbelt": { reference: "1.7.2", positive: "seatbelt", platform: "darwin" },
  "macos-daily-start": {
    reference: "1.7.2",
    positive: "daily-start-complete",
    platform: "darwin",
  },
  "workbench-recovery": {
    negative: { version: "1.7.1", verdict: "successor-refused" },
    reference: "1.7.2",
    positive: "successor-succeeded",
    platform: "darwin",
  },
  "pod-turns": {
    negative: { version: "1.7.1", verdict: "authority-limit" },
    reference: "1.7.2",
    positive: "120-turns-completed",
    platform: "linux",
  },
  "workbench-memory": {
    negative: { version: "1.7.0", verdict: "memory-admission-wait" },
    reference: "1.7.2",
    positive: "low-memory-succeeded",
    platform: "win32",
  },
});

// Another program answers in place of each program of ours, or its start is refused; the job counts
// the starts. No profile of the gate: a release does not wait for these long answers.
const MEASUREMENTS = Object.freeze({
  "windows-replaced-programs": {
    negative: { version: "1.7.2", verdict: "works-without-programs" },
    positive: "works-without-programs",
    platform: "win32",
  },
  // A PC whose other programs leave two or half a gibibyte of memory.
  "workbench-little-memory": {
    negative: { version: "1.7.2", verdict: "start-held" },
    positive: "starts-with-little-memory",
    platform: "win32",
  },
  // A run that breaks in the middle, and what the person can do afterwards in the same window.
  "windows-run-recovery": {
    negative: { version: "1.7.2", verdict: "stuck-after-a-break" },
    positive: "works-on-after-a-break",
    platform: "win32",
  },
});

export function customerProfile(profile) {
  const known = [PROFILES, MEASUREMENTS].find((set) => Object.hasOwn(set, profile));
  if (known === undefined) throw new Error("unknown customer environment profile");
  return known[profile];
}

export function profileCases(profile, stagedVersion) {
  const { negative, positive, reference, conditions = {} } = customerProfile(profile);
  if (stagedVersion !== undefined) {
    const staged = { version: stagedVersion, verdict: positive };
    return [
      { file: "staged", ...staged },
      ...Object.entries(conditions).map(([condition, { positive: verdict = positive }]) => ({
        file: `staged-${condition}`,
        condition,
        ...staged,
        verdict,
      })),
    ];
  }
  return [
    ...(negative === undefined ? [] : [{ file: "negative", ...negative }]),
    ...Object.entries(conditions).map(([condition, { negative: verdict }]) => ({
      file: `negative-${condition}`,
      condition,
      version: negative?.version ?? reference,
      verdict,
    })),
    ...(reference === undefined
      ? []
      : [{ file: "reference", version: reference, verdict: positive }]),
  ];
}

/** The version a packed root archive carries. A bare name keeps a drive letter from reading as a host. */
export function archiveVersion(archive) {
  const manifest = execFileSync("tar", ["-xOf", basename(archive), "package/package.json"], {
    cwd: dirname(archive),
    encoding: "utf8",
  });
  return JSON.parse(manifest).version;
}

// A calibration can spare the macOS runners until the others behave as expected.
const PLATFORM_GROUPS = Object.freeze({
  "windows-and-linux": ["win32", "linux"],
  macos: ["darwin"],
});

/** `all` is the release's complete set; a calibration may dispatch a part of it. */
export function selectedProfiles(selection) {
  if (selection === "all") return Object.keys(PROFILES);
  if (Object.hasOwn(PLATFORM_GROUPS, selection)) {
    return Object.keys(PROFILES).filter((profile) =>
      PLATFORM_GROUPS[selection].includes(PROFILES[profile].platform),
    );
  }
  if (!Object.hasOwn(PROFILES, selection)) throw new Error("unknown customer environment profile");
  return [selection];
}

/**
 * What a summary may conclude: `controls` for published releases, `staged` for a release's own
 * archive, `candidate` for an unreleased commit. Only `staged` may approve an archive.
 */
export function summaryLane({ stagedSha256, candidateCommit, selection, refType }) {
  if (candidateCommit !== "") {
    if (refType !== "branch" || stagedSha256 === "" || !COMMIT.test(candidateCommit)) {
      throw new Error("only a branch calibration can qualify a candidate archive");
    }
    return { lane: "candidate", caller: "Customer environment candidate" };
  }
  if (stagedSha256 !== "") {
    if (selection !== "all") {
      throw new Error("a staged release archive requires every customer environment profile");
    }
    return { lane: "staged", caller: "Customer environment release gate" };
  }
  return {
    lane: "controls",
    caller:
      refType === "tag"
        ? "Customer environment reference controls"
        : "Calibrate customer environment controls",
  };
}

/**
 * Where each selected profile's receipts were downloaded. actions/download-artifact unpacks a single
 * matching artifact into the target itself and several into one folder each.
 */
export function profileDirectories(directory, profiles, lane, attempt) {
  if (profiles.length === 1) return [directory];
  const expected = profiles.map((profile) => `customer-${lane}-${attempt}-${profile}`);
  const folders = readdirSync(directory);
  if (folders.length !== expected.length || expected.some((folder) => !folders.includes(folder))) {
    throw new Error("missing or extra customer environment profile artifacts");
  }
  return expected.map((folder) => join(directory, folder));
}

function customerLabVersion() {
  return labVersion([
    ".github/actions/macos-standard-account",
    ".github/workflows/customer-environment-release-gate.yml",
    ".github/workflows/portable-assets.yml",
    ".github/workflows/release.yml",
    ".github/workflows/coding-workbench-customer-shape.yml",
    "scripts/lib/customer-shape-evidence.mjs",
    "scripts/lib/customer-shape-litellm-twin.mjs",
    "scripts/testing/coding-workbench-lab",
    "scripts/testing/qualify-coding-workbench-customer-shape.mjs",
  ]);
}

export function releaseIdentity(env = process.env) {
  const identity = {
    commit: env.GITHUB_SHA,
    runId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
    labVersion: customerLabVersion(),
  };
  if (
    !COMMIT.test(identity.commit) ||
    !POSITIVE_ID.test(identity.runId) ||
    !POSITIVE_ID.test(identity.attempt)
  ) {
    throw new Error("customer environment gate requires a GitHub run identity");
  }
  return identity;
}

function exactKeys(value, template) {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.keys(value).length === Object.keys(template).length &&
    Object.keys(template).every((key) => Object.hasOwn(value, key))
  );
}

export function assertCustomerReceipt(receipt, expected) {
  const { stagedSha256, ...binding } = expected;
  const fields = { ...binding, tarballSha256: "", elapsedMs: 0 };
  if (
    !exactKeys(receipt, fields) ||
    Object.entries(binding).some(([key, value]) => receipt[key] !== value) ||
    typeof receipt.tarballSha256 !== "string" ||
    !SHA256.test(receipt.tarballSha256) ||
    (stagedSha256 !== undefined && receipt.tarballSha256 !== stagedSha256) ||
    !Number.isSafeInteger(receipt.elapsedMs) ||
    receipt.elapsedMs <= 0 ||
    receipt.elapsedMs > 3_600_000
  ) {
    throw new Error("invalid or unexpected customer environment receipt");
  }
  return receipt;
}

export function readCustomerProfile(directory, profile, identity, stage) {
  const cases = profileCases(profile, stage?.version);
  const files = readdirSync(directory);
  if (files.length !== cases.length || cases.some(({ file }) => !files.includes(`${file}.json`))) {
    throw new Error(`missing or extra customer environment receipt for ${profile}`);
  }
  return cases.map(({ file, version, verdict }) =>
    assertCustomerReceipt(JSON.parse(readFileSync(join(directory, `${file}.json`), "utf8")), {
      ...identity,
      schemaVersion: 1,
      profile,
      file,
      version,
      verdict,
      buildCommit: stage?.buildCommit ?? "published",
      stagedSha256: stage?.sha256,
    }),
  );
}
