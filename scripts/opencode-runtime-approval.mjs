#!/usr/bin/env node
// The owner's side of the OpenCode update channel (#4679). An installed Keiko runs a newer OpenCode
// release without a rebuild when its runtime package carries an approval signed with the owner's
// key and the release keeps the protocol surface the build was qualified against
// (packages/keiko-server/src/coding-runtime/opencodeRuntimeAdmission.ts). This script makes the key,
// signs one runtime package and verifies the result. docs/coding-runtime/opencode-upgrade.md says
// when to use it.
//
//   keygen                 Creates the Ed25519 key in the macOS login keychain (create-only: an
//                          existing key is never replaced) and prints only its public half and key
//                          id, after checking that the keychain holds exactly that key.
//   qualify <package-dir> --upstream-version <v> --commit <sha> --raw-schema-sha256 <hex>
//        --protocol-surface-sha256 <hex> --receipt <file>
//                          Runs the shipping build's real-binary suites (every
//                          opencode*.real.test.ts) on the OpenCode inside <package-dir>, with that
//                          candidate's identity and no write flag, and only when they pass writes a
//                          body-free qualification receipt: the package, the candidate, its payload
//                          digests, the pin it was qualified against and this checkout's commit.
//   sign <package-dir> --upstream-version <v> --commit <sha> --raw-schema-sha256 <hex>
//        --protocol-surface-sha256 <hex> --qualification <file>
//                          Signs the runtime package in <package-dir> (its own payload digests are
//                          read from the files) and writes runtime/opencode-runtime-approval.json,
//                          only when the qualification receipt names exactly this package, these
//                          payload bytes and this checkout's commit, so a rebuilt payload of the
//                          same version is never signed for one that was qualified. Run both from a
//                          build of the Keiko version installations run, never from the scratch
//                          checkout that staged the new release.
//   verify <package-dir> [--public-key <pem-file>]
//                          The publication check. Runs the shipping build's own package admission
//                          (judgeNpmLaneRuntimePackage, the one discovery runs) on the final package:
//                          the signature against the keys compiled into this build, the approval's
//                          qualification and version order, the OpenCode payload, license and SBOM,
//                          and the secure-read helper, Windows supervisor and native directory
//                          against this build's compiled pins. Run it from a build of the shipping
//                          Keiko version. `--public-key` only adds a diagnostic line about that
//                          key's signature; it never makes the check pass. The package must keep
//                          the packer's execute bits on OpenCode and the secure-read helper (macOS):
//                          an extracted copy with normalized modes is refused as
//                          payload-not-executable.
//
// The private key never leaves the keychain except into this process's memory while signing, and
// nothing here prints it.
import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { Buffer } from "node:buffer";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveHostExecutable } from "./lib/host-executable.mjs";

export const KEYCHAIN_SERVICE = "keiko-opencode-runtime-approval";
export const KEYCHAIN_ACCOUNT = "owner-signing-key";
const APPROVAL_PATH = ["runtime", "opencode-runtime-approval.json"];
const PAYLOAD = ["runtime", "opencode-compatible", "payload"];
const DIGEST = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const TARGET_BY_PACKAGE = {
  "@oscharko-dev/keiko-coding-runtime-darwin-arm64": "macos-arm64",
  "@oscharko-dev/keiko-coding-runtime-darwin-x64": "macos-x64",
  "@oscharko-dev/keiko-coding-runtime-win32-x64": "windows-x64",
};
const SILENT_SINK = Object.freeze({ write: () => undefined });
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const QUALIFICATION_KIND = "keiko-opencode-runtime-qualification";
const REAL_SUITE = /^opencode.*\.real\.test\.ts$/u;

/** This checkout's commit and whether its tracked and untracked files are unmodified. */
function shippingCheckout() {
  // The trusted Git binary, never one found through PATH (javascript:S4036).
  const executable = resolveHostExecutable("git");
  const git = (args) =>
    spawnSync(executable, args, { cwd: REPO_ROOT, encoding: "utf8" }).stdout?.trim() ?? "";
  return { commit: git(["rev-parse", "HEAD"]), clean: git(["status", "--porcelain"]) === "" };
}

/**
 * Runs every OpenCode real-binary suite of this build on one binary, as qualification does: the
 * candidate's identity set, every write flag and every other OpenCode override cleared, and the
 * counts read from Vitest's own JSON report.
 */
