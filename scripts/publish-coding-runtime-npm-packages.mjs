#!/usr/bin/env node
// Publishes the optional npm coding-runtime packages through npm Trusted Publishing (#3898 AC8).
//
// The product publisher (release.yml) is root-only, so the runtime packages had no governed path:
// 1.1.3 was uploaded by hand without provenance, and every product release since installs that
// engine. This publisher closes the gap without a second trust decision. The bytes it publishes are
// the reviewed tarballs prepared by build-coding-runtime-npm-package.mjs, pinned by SHA-256 and npm
// integrity in docs/release/coding-runtime-npm-packages.json, which only a reviewed change to `dev`
// can extend. The tarballs travel as assets of a GitHub prerelease, an untrusted transport: each is
// checked against its pin, extracted, and verified again against the approvals compiled into this
// checkout before npm sees it. A version npm already holds is accepted only with the pinned
// integrity, so a re-run is idempotent and a foreign upload fails closed. Publishing happens only
// under GitHub Actions OIDC (coding-runtime-publish.yml); no registry token is read. `--verify-only`
// runs the same pre-publish checks on local assets without OIDC and publishes nothing.
//
// A signed runtime version (an owner-signed newer OpenCode, docs/coding-runtime/opencode-upgrade.md)
// is verified under the contract of the Keiko release that qualified and packed it, named by its
// reviewed `shippingCommit`: that commit, a reviewed ancestor of this checkout, is checked out and
// built beside it (`--shipping-root`), and its own verifier judges the tarball. `dev` may compile a
// later pin by then; its admission would refuse a package qualified for the release installations
// run. The authority stays here: the register, the OIDC publish and the key withdrawal policy, so a
// key this checkout no longer trusts refuses the publication even where the shipping build trusts it.
//
// The shipping build never runs where the publish privilege is (#4698 review): `--verify-only`
// verifies a signed version under it in a job without OIDC and writes body-free evidence
// (`--evidence-out`): per target the pinned tarball digest and the digest of the receipt its
// verifier judged. The evidence is not an attestation: the workflow's `needs` makes the publish job
// run only after that verify job succeeded, and the evidence only lets the publish run, which imports
// no shipping code, refuse bytes or a receipt other than those judged; it re-checks the pins and
// this checkout's key withdrawal policy itself.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import * as localPackingBuild from "./build-coding-runtime-npm-package.mjs";
import {
  CODING_RUNTIME_RELEASES_FILE,
  compiledPinIdentity,
  reviewedRelease,
} from "./lib/coding-runtime-releases.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import { oidcTrustedPublishingAvailable } from "./lib/npm-publish-preflight.mjs";

export { CODING_RUNTIME_RELEASES_FILE, reviewedRelease };

const REGISTRY = "https://registry.npmjs.org";
const COMMIT = /^[a-f0-9]{40}$/u;
const VERIFY_ATTEMPTS = 30;
const VERIFY_DELAY_MS = 30_000;

/** The receipt asset name beside a tarball; both receipts are called receipt.json when packed. */
export function receiptAssetName(tarball) {
  return tarball.replace(/\.tgz$/u, ".receipt.json");
}

function fileFacts(path) {
  const bytes = readFileSync(path);
  return {
    sizeBytes: statSync(path).size,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  };
}

/**
 * The reviewed entry must say what the verified receipt proves: the same OpenCode, the same
 * provenance, for a compiled package the same compiled pins, and for a signed package a key this
 * checkout still trusts.
 */
function assertReceiptMatchesEntry(entry, receiptText, deps) {
  // The packing build's verifier binds the receipt to the bytes and to that build's approvals; the
  // reviewed pin must name the same OpenCode, or the product release gate
  // (lib/coding-runtime-releases.mjs) would read a version the package does not carry.
  const receipt = JSON.parse(receiptText);
  if (receipt?.opencode?.version !== entry.opencodeVersion) {
    throw new Error(`${entry.target} receipt does not carry the pinned OpenCode version`);
  }
  // The receipt names a signed approval exactly when the package carries one; the reviewed entry
  // must say the same, or the release gate would treat a signed package as the build's own.
  const receiptProvenance = receipt?.signedApproval === undefined ? "compiled" : "signed";
  if (receiptProvenance !== entry.provenance) {
    throw new Error(
      `${entry.target} receipt is ${receiptProvenance}, but the reviewed entry is not`,
    );
  }
  if (receiptProvenance === "signed") assertTrustedSigningKey(entry, receipt, deps.trustedKeyIds);
  // A compiled entry records the companion pins its receipt was built against, so the product
  // release gate can refuse a package built under other ones (#4698 review).
  if (
    receiptProvenance === "compiled" &&
    entry.compiledPinSha256 !== compiledPinIdentity(receipt)
  ) {
    throw new Error(
      `${entry.target} receipt was built against other pins than its compiledPinSha256`,
    );
  }
}

