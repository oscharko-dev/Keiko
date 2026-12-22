import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { labVersion } from "./run.mjs";

const SHA256 = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const POSITIVE_ID = /^[1-9]\d*$/u;

// `reference` names a published release that already passes the profile. Windows application control
// has none yet: npm 1.7.2 carries the fallback, but Windows refuses the supervisor synchronously and
// the run still ends at its start, so 1.7.2 is that profile's negative control.
export const PROFILES = Object.freeze({
  "windows-application-control": {
    negative: { version: "1.7.2", verdict: "supervisor-blocked" },
    positive: "process-guard-unavailable",
    platform: "win32",
  },
  "macos-seatbelt": { reference: "1.7.2", positive: "seatbelt", platform: "darwin" },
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

export function profileCases(profile, stagedVersion) {
  if (!Object.hasOwn(PROFILES, profile)) throw new Error("unknown customer environment profile");
  const { negative, positive, reference } = PROFILES[profile];
  if (stagedVersion !== undefined) {
    return [{ file: "staged", version: stagedVersion, verdict: positive }];
  }
  return [
    ...(negative === undefined ? [] : [{ file: "negative", ...negative }]),
    ...(reference === undefined
      ? []
      : [{ file: "reference", version: reference, verdict: positive }]),
  ];
}

/** `all` is the release's complete set; a calibration may dispatch one profile. */
export function selectedProfiles(selection) {
  if (selection === "all") return Object.keys(PROFILES);
  if (!Object.hasOwn(PROFILES, selection)) throw new Error("unknown customer environment profile");
  return [selection];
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

export function customerLabVersion() {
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
      ...(file === "staged" ? { stagedSha256: stage.sha256 } : {}),
    }),
  );
}
