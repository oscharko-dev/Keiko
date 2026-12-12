#!/usr/bin/env node
// The owner's side of the OpenCode update channel (#4679). An installed Keiko runs a newer OpenCode
// release without a rebuild when its runtime package carries an approval signed with the owner's
// key and the release keeps the protocol surface the build was qualified against
// (packages/keiko-server/src/coding-runtime/opencodeRuntimeAdmission.ts). This script makes the key,
// signs one runtime package and verifies the result. docs/coding-runtime/opencode-upgrade.md says
// when to use it.
//
//   keygen                 Creates the Ed25519 key in the macOS login keychain and prints only its
//                          public half and key id. Refuses when a key already exists.
//   sign <package-dir> --upstream-version <v> --commit <sha> --raw-schema-sha256 <hex>
//        --protocol-surface-sha256 <hex>
//                          Signs the runtime package in <package-dir> (its own payload digests are
//                          read from the files) and writes runtime/opencode-runtime-approval.json.
//   verify <package-dir> [--public-key <pem-file>]
//                          Checks the package's approval the way Keiko will.
//
// The private key never leaves the keychain except into this process's memory while signing, and
// nothing here prints it.
import { createHash, createPrivateKey, generateKeyPairSync } from "node:crypto";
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
  const [trust, keychain, admission, pins, attestation] = await Promise.all([
    import("../packages/keiko-security/dist/opencode-runtime-approval-trust.js"),
    import("../packages/keiko-security/dist/macos-keychain.js"),
    import("../packages/keiko-server/dist/coding-runtime/opencodeRuntimeAdmission.js"),
    import("../packages/keiko-contracts/dist/opencode-runtime-pins.js"),
    import("../packages/keiko-security/dist/portable-tree-attestation.js"),
  ]);
  return {
    trust,
    admission,
    pinnedVersion: pins.OPENCODE_PINNED_VERSION,
    pinnedSurface: pins.OPENCODE_PINNED_PROTOCOL_SURFACE_SHA256,
    treeDigest: attestation.computePortableSidecarPayloadTreeDigest,
    platform: process.platform,
    now: () => new Date(),
    readKey: () =>
      keychain.readMacosKeychainSecret(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, { sink: SILENT_SINK }),
    writeKey: (secret) =>
      keychain.writeMacosKeychainSecret(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, secret, {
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
  if (!deps.writeKey(secret)) throw new Error("the keychain did not store the key");
  if (deps.readKey().kind !== "found") throw new Error("the stored key could not be read back");
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
  return { keyId: deps.trust.openCodeRuntimeApprovalKeyId(publicKeyPem), publicKeyPem };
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
  if (protocolSurfaceSha256 !== deps.pinnedSurface) {
    throw new Error(
      "this release changes the admitted protocol surface; it needs a Keiko release, not a signature",
    );
  }
  if (!deps.admission.isNewerOpenCodeVersion(version ?? "", deps.pinnedVersion)) {
    throw new Error(`--upstream-version must be a plain version newer than ${deps.pinnedVersion}`);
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

/** Checks a package's approval with the keys Keiko trusts, or with one named public key. */
export function verify(packageDir, options, deps) {
  const keys =
    options.publicKeyPem === undefined
      ? deps.trust.KEIKO_OPENCODE_RUNTIME_APPROVAL_TRUSTED_KEYS
      : [
          {
            keyId: deps.trust.openCodeRuntimeApprovalKeyId(options.publicKeyPem),
            publicKeyPem: options.publicKeyPem,
          },
        ];
  const document = JSON.parse(readFileSync(join(packageDir, ...APPROVAL_PATH), "utf8"));
  const trust = deps.trust.verifyOpenCodeRuntimeApproval(document, keys);
  if (!trust.ok) return { ok: false, reason: trust.reason };
  const body = deps.admission.parseOpenCodeRuntimeApprovalBody(trust.approval);
  if (body === undefined) return { ok: false, reason: "approval-malformed" };
  const facts = packageFacts(packageDir);
  const digests = payloadDigests(facts, deps);
  const matches =
    body.target === facts.target &&
    body.packageName === facts.packageName &&
    Object.entries(digests).every(([key, value]) => body.payload[key] === value);
  if (!matches) return { ok: false, reason: "payload-mismatch" };
  if (body.qualifiedAgainst.protocolSurfaceSha256 !== deps.pinnedSurface) {
    return { ok: false, reason: "qualification-mismatch" };
  }
  return { ok: true, keyId: trust.keyId, version: body.upstream.version };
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
      ? `Approval holds: OpenCode ${result.version}, key ${result.keyId}`
      : `Approval refused: ${result.reason}`,
  );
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