/** The key withdrawal policy is this checkout's: a key it no longer trusts publishes nothing. */
function assertTrustedSigningKey(entry, receipt, trustedKeyIds = []) {
  if (!trustedKeyIds.includes(receipt.signedApproval?.keyId)) {
    throw new Error(`${entry.target} is signed by a key this checkout does not trust`);
  }
}

/**
 * Checks one downloaded tarball against its pin, then verifies the extracted package with the
 * packing build's own verifier (this checkout's, or a signed version's shipping build).
 */
export async function verifyDownloadedRuntime(entry, version, assetDir, deps = {}) {
  const tarballPath = join(assetDir, entry.tarball);
  const facts = fileFacts(tarballPath);
  for (const key of ["sizeBytes", "sha256", "integrity"]) {
    if (facts[key] !== entry[key]) throw new Error(`${entry.target} tarball ${key} is not pinned`);
  }
  const work = mkdtempSync(join(tmpdir(), "keiko-runtime-publish-"));
  const artifactDir = join(work, "artifacts");
  const extractDir = join(work, "extracted");
  mkdirSync(artifactDir);
  mkdirSync(extractDir);
  copyFileSync(tarballPath, join(artifactDir, entry.tarball));
  copyFileSync(join(assetDir, receiptAssetName(entry.tarball)), join(artifactDir, "receipt.json"));
  (deps.run ?? execFileSync)(resolveHostExecutable("tar"), ["-xzf", tarballPath, "-C", extractDir]);
  await (deps.verifyCandidate ?? localPackingBuild.verifyCodingRuntimeNpmCandidate)({
    target: entry.target,
    version,
    packageDir: join(extractDir, "package"),
    artifactDir,
  });
  assertReceiptMatchesEntry(entry, readFileSync(join(artifactDir, "receipt.json"), "utf8"), deps);
  return tarballPath;
}

function gitRunner(root) {
  return (args) =>
    spawnSync(resolveHostExecutable("git"), args, { cwd: root, stdio: "ignore" }).status;
}

/**
 * Makes each approved helper source commit available to the builder's source check, which stays
 * unchanged (PR #4064 review). A workflow checkout holds one commit, and a squash merge keeps the
 * approved commit's tree but not the commit itself in dev's history, so the check could not find
 * it. The exact commit is fetched by its SHA from the checkout's origin, only when it is absent;
 * a commit that stays absent fails the publish before npm is asked anything.
 */
export async function provideApprovedSourceCommits(entries, root, deps = {}) {
  const git = deps.git ?? gitRunner(root);
  const loadApproval = deps.loadApproval ?? localPackingBuild.loadRuntimeApproval;
  // Each target's approval is an independent read of the reviewed release metadata.
  const approvals = await Promise.all(entries.map((entry) => loadApproval(entry.target)));
  const commits = new Set(approvals.map((approval) => approval.helperSourceCommit));
  for (const commit of commits) {
    if (!COMMIT.test(commit ?? "")) throw new TypeError("invalid helper source commit");
    const present = () => git(["cat-file", "-e", `${commit}^{commit}`]) === 0;
    if (present()) continue;
    git(["fetch", "--no-tags", "--depth=1", "origin", commit]);
    if (!present()) throw new Error(`approved helper source commit ${commit} is unavailable`);
  }
}

function gitAnswer(cwd, args) {
  const answer = spawnSync(resolveHostExecutable("git"), args, { cwd, encoding: "utf8" });
  return { status: answer.status, stdout: (answer.stdout ?? "").trim() };
}

/** The shipping commit a version's reviewed entries name, or undefined for a compiled version. */
export function shippingCommitOf(entries) {
  return entries[0]?.shippingCommit;
}