function runRealSuites({ binary, resourceRoot, candidate }) {
  const server = join(REPO_ROOT, "packages", "keiko-server");
  const suites = readdirSync(join(server, "src", "coding-runtime"))
    .filter((name) => REAL_SUITE.test(name))
    .map((name) => join("src", "coding-runtime", name));
  const scratch = mkdtempSync(join(tmpdir(), "keiko-qualify-"));
  const report = join(scratch, "report.json");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("KEIKO_WRITE_") && !name.startsWith("KEIKO_OPENCODE_"),
    ),
  );
  try {
    const run = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs"),
        "run",
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${report}`,
        ...suites,
      ],
      {
        cwd: server,
        stdio: "inherit",
        env: {
          ...env,
          KEIKO_OPENCODE_REAL_BINARY: binary,
          KEIKO_OPENCODE_REAL_RESOURCE_ROOT: resourceRoot,
          KEIKO_OPENCODE_REAL_CANDIDATE_VERSION: candidate.version,
          KEIKO_OPENCODE_REAL_CANDIDATE_COMMIT: candidate.commit,
          KEIKO_OPENCODE_REAL_CANDIDATE_RAW_SCHEMA_SHA256: candidate.rawSchemaSha256,
        },
      },
    );
    const counts = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : {};
    return {
      exitCode: run.status ?? 1,
      suites: suites.length,
      passed: counts.numPassedTests ?? 0,
      failed: (counts.numFailedTests ?? 0) + (counts.numFailedTestSuites ?? 0),
      skipped: (counts.numPendingTests ?? 0) + (counts.numTodoTests ?? 0),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function defaultDeps() {
  const [trust, keychain, admission, pins, attestation, runtime, approvals] = await Promise.all([
    import("../packages/keiko-security/dist/opencode-runtime-approval-trust.js"),
    import("../packages/keiko-security/dist/macos-keychain.js"),
    import("../packages/keiko-server/dist/coding-runtime/opencodeRuntimeAdmission.js"),
    import("../packages/keiko-contracts/dist/opencode-runtime-pins.js"),
    import("../packages/keiko-security/dist/portable-tree-attestation.js"),
    import("../packages/keiko-server/dist/coding-runtime/devLanePortableCodingRuntime.js"),
    import("../packages/keiko-server/dist/coding-runtime/npmLaneRuntimeApprovals.js"),
  ]);
  return {
    trust,
    admission,
    runtime,
    // The shipping build's compiled package approvals and trusted keys; never a test seam here.
    compiledApprovals: approvals.NPM_LANE_RUNTIME_APPROVALS,
    trustedKeys: undefined,
    pinnedVersion: pins.OPENCODE_PINNED_VERSION,
    treeDigest: attestation.computePortableSidecarPayloadTreeDigest,
    platform: process.platform,
    shippingCheckout,
    runRealSuites,
    now: () => new Date(),
    readKey: () =>
      keychain.readMacosKeychainSecret(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, { sink: SILENT_SINK }),
    // Create-only: an item that appeared since the read above is never replaced.
    createKey: (secret) =>
      keychain.createMacosKeychainSecret(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, secret, {
        sink: SILENT_SINK,
      }),
  };
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function regularFile(path) {
  const status = lstatSync(path, { throwIfNoEntry: false });
  return status?.isFile() === true;
}

/** Creates the owner key in the keychain; returns the public half, never the private one. */
export function keygen(deps) {
  if (deps.platform !== "darwin")
    throw new Error("keygen stores the key in the macOS keychain; run it on the Mac");
  // Only a keychain that answered "no such item" may get a key: a locked or unanswering keychain
  // could still hold the owner key, and the write below would replace it.
  const existing = deps.readKey().kind;
  if (existing === "found") {
    throw new Error("an owner key already exists in the keychain; it was not replaced");
  }
  if (existing !== "absent") throw new Error("the keychain did not answer; nothing was changed");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  // One line, so the keychain's two stdin reads see the whole value.
  const secret = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const created = deps.createKey(secret);
  if (created === "exists") {
    throw new Error("an owner key appeared in the keychain meanwhile; it was not replaced");
  }
  // The printed public key must be the half of the key the keychain now holds. A write reported as
  // failed (for example one killed after `security` stored the item) is read back too, so a key
  // that did land is never left behind without its public half.
  const stored = deps.readKey();
  if (stored.kind !== "found") {
    throw new Error(
      created === "created"
        ? "the stored key could not be read back"
        : "the keychain did not store the key",
    );
  }
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
  if (publicKeyOf(stored.secret) !== publicKeyPem) {
    throw new Error("the keychain holds a different key than the one created; nothing is printed");
  }
  return { keyId: deps.trust.openCodeRuntimeApprovalKeyId(publicKeyPem), publicKeyPem };
}

function publicKeyOf(secret) {
  try {
    const key = createPrivateKey({
      key: Buffer.from(secret, "base64"),
      format: "der",
      type: "pkcs8",
    });
    return createPublicKey(key).export({ format: "pem", type: "spki" });
  } catch {
    return undefined;
  }
}

function packageFacts(packageDir) {
  if (!isAbsolute(packageDir))
    throw new TypeError("the package directory must be an absolute path");
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const target = TARGET_BY_PACKAGE[manifest.name];
  if (target === undefined) throw new Error("not a Keiko coding runtime package");
  const executable = `bin/opencode${target === "windows-x64" ? ".exe" : ""}`;
  const payload = join(packageDir, ...PAYLOAD);
  const files = {
    executable: join(payload, ...executable.split("/")),
    license: join(payload, "evidence", "LICENSE"),
    sbom: join(payload, "evidence", "sbom.cdx.json"),
  };
  if (!Object.values(files).every(regularFile))
    throw new Error("the package payload is incomplete");
  return { packageName: manifest.name, target, executable, files };
}

function payloadDigests(facts, deps) {
  return {
    executableTreeSha256: deps.treeDigest([
      { relativePath: facts.executable, sha256: sha256File(facts.files.executable) },
    ]),
    licenseSha256: sha256File(facts.files.license),
    sbomSha256: sha256File(facts.files.sbom),
  };
}

/**
 * What the release is qualified against: this build's pin, the protocol surface the owner measured,
 * and this build's Keiko runtime contract, so a later Keiko that changes how it launches, hooks or
 * retains a runtime refuses the approval instead of running it untested (#4698 review).
 */
function qualification(deps, protocolSurfaceSha256) {
  return {
    version: deps.pinnedVersion,
    protocolSurfaceSha256,
    keikoContractSha256: deps.admission.OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256,
  };
}

/** The approval body for a package; refuses what Keiko would refuse before anything is signed. */
export function approvalBody(packageDir, options, deps) {
  const { upstreamVersion: version, commit, rawSchemaSha256, protocolSurfaceSha256 } = options;
  if (!COMMIT.test(commit ?? "") || !DIGEST.test(rawSchemaSha256 ?? "")) {
    throw new TypeError("--commit needs 40 and --raw-schema-sha256 64 lowercase hex characters");
  }
  const eligibility = deps.admission.signedApprovalEligibility({
    upstream: { version: version ?? "" },
    qualifiedAgainst: qualification(deps, protocolSurfaceSha256),
  });
  if (eligibility === "qualification-mismatch") {
    throw new Error(
      "this release changes the admitted protocol surface or was qualified under another Keiko runtime contract; it needs a Keiko release, not a signature",
    );
  }
  if (eligibility === "not-newer") {
    throw new Error(
      `--upstream-version must be a plain version newer than ${deps.pinnedVersion}, this build's pin; sign from a build of the shipping Keiko version`,
    );
  }
  const facts = packageFacts(packageDir);
  const body = {
    schemaVersion: 1,
    kind: deps.admission.OPENCODE_RUNTIME_APPROVAL_KIND,
    target: facts.target,
    packageName: facts.packageName,
    upstream: { version, tag: `v${version}`, commit, rawSchemaSha256 },
    payload: payloadDigests(facts, deps),
    qualifiedAgainst: qualification(deps, protocolSurfaceSha256),
  };
  if (deps.admission.parseOpenCodeRuntimeApprovalBody(body) === undefined) {
    throw new Error("the approval does not have Keiko's shape");
  }
  return body;
}

