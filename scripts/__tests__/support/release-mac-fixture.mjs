// The process under test uses its ordinary publisher and SSH verifier. Only the
// Git checkout and proof transport are fixtures. The signing key never leaves tmp.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signText } from "../../sign-mac-proof.mjs";
import { signatureValid } from "../../verify-mac-proof.mjs";
import { RELEASE_NAMESPACE, releaseDefinition } from "../../lib/mac-proof/release.mjs";

const registry = "docs/qa/mac-proof.json";
const purposes = [
  "release-mac-runtime-arm64",
  "release-mac-customer-shape",
  "release-mac-native-boundary",
];

function fixtureKey(directory, name) {
  const file = join(directory, name);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file]);
  return { file, pub: readFileSync(file + ".pub", "utf8").trim() };
}

function statement(check, tree, productSha256) {
  const read = (file) => readFileSync(file, "utf8");
  return {
    schema: 3,
    check: check.id,
    tree,
    definition: releaseDefinition(check, read),
    at: new Date().toISOString(),
    guest: { macos: check.macos + "3.1", arch: "arm64", platform: "darwin" },
    result: "success",
    steps: check.steps.map((name) => ({ name, outcome: "success" })),
    ...(check.product === "staged-root" ? { productSha256 } : {}),
  };
}

// A corrupt proof may still be correctly signed. Check that premise first.
function signedBy(key, statement, namespace) {
  const text = JSON.stringify(statement);
  const signature = signText(text, key.file, namespace);
  if (!signatureValid(text, signature, [key.pub], namespace))
    throw new Error("fixture signing failed");
  return { text, signature };
}

export function signedReleaseFixture(directory, tree, digest, damage = {}, receipt) {
  const own = fixtureKey(directory, "fixture-host");
  const register = JSON.parse(readFileSync(registry, "utf8"));
  const ci = fixtureKey(directory, "fixture-ci");
  register.signers = [ci.pub];
  register.releaseSigners = [own.pub];
  const bundle = {};
  for (const id of purposes) {
    const check = register.releaseChecks.find((item) => item.id === id);
    // `ciAuthority` is what signed a release until the release got a key of its own.
    const { ciAuthority, namespace: otherNamespace, ...first } = damage;
    const { foreignKey, omitted, ...overrides } = id === purposes[0] ? first : {};
    if (omitted) continue;
    const key = foreignKey ? fixtureKey(directory, "other") : ciAuthority ? ci : own;
    const content = {
      ...statement(check, tree, digest),
      ...(id === purposes[0] ? { receipt, guestCommit: receipt.commit } : {}),
      ...overrides,
    };
    const namespace = ciAuthority ? "keiko-mac-proof" : (otherNamespace ?? RELEASE_NAMESPACE);
    bundle[id] = signedBy(key, content, namespace);
  }
  const path = join(directory, "mac-release-proofs.json");
  writeFileSync(path, JSON.stringify(bundle));
  return { register, path, signer: own.file };
}