/**
 * The build whose contract verifies a version: this checkout for a compiled version, and for a
 * signed version the shipping release checked out at `shippingRoot`. That checkout must be exactly
 * the reviewed commit, unmodified, and a reviewed ancestor of this checkout, so only code `dev`
 * already reviewed runs beside the publish authority.
 */
export async function packingBuild({ root, entries, shippingRoot, deps = {} }) {
  const commit = shippingCommitOf(entries);
  if (commit === undefined) {
    if (shippingRoot !== undefined) {
      throw new Error(
        "a compiled runtime version is verified by this checkout, not a shipping build",
      );
    }
    return localPackingBuild;
  }
  if (shippingRoot === undefined) {
    throw new Error(
      `a signed runtime version needs the shipping build ${commit} (--shipping-root)`,
    );
  }
  const git = deps.gitAnswer ?? gitAnswer;
  if (git(shippingRoot, ["rev-parse", "HEAD"]).stdout !== commit) {
    throw new Error(`the shipping build is not the reviewed commit ${commit}`);
  }
  if (git(shippingRoot, ["status", "--porcelain", "--untracked-files=no"]).stdout !== "") {
    throw new Error("the shipping build has modified tracked files");
  }
  if (git(root, ["merge-base", "--is-ancestor", commit, "HEAD"]).status !== 0) {
    throw new Error(`the shipping build ${commit} is not in this checkout's reviewed history`);
  }
  const builder = pathToFileURL(
    join(resolve(shippingRoot), "scripts", "build-coding-runtime-npm-package.mjs"),
  );
  return (deps.importBuild ?? ((url) => import(url.href)))(builder);
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * The body-free evidence of a verify run: per target the pinned tarball digest and the digest of
 * the receipt the packing build's verifier judged beside it.
 */
export function verificationEvidence(version, entries, assetDir) {
  return {
    version,
    shippingCommit: shippingCommitOf(entries) ?? null,
    targets: entries.map((entry) => ({
      target: entry.target,
      sha256: entry.sha256,
      receiptSha256: sha256File(join(assetDir, receiptAssetName(entry.tarball))),
    })),
  };
}

/**
 * Admits a signed version for publication without running its shipping build: the evidence of the
 * unprivileged verify run must name this version, its shipping commit and every target in order;
 * each downloaded tarball must be the pinned one and its receipt the one that run judged, and the
 * receipt must say what the reviewed entry says, under this checkout's trusted keys.
 */
export function admitVerifiedSignedRuntime({
  version,
  entries,
  assetDir,
  evidence,
  trustedKeyIds,
}) {
  const targets = evidence?.targets;
  if (
    evidence?.version !== version ||
    evidence.shippingCommit !== shippingCommitOf(entries) ||
    !Array.isArray(targets) ||
    targets.length !== entries.length
  ) {
    throw new Error("the verification evidence does not describe this version");
  }
  return entries.map((entry, index) => {
    const proof = targets[index];
    const tarballPath = join(assetDir, entry.tarball);
    const facts = fileFacts(tarballPath);
    for (const key of ["sizeBytes", "sha256", "integrity"]) {
      if (facts[key] !== entry[key])
        throw new Error(`${entry.target} tarball ${key} is not pinned`);
    }
    const receiptPath = join(assetDir, receiptAssetName(entry.tarball));
    if (
      proof?.target !== entry.target ||
      proof.sha256 !== entry.sha256 ||
      proof.receiptSha256 !== sha256File(receiptPath)
    ) {
      throw new Error(`${entry.target} is not the tarball and receipt the verify run judged`);
    }
    assertReceiptMatchesEntry(entry, readFileSync(receiptPath, "utf8"), { trustedKeyIds });
    return tarballPath;
  });
}

/** The ids of the runtime approval keys this checkout trusts (its key withdrawal policy). */
async function trustedRuntimeKeyIds(root) {
  const trust = await import(
    pathToFileURL(
      join(root, "packages", "keiko-security", "dist", "opencode-runtime-approval-trust.js"),
    ).href
  );
  return trust.KEIKO_OPENCODE_RUNTIME_APPROVAL_TRUSTED_KEYS.map((key) => key.keyId);
}

/** The integrity npm holds for name@version, or undefined when npm has no such version. */
export function registryIntegrity(name, version, run) {
  try {
    const output = run(["view", `${name}@${version}`, "dist.integrity", "--json"]);
    return JSON.parse(output);
  } catch (error) {
    const output = String(error?.stdout ?? "");
    if (output.includes('"E404"')) return undefined;
    throw new Error(`npm could not answer for ${name}@${version}`, { cause: error });
  }
}

async function awaitRegistryIntegrity(entry, version, deps) {
  const attempts = deps.verifyAttempts ?? VERIFY_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (registryIntegrity(entry.name, version, deps.npm) === entry.integrity) return;
    if (attempt < attempts) await (deps.wait ?? delay)(deps.verifyDelayMs ?? VERIFY_DELAY_MS); // NOSONAR javascript:S9382 -- a retry: the next registry read follows this delay
  }
  throw new Error(`npm does not serve the pinned ${entry.name}@${version}`);
}