/** What a qualification receipt binds: the package, the candidate, its bytes and the pin. */
function qualifiedFacts(body) {
  const { target, packageName, upstream, payload, qualifiedAgainst } = body;
  return JSON.stringify({ target, packageName, upstream, payload, qualifiedAgainst });
}

/**
 * Qualifies the OpenCode inside a runtime package with this build's real-binary suites and returns
 * the body-free receipt `sign` requires (#4698 review): it binds the exact payload digests the
 * suites ran on, so a payload rebuilt or swapped afterwards is never signed as qualified.
 */
export function qualify(packageDir, options, deps) {
  const body = approvalBody(packageDir, options, deps);
  const checkout = deps.shippingCheckout();
  if (!COMMIT.test(checkout.commit) || !checkout.clean) {
    throw new Error("qualify from an unmodified checkout of the shipping Keiko version");
  }
  const resourceRoot = dirname(join(packageDir, ...PAYLOAD));
  const result = deps.runRealSuites({
    binary: packageFacts(packageDir).files.executable,
    resourceRoot,
    candidate: {
      version: body.upstream.version,
      commit: body.upstream.commit,
      rawSchemaSha256: body.upstream.rawSchemaSha256,
    },
  });
  if (result.exitCode !== 0 || result.failed > 0 || result.passed === 0) {
    throw new Error(
      `the real-binary suites did not qualify this release (${String(result.passed)} passed, ${String(result.failed)} failed)`,
    );
  }
  // The payload is read again after the suites: bytes that changed while they ran qualify nothing.
  if (qualifiedFacts(approvalBody(packageDir, options, deps)) !== qualifiedFacts(body)) {
    throw new Error("the package payload changed while it was qualified");
  }
  return {
    schemaVersion: 1,
    kind: QUALIFICATION_KIND,
    ...JSON.parse(qualifiedFacts(body)),
    shippingCommit: checkout.commit,
    suites: { files: result.suites, passed: result.passed, skipped: result.skipped },
    qualifiedAt: deps.now().toISOString(),
  };
}

