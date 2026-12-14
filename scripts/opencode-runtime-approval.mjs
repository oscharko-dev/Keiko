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
//   sign <package-dir> --upstream-version <v> --commit <sha> --raw-schema-sha256 <hex>
//        --protocol-surface-sha256 <hex>
//                          Signs the runtime package in <package-dir> (its own payload digests are
//                          read from the files) and writes runtime/opencode-runtime-approval.json.
//                          Run it from a build of the Keiko version installations run, never from
//                          the scratch checkout that staged the new release.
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
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { Buffer } from "node:buffer";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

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

/** The approval body for a package; refuses what Keiko would refuse before anything is signed. */
export function approvalBody(packageDir, options, deps) {
  const { upstreamVersion: version, commit, rawSchemaSha256, protocolSurfaceSha256 } = options;
  if (!COMMIT.test(commit ?? "") || !DIGEST.test(rawSchemaSha256 ?? "")) {
    throw new TypeError("--commit needs 40 and --raw-schema-sha256 64 lowercase hex characters");
  }
  const eligibility = deps.admission.signedApprovalEligibility({
    upstream: { version: version ?? "" },
    qualifiedAgainst: { version: deps.pinnedVersion, protocolSurfaceSha256 },
  });
  if (eligibility === "qualification-mismatch") {
    throw new Error(
      "this release changes the admitted protocol surface; it needs a Keiko release, not a signature",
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
    qualifiedAgainst: { version: deps.pinnedVersion, protocolSurfaceSha256 },
  };
  if (deps.admission.parseOpenCodeRuntimeApprovalBody(body) === undefined) {
    throw new Error("the approval does not have Keiko's shape");
  }
  return body;
}

export function sign(packageDir, options, deps) {
  const out = join(packageDir, ...APPROVAL_PATH);
  if (existsSync(out)) throw new Error("the package already carries an approval; build it afresh");
  const body = approvalBody(packageDir, options, deps);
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

function runSign(packageDir, rest, deps, print) {
  const options = flags(rest);
  const result = sign(
    resolve(packageDir),
    {
      upstreamVersion: options["upstream-version"],
      commit: options.commit,
      rawSchemaSha256: options["raw-schema-sha256"],
      protocolSurfaceSha256: options["protocol-surface-sha256"],
    },
    deps,
  );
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
  "usage: opencode-runtime-approval.mjs keygen | sign <package-dir> ... | verify <package-dir> [--public-key <pem-file>]";

export async function main(argv, deps, print = console.log) {
  const [command, packageDir, ...rest] = argv;
  const resolved = deps ?? (await defaultDeps());
  if (command === "keygen" && argv.length === 1) return runKeygen(resolved, print);
  if (command === "sign" && packageDir !== undefined)
    return runSign(packageDir, rest, resolved, print);
  if (command === "verify" && packageDir !== undefined) {
    return runVerify(packageDir, rest, resolved, print);
  }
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