/** Publishes one verified tarball, or accepts the identical version npm already holds. */
export async function publishRuntime(entry, version, tarballPath, deps) {
  const held = registryIntegrity(entry.name, version, deps.npm);
  if (held === entry.integrity) {
    deps.log(`coding-runtime-publish: SKIP ${entry.name}@${version} already holds the pin`);
    return "already-published";
  }
  if (held !== undefined) throw new Error(`npm holds a different ${entry.name}@${version}`);
  deps.npm(["publish", tarballPath, "--access", "public", "--tag", "latest", "--provenance"]);
  await awaitRegistryIntegrity(entry, version, deps);
  deps.log(`coding-runtime-publish: PUBLISHED ${entry.name}@${version} ${entry.integrity}`);
  return "published";
}

function npmRunner(env) {
  return (args) =>
    execFileSync(resolveHostExecutable("npm"), [...args, "--registry", REGISTRY], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
}

/**
 * Runs every pre-publish check on local assets and publishes nothing: the reviewed pins of the
 * version, the approved helper source commits, and for each target the tarball pin, the receipt and
 * the extracted package against the approvals compiled into this checkout. It needs no OIDC, so the
 * owner can run it on the assets before the immutable transport release is published.
 */
export async function verifyCodingRuntimePackages({
  root,
  version,
  assetDir,
  shippingRoot,
  deps = {},
}) {
  const document = JSON.parse(readFileSync(join(root, CODING_RUNTIME_RELEASES_FILE), "utf8"));
  const entries = reviewedRelease(document, version);
  const build = await packingBuild({ root, entries, shippingRoot, deps });
  const verifyDeps = {
    verifyCandidate: build.verifyCodingRuntimeNpmCandidate,
    loadApproval: build.loadRuntimeApproval,
    ...deps,
    // Only a signed version reads the trusted keys; a compiled receipt names no key.
    trustedKeyIds:
      deps.trustedKeyIds ??
      (shippingCommitOf(entries) === undefined ? [] : await trustedRuntimeKeyIds(root)),
  };
  await provideApprovedSourceCommits(entries, root, verifyDeps);
  const tarballs = [];
  for (const entry of entries) {
    tarballs.push(await verifyDownloadedRuntime(entry, version, assetDir, verifyDeps)); // NOSONAR javascript:S9382 -- one candidate is unpacked and verified at a time; the first failure stops the rest
  }
  return { entries, tarballs };
}

/**
 * The targets a publish run may upload: a compiled version verified here with this checkout's own
 * verifier, a signed version admitted on the verify run's evidence, never by its shipping build.
 */
async function admittedForPublication({ root, version, assetDir, evidence, deps }) {
  const document = JSON.parse(readFileSync(join(root, CODING_RUNTIME_RELEASES_FILE), "utf8"));
  const entries = reviewedRelease(document, version);
  if (shippingCommitOf(entries) === undefined) {
    return verifyCodingRuntimePackages({ root, version, assetDir, deps });
  }
  const trustedKeyIds = deps.trustedKeyIds ?? (await trustedRuntimeKeyIds(root));
  const tarballs = admitVerifiedSignedRuntime({
    version,
    entries,
    assetDir,
    evidence,
    trustedKeyIds,
  });
  return { entries, tarballs };
}

/** Verifies every target first; publishes nothing unless all of them pass. */
export async function publishCodingRuntimePackages({
  root,
  version,
  assetDir,
  evidence,
  env,
  deps = {},
}) {
  if (!oidcTrustedPublishingAvailable(env)) {
    throw new Error("coding runtime packages publish only through GitHub Actions OIDC");
  }
  const { entries, tarballs } = await admittedForPublication({
    root,
    version,
    assetDir,
    evidence,
    deps,
  });
  const publishDeps = { npm: npmRunner(env), log: console.log, ...deps };
  const outcomes = [];
  for (const [index, entry] of entries.entries()) {
    outcomes.push(await publishRuntime(entry, version, tarballs[index], publishDeps)); // NOSONAR javascript:S9382 -- a publish is irreversible: a failed target stops every later one
  }
  return outcomes;
}

const USAGE =
  "usage: publish-coding-runtime-npm-packages.mjs <version> <asset-dir> [--evidence <file>]\n" +
  "       publish-coding-runtime-npm-packages.mjs --verify-only <version> <asset-dir> [--shipping-root <dir>] [--evidence-out <file>]\n" +
  "       publish-coding-runtime-npm-packages.mjs --shipping-commit <version>";

/**
 * The CLI: publish under OIDC; `--verify-only` runs the same checks without publishing;
 * `--shipping-commit` prints the shipping commit a signed version is verified under (nothing for a
 * compiled version), so the workflow knows which build to check out.
 */
export async function main(
  argv,
  { root = process.cwd(), env = process.env, deps = {}, write = console } = {},
) {
  const parsed = parsePublisherArguments(argv);
  if (parsed === undefined) {
    write.error(USAGE);
    return 2;
  }
  if (parsed.mode === "shipping-commit") return printShippingCommit(root, parsed.version, write);
  if (parsed.mode === "publish") return publishFromCommandLine(parsed, { root, env, deps });
  return verifyFromCommandLine(parsed, { root, deps, write });
}

async function publishFromCommandLine({ version, assetDir, flags }, { root, env, deps }) {
  const evidence =
    flags.evidence === undefined ? undefined : JSON.parse(readFileSync(flags.evidence, "utf8"));
  await publishCodingRuntimePackages({ root, version, assetDir, evidence, env, deps });
  return 0;
}

async function verifyFromCommandLine({ version, assetDir, flags }, { root, deps, write }) {
  const { entries, tarballs } = await verifyCodingRuntimePackages({
    root,
    version,
    assetDir,
    shippingRoot: flags.shippingRoot,
    deps,
  });
  for (const [index, entry] of entries.entries()) {
    write.log(
      `coding-runtime-verify-only: OK ${entry.name}@${version} ${entry.sha256} ${tarballs[index]}`,
    );
  }
  if (flags.evidenceOut !== undefined) {
    writeFileSync(
      flags.evidenceOut,
      `${JSON.stringify(verificationEvidence(version, entries, assetDir))}\n`,
    );
  }
  return 0;
}

function printShippingCommit(root, version, write) {
  const document = JSON.parse(readFileSync(join(root, CODING_RUNTIME_RELEASES_FILE), "utf8"));
  const commit = shippingCommitOf(reviewedRelease(document, version));
  if (commit !== undefined) write.log(commit);
  return 0;
}

const MODE_FLAGS = {
  publish: { "--evidence": "evidence" },
  "verify-only": { "--shipping-root": "shippingRoot", "--evidence-out": "evidenceOut" },
};

/** The `--flag <value>` pairs a mode admits, each at most once, or undefined when malformed. */
function modeFlags(mode, rest) {
  const flags = Object.create(null);
  if (rest.length % 2 !== 0) return undefined;
  for (let index = 0; index < rest.length; index += 2) {
    const [flag, value] = [rest[index], rest[index + 1]];
    if (!Object.hasOwn(MODE_FLAGS[mode], flag) || value.startsWith("--")) return undefined;
    const key = MODE_FLAGS[mode][flag];
    if (Object.hasOwn(flags, key)) return undefined;
    flags[key] = value;
  }
  return flags;
}

/** The parsed arguments of one of the three forms in USAGE, or undefined. */
function parsePublisherArguments(argv) {
  if (argv[0] === "--shipping-commit") {
    return argv.length === 2 ? { mode: "shipping-commit", version: argv[1] } : undefined;
  }
  const mode = argv[0] === "--verify-only" ? "verify-only" : "publish";
  const [version, assetDir, ...rest] = mode === "verify-only" ? argv.slice(1) : argv;
  const flags = modeFlags(mode, rest);
  if (version === undefined || assetDir === undefined || flags === undefined) return undefined;
  return { mode, version, assetDir, flags };
}

if (startedDirectly(import.meta)) {
  process.exitCode = await main(process.argv.slice(2));
}
