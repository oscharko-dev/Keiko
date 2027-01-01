// A real Git transport in a private temporary directory. The statements and
// their approved test key live only in these disposable repositories.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, beforeEach, it, expect } from "vitest";
import { sha256FileChunked } from "../lib/digest.mjs";
import { collectMacProofs } from "../collect-release-mac-proofs.mjs";
import { signedReleaseFixture } from "./support/release-mac-fixture.mjs";
import {
  releaseDefinition,
  RELEASE_MAC_CHECKS,
  RELEASE_NAMESPACE,
} from "../lib/mac-proof/release.mjs";
import { storeCommit, pushRefs, signText } from "../sign-mac-proof.mjs";
import { proofRef, REGISTER_PATH } from "../verify-mac-proof.mjs";

let directory;
let checkout;
let archive;
let remote;
let output;
const git = (...args) =>
  execFileSync("/usr/bin/git", args, { cwd: checkout, encoding: "utf8" }).trim();

function copyInputs(register) {
  const read = (file) => {
    const contents = readFileSync(file, "utf8");
    const path = join(checkout, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
    return contents;
  };
  for (const check of register.releaseChecks) releaseDefinition(check, read);
  mkdirSync(dirname(join(checkout, REGISTER_PATH)), { recursive: true });
  writeFileSync(join(checkout, REGISTER_PATH), JSON.stringify(register));
  git("add", "--all");
  git(
    "-c",
    "user.name=release-fixture",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "reviewed release",
  );
  return git("rev-parse", "HEAD^{tree}");
}

function installReferences() {
  const productSha256 = sha256FileChunked(archive);
  const placeholder = signedReleaseFixture(
    directory,
    "a".repeat(40),
    productSha256,
    {},
    { commit: "a".repeat(40) },
  );
  const tree = copyInputs(placeholder.register);
  const values = JSON.parse(readFileSync(placeholder.path, "utf8"));
  const refs = {};
  for (const [purpose, proof] of Object.entries(values)) {
    const statement = { ...JSON.parse(proof.text), tree };
    if (statement.receipt)
      statement.receipt = {
        ...statement.receipt,
        target: "macos-arm64",
        productSha256,
        productOrigin: "staged-release",
        admission: "succeeded",
      };
    const text = JSON.stringify(statement) + "\n";
    const signature = signText(text, placeholder.signer, RELEASE_NAMESPACE);
    refs[proofRef(tree, purpose)] = storeCommit(
      checkout,
      { "proof.json": text, "proof.json.sig": signature },
      "isolated release check",
    );
  }
  pushRefs(checkout, refs);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "mac-transport-"));
  checkout = join(directory, "source");
  remote = join(directory, "transport.git");
  output = join(directory, "bundle.json");
  archive = join(directory, "keiko-root.tgz");
  writeFileSync(archive, "fixture reviewed bytes");
  mkdirSync(checkout);
  git("init", "-q", "--bare", remote);
  git("init", "-q", "-b", "dev");
  git("remote", "add", "origin", remote);
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

it("collects all three refs, refuses another digest on promotion and never reuses a stale output", () => {
  installReferences();
  collectMacProofs(checkout, output, archive);
  expect(Object.keys(JSON.parse(readFileSync(output, "utf8")))).toStrictEqual(RELEASE_MAC_CHECKS);
  expect(() => collectMacProofs(checkout, output)).toThrow();
  writeFileSync(archive, "second archive");
  expect(() => collectMacProofs(checkout, output + ".second", archive)).toThrow("package digest");
});

it("names all absent ref purposes even when two release jobs share the same tree", () => {
  const register = JSON.parse(readFileSync(REGISTER_PATH, "utf8"));
  copyInputs(register);
  for (const id of RELEASE_MAC_CHECKS) {
    expect(() => collectMacProofs(checkout, output + id, archive)).toThrow(id);
  }
  expect(() => collectMacProofs(directory, output)).toThrow();
});
