// Release proofs are never CI skips. A tree is the source identity; the staged
// archive is a second, independent identity for installed-package journeys.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { REGISTER_PATH, signatureValid, stepRefusal } from "../../verify-mac-proof.mjs";

export const RELEASE_MAC_CHECKS = Object.freeze([
  "release-mac-runtime-arm64",
  "release-mac-customer-shape",
  "release-mac-native-boundary",
]);

// A release is signed with a key of its own, in a namespace of its own: the key and the namespace
// that answer for a pull request authorize no release.
export const RELEASE_NAMESPACE = "keiko-mac-release";

export function releaseSignature(register, proof) {
  const signers = register.releaseSigners ?? [];
  return signatureValid(proof.text, proof.signature, signers, RELEASE_NAMESPACE);
}

const releaseInputs = [
  ".github/workflows/release.yml",
  ".github/workflows/macos-native-boundary.yml",
  ".github/workflows/coding-workbench-customer-shape.yml",
  "scripts/run-mac-release-proof.mjs",
  "scripts/lib/ci-local/node-release.mjs",
  "scripts/sign-mac-proof.mjs",
  "scripts/lib/digest.mjs",
  "scripts/run-mac-proof.mjs",
  "scripts/lib/mac-proof/guest.mjs",
  "scripts/lib/mac-proof/release.mjs",
  "scripts/lib/mac-proof/yaml.mjs",
  "scripts/verify-mac-proof.mjs",
  "scripts/lib/mac-proof/release-plan.mjs",
  ".github/workflows/portable-assets.yml",
  ".github/workflows/npm-qualification.yml",
  ".github/actions/macos-standard-account/action.yml",
  "package.json",
  "package-lock.json",
  "scripts/testing/qualify-coding-workbench-customer-shape.mjs",
];

export function releaseDefinition(check, read) {
  const sources = [...new Set([check.workflow, ...releaseInputs])].map((path) => [
    path,
    read(path),
  ]);
  return createHash("sha256")
    .update(JSON.stringify(["mac-release-v1", check, sources]))
    .digest("hex");
}

function freshness(at, hours, now) {
  const age = now - Date.parse(at);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24) return "invalid registered lifetime";
  if (!Number.isFinite(age) || age < -300000) return "invalid proof date";
  return age > hours * 3600000 ? "too old" : undefined;
}

function platformRefusal(statement, check) {
  if (statement.guest?.arch !== "arm64" || statement.guest.platform !== "darwin")
    return "requires Apple silicon";
  if (!check.macos || !String(statement.guest.macos).startsWith(check.macos)) return "wrong macOS";
  if (statement.schema !== 3 || statement.check !== check.id) return "wrong release purpose";
  if (statement.result !== "success") return "failed qualification";
  return measuredSteps(statement, check);
}

function measuredSteps(statement, check) {
  if (!Array.isArray(statement.steps) || statement.steps.some((step) => step.outcome !== "success"))
    return "a release step was not measured";
  const reason = stepRefusal(statement.steps, check.steps);
  if (reason) return reason;
  const order = statement.steps.map((step) => step.name);
  return JSON.stringify(order) === JSON.stringify(check.steps)
    ? undefined
    : "release operations out of order";
}

function receiptRefusal(statement) {
  const { receipt, guestCommit } = statement;
  if (!receipt) return "missing Apple silicon runtime receipt";
  if (receipt.productSha256 !== statement.productSha256)
    return "an npm runtime receipt does not match the exact staged release";
  if (!/^[a-f0-9]{40}$/u.test(guestCommit) || receipt.commit !== guestCommit)
    return "another measured checkout";
  if (
    receipt.target !== "macos-arm64" ||
    receipt.productOrigin !== "staged-release" ||
    receipt.admission !== "succeeded"
  )
    return "requires Apple silicon runtime admission of the staged release";
  return undefined;
}

/** Everything that is judged about a statement except who signed it. */
function contentRefusal(input, check, proof) {
  const statement = JSON.parse(proof.text);
  if (statement.tree !== input.tree) return "another tree";
  if (statement.definition !== releaseDefinition(check, input.read))
    return "another definition or workflow inputs";
  if (check.product === "staged-root" && statement.productSha256 !== input.productSha256)
    return "staged npm package digest differs. Earlier evidence is invalid for these bytes. Repeat Mac qualification and signing on the current archive.";
  const receiptIssue =
    check.purpose === "fresh-npm-runtime" ? receiptRefusal(statement) : undefined;
  return (
    freshness(statement.at, input.register.maxAgeHours, input.now) ??
    platformRefusal(statement, check) ??
    receiptIssue
  );
}

function releaseRefusal(input, check, proof) {
  if (!proof) return "missing signed proof";
  if (!releaseSignature(input.register, proof)) return "no registered key signed it";
  return contentRefusal(input, check, proof);
}

function issue(input, id, judge) {
  try {
    const found = input.register.releaseChecks.filter((entry) => entry.id === id);
    if (found.length !== 1) return "missing or ambiguous release register entry";
    const check = found[0];
    const expected = id === "release-mac-native-boundary" ? "checkout" : "staged-root";
    if (check.product !== expected || check.target !== "macos-arm64")
      return "wrong registered input";
    const proof = input.proofs?.[id];
    return proof ? judge(input, check, proof) : "missing signed proof";
  } catch {
    return "unreadable statement or workflow inputs";
  }
}

function accepted(input, judge) {
  if (!/^[\da-f]{40}$/u.test(input.tree) || !/^[\da-f]{64}$/u.test(input.productSha256))
    throw new Error("release Mac proof requires the exact Git tree and package digest");
  const failures = [];
  const statements = {};
  for (const id of RELEASE_MAC_CHECKS) {
    const reason = issue(input, id, judge);
    if (reason) failures.push(id + " — " + reason);
    else statements[id] = JSON.parse(input.proofs[id].text);
  }
  if (failures.length) throw new Error("Mac release qualification refused: " + failures.join(", "));
  return statements;
}

export function requireReleaseProofs(input) {
  return accepted(input, releaseRefusal);
}

/** Asked before a statement is signed, so that nobody is asked to sign what would be refused. */
export function requireReleaseContent(input) {
  return accepted(input, contentRefusal);
}

// The checkout supplies authority even when the proof transport is untrusted.
// The owner-approved signer register is never read out of a submitted proof.
export function checkStagedRoot({ git, productSha256, proofPath, now = Date.now() }) {
  const tree = git(["rev-parse", "HEAD^{tree}"]).trim();
  const register = JSON.parse(git(["show", "HEAD:" + REGISTER_PATH]));
  let proofs;
  if (proofPath) {
    try {
      proofs = JSON.parse(readFileSync(proofPath, "utf8"));
    } catch {
      throw new Error(
        "missing or unreadable signed Mac release proofs for " + RELEASE_MAC_CHECKS.join(", "),
      );
    }
  }
  const files = new Map();
  const read = (path) => {
    if (!files.has(path)) files.set(path, git(["show", "HEAD:" + path]));
    return files.get(path);
  };
  return requireReleaseProofs({ tree, register, read, productSha256, proofs, now });
}