/** Why a receipt does not qualify this package for signing, or `undefined` when it does. */
function qualificationRefusal(receipt, body, deps) {
  if (receipt?.schemaVersion !== 1 || receipt.kind !== QUALIFICATION_KIND) {
    return "--qualification is not a qualification receipt";
  }
  if (qualifiedFacts(receipt) !== qualifiedFacts(body)) {
    return "the package is not the one that was qualified (its payload, candidate or pin differ)";
  }
  if (receipt.shippingCommit !== deps.shippingCheckout().commit) {
    return "the release was qualified in another Keiko checkout; sign where it was qualified";
  }
  return undefined;
}

export function sign(packageDir, options, deps) {
  const out = join(packageDir, ...APPROVAL_PATH);
  if (existsSync(out)) throw new Error("the package already carries an approval; build it afresh");
  const body = approvalBody(packageDir, options, deps);
  const refusal = qualificationRefusal(options.qualification, body, deps);
  if (refusal !== undefined) throw new Error(refusal);
  const stored = deps.readKey();
  if (stored.kind !== "found") throw new Error("no owner key in the keychain; run keygen first");
  const privateKeyPem = createPrivateKey({
    key: Buffer.from(stored.secret, "base64"),
    format: "der",
    type: "pkcs8",
  }).export({ format: "pem", type: "pkcs8" });
  const document = deps.trust.signOpenCodeRuntimeApproval(body, {
    privateKeyPem,
    signedAt: deps.now().toISOString(),
  });
  writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`, { flag: "wx", mode: 0o644 });
  return { path: out, keyId: document.trust.keyId, version: body.upstream.version };
}

/**
 * Whether `publicKeyPem` signed the package's approval: a diagnostic, never a publication pass. The
 * document is read by the admission's own bounded reader and judged by its own document check, so
 * it follows the same file-shape and body-shape rules.
 */
function signatureDiagnostic(packageDir, publicKeyPem, deps) {
  let document;
  try {
    document = deps.admission.readOpenCodeRuntimeApprovalDocument(
      join(packageDir, ...APPROVAL_PATH),
    );
  } catch (error) {
    // A link, a non-regular file, an oversized or non-JSON document: named by its class, no body.
    return `approval-unreadable (${error?.code ?? error?.name ?? "error"})`;
  }
  if (document === undefined) return "approval-absent";
  const key = { keyId: deps.trust.openCodeRuntimeApprovalKeyId(publicKeyPem), publicKeyPem };
  // The admission's own document check, shape first, so a malformed body is the same refusal here.
  const verified = deps.admission.verifyOpenCodeRuntimeApprovalDocument(document, [key]);
  return verified.ok ? "signature-holds" : verified.reason;
}

const SILENT_LOG = Object.freeze({ write: () => undefined });

/**
 * The publication check: the package passes only when the shipping build's own admission, with
 * its compiled keys and pins, admits the signed release it carries.
 */
export function verify(packageDir, options, deps) {
  const facts = packageFacts(packageDir);
  const compiled = deps.compiledApprovals[facts.target];
  const diagnostic =
    options.publicKeyPem === undefined
      ? {}
      : { diagnostic: signatureDiagnostic(packageDir, options.publicKeyPem, deps) };
  if (compiled === undefined) return { ok: false, reason: "target-unapproved", ...diagnostic };
  const judged = deps.runtime.judgeNpmLaneRuntimePackage({
    runtimeRoot: join(packageDir, "runtime"),
    target: facts.target,
    compiled,
    log: SILENT_LOG,
    ...(deps.trustedKeys === undefined ? {} : { trustedKeys: deps.trustedKeys }),
  });
  if (judged.signedPin === undefined) {
    return { ok: false, reason: judged.approvalRefusal ?? "approval-absent", ...diagnostic };
  }
  if (judged.discovery.outcome !== "activated") {
    return { ok: false, reason: judged.discovery.reason, ...diagnostic };
  }
  // The key id of the admission that held, never a second read of a file that may have changed.
  return { ok: true, keyId: judged.signedKeyId, version: judged.signedPin.version, ...diagnostic };
}

function flags(args) {
  const parsed = {};
  for (let index = 0; index < args.length; index += 2) {
    const [name, value] = [args[index], args[index + 1]];
    if (!name?.startsWith("--") || value === undefined)
      throw new TypeError(`unexpected argument ${name}`);
    parsed[name.slice(2)] = value;
  }
  return parsed;
}

function runKeygen(deps, print) {
  const { keyId, publicKeyPem } = keygen(deps);
  print(`Owner key created in the keychain. Key id: ${keyId}\nPublic key:\n${publicKeyPem}`);
  return 0;
}

function candidateOptions(options) {
  return {
    upstreamVersion: options["upstream-version"],
    commit: options.commit,
    rawSchemaSha256: options["raw-schema-sha256"],
    protocolSurfaceSha256: options["protocol-surface-sha256"],
  };
}

function runQualify(packageDir, rest, deps, print) {
  const options = flags(rest);
  if (options.receipt === undefined) throw new TypeError("qualify needs --receipt <file>");
  const receipt = qualify(resolve(packageDir), candidateOptions(options), deps);
  writeFileSync(resolve(options.receipt), `${JSON.stringify(receipt, null, 2)}\n`, {
    flag: "wx",
    mode: 0o644,
  });
  print(
    `Qualified OpenCode ${receipt.upstream.version} for ${receipt.target}: ${String(receipt.suites.passed)} tests passed`,
  );
  return 0;
}

function runSign(packageDir, rest, deps, print) {
  const options = flags(rest);
  if (options.qualification === undefined) {
    throw new TypeError("sign needs --qualification <file>, the receipt qualify wrote");
  }
  const qualification = JSON.parse(readFileSync(resolve(options.qualification), "utf8"));
  const result = sign(resolve(packageDir), { ...candidateOptions(options), qualification }, deps);
  print(`Signed OpenCode ${result.version} with key ${result.keyId}: ${result.path}`);
  return 0;
}

function runVerify(packageDir, rest, deps, print) {
  const options = flags(rest);
  const publicKeyPem =
    options["public-key"] === undefined ? undefined : readFileSync(options["public-key"], "utf8");
  const result = verify(resolve(packageDir), { publicKeyPem }, deps);
  print(
    result.ok
      ? `Approval holds for the shipping build: OpenCode ${result.version}, key ${result.keyId}`
      : `Approval refused by the shipping build: ${result.reason}`,
  );
  if (result.diagnostic !== undefined) {
    print(`Diagnostic only (not a publication check): --public-key ${result.diagnostic}`);
  }
  return result.ok ? 0 : 1;
}

const USAGE =
  "usage: opencode-runtime-approval.mjs keygen | qualify <package-dir> ... --receipt <file> | sign <package-dir> ... --qualification <file> | verify <package-dir> [--public-key <pem-file>]";

const PACKAGE_COMMANDS = { qualify: runQualify, sign: runSign, verify: runVerify };

export async function main(argv, deps, print = console.log) {
  const [command, packageDir, ...rest] = argv;
  const resolved = deps ?? (await defaultDeps());
  if (command === "keygen" && argv.length === 1) return runKeygen(resolved, print);
  const run = Object.hasOwn(PACKAGE_COMMANDS, command ?? "")
    ? PACKAGE_COMMANDS[command]
    : undefined;
  if (run !== undefined && packageDir !== undefined) return run(packageDir, rest, resolved, print);
  print(USAGE);
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(
      `opencode-runtime-approval: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
