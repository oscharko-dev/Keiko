import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { URL, pathToFileURL } from "node:url";
import { isKeikoUiLaunchId } from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import { sha256FileChunked } from "../../../lib/digest.mjs";
import { check } from "../desktop/proof.mjs";

function folderMemberKey(name) {
  return name.normalize("NFC").toLowerCase();
}

export function assertFolderEntries(entries) {
  check(
    entries.length > 0 && entries.every((entry) => entry.startsWith("Keiko/")),
    "folder-prefix",
  );
  check(
    entries.every((entry) => entry.split("/").every((part) => part && !/[ .]$/u.test(part))),
    "folder-member-spelling",
  );
  const claimed = new Map();
  for (const entry of entries) claimFolderPath(claimed, entry);
}

// Archives list files only. On a case-insensitive disk two spellings of one directory merge, and a
// file cannot share its name with a directory.
function claimFolderPath(claimed, entry) {
  const parts = entry.split("/");
  for (let depth = 1; depth < parts.length; depth += 1) {
    const directory = parts.slice(0, depth).join("/") + "/";
    const key = folderMemberKey(directory.slice(0, -1));
    check((claimed.get(key) ?? directory) === directory, "folder-duplicate");
    claimed.set(key, directory);
  }
  check(!claimed.has(folderMemberKey(entry)), "folder-duplicate");
  claimed.set(folderMemberKey(entry), entry);
}

export function assertUnprovisionedFolder(names, manifest) {
  check(
    manifest.provisionedConfig === false &&
      ![...names].some((name) => folderMemberKey(name) === "keiko/keiko.config.json"),
    "folder-provisioned",
  );
}

export function assertLauncherMode(executeBits) {
  check(Number.isInteger(executeBits) && (executeBits & 0o100) !== 0, "folder-launcher-mode");
}

export function assertNativeMacArchitecture(arch, machine, brand) {
  const native =
    arch === "arm64"
      ? machine === "arm64" && /Apple/u.test(brand)
      : arch === "x64" && machine === "x86_64" && /Intel/u.test(brand);
  check(native, "folder-native-architecture");
}

function ownerExecutable(entry) {
  return entry.executeBits === undefined ? entry.executable : (entry.executeBits & 0o100) !== 0;
}

export function assertContents(expected, actual, mode) {
  check(expected.size > 0 && expected.size === actual.size, "payload-count");
  for (const [name, value] of expected) {
    const found = actual.get(name);
    check(found && found.digest === value.digest, "payload-changed");
    if (mode) check(ownerExecutable(value) === ownerExecutable(found), "payload-mode");
  }
}

// These are the promised omissions, independent of how the current builder prunes.
export function requiredNode(source) {
  const kept = new Map();
  for (const [path, value] of source) {
    if (path.startsWith("include/") || path.startsWith("share/")) continue;
    if (["CHANGELOG.md", "README.md"].includes(path)) continue;
    kept.set(path, value);
  }
  check(kept.has("node.exe") || kept.has("bin/node"), "node-runtime");
  check(
    [...kept.keys()].some((path) => path.endsWith("node_modules/npm/bin/npm-cli.js")),
    "npm-runtime",
  );
  return kept;
}

export function assertDownloads(packages) {
  const downloads = Object.entries(packages).filter(
    ([name, pkg]) => name !== "" && pkg.inBundle !== true,
  );
  check(downloads.length > 0, "empty-lock");
  for (const [, pkg] of downloads) {
    check(
      typeof pkg.resolved === "string" &&
        pkg.resolved.startsWith("https://registry.npmjs.org/") &&
        !pkg.link,
      "download-origin",
    );
    check(/^sha512-[A-Za-z0-9+/]{86}==$/u.test(pkg.integrity), "download-integrity");
  }
  return downloads;
}

export function registryPath(value) {
  const url = new URL(value, "https://registry.npmjs.org/");
  check(
    url.origin === "https://registry.npmjs.org" &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password,
    "folder-registry-origin",
  );
  const path = decodeURIComponent(url.pathname);
  check(/^\/(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/u.test(path), "folder-registry-path");
  return path;
}

export function lockedTarballs(packages) {
  const routes = new Map();
  for (const [, entry] of assertDownloads(packages)) {
    const path = registryPath(entry.resolved);
    const name = Buffer.from(entry.integrity.slice(7), "base64").toString("hex") + ".tgz";
    check(!routes.has(path) || routes.get(path) === name, "folder-conflicting-tarball");
    routes.set(path, name);
  }
  return routes;
}

export function assertLaunchIdentity(health, version, pid, binary) {
  const { status, version: liveVersion, launchId, instanceId } = health ?? {};
  check(
    status === "ok" &&
      liveVersion === version &&
      isKeikoUiLaunchId(launchId) &&
      typeof instanceId === "string" &&
      instanceId.length > 0 &&
      binary === true,
    "folder-launch-identity",
  );
  check(
    pid?.launchId === launchId && Number.isSafeInteger(pid.pid) && pid.pid > 0,
    "folder-launch-identity",
  );
}

export function assertNewLaunch(previous, current) {
  check(
    previous.launchId !== current.launchId && previous.instanceId !== current.instanceId,
    "folder-reused-launch",
  );
}

export function assertExternallyManaged(report) {
  check(
    report?.updateAvailable === false &&
      report.oneClickEligible === false &&
      report.registryStatus === "not-used" &&
      report.releaseMetadataStatus === "not-needed" &&
      report.blockers?.some(({ code }) => code === "portable-install-managed-externally"),
    "folder-self-managed",
  );
}

export function assertInstalledRecord(shipped, declared, installed) {
  check(
    /^[0-9a-f]{64}$/u.test(shipped) && shipped === declared && shipped === installed,
    "folder-installation-lock",
  );
}

export function assertRuntimeVersion(required, locked, installed) {
  check(
    /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(required) && required === locked && required === installed,
    "folder-runtime-version",
  );
}

export function assertRuntimeBytes(expected, actual) {
  check(/^[0-9a-f]{64}$/u.test(expected) && expected === actual, "folder-runtime-bytes");
}

const portableRecord = "portable-install-state.json";

export function portableLayout(bundle) {
  const resources = join(bundle, "Contents", "Resources");
  const packageRoot = join(resources, "app");
  return {
    bundle,
    packageRoot,
    node: join(resources, "runtime", "node", "bin", "node"),
    cli: join(packageRoot, "dist", "cli", "index.js"),
    coordinator: join(bundle, "Contents", "MacOS", "Keiko"),
    supervisor: join(resources, "runtime", "native", "keiko-runtime-supervisor"),
    setup: join(resources, ".portable", "setup-manifest.json"),
  };
}

export function installedPortableModule(layout, owner, name) {
  const path = join(
    layout.packageRoot,
    "node_modules",
    "@oscharko-dev",
    owner,
    "dist",
    name + ".js",
  );
  check(
    lstatSync(path, { throwIfNoEntry: false })?.isFile() && realpathSync(path) === path,
    "portable-installed-module",
  );
  return import(pathToFileURL(path).href);
}

export function appleBundlePosture(bundle) {
  const result = spawnSync("/usr/bin/codesign", ["--display", "--verbose=4", bundle], {
    encoding: "utf8",
    timeout: 10000,
    killSignal: "SIGKILL",
    maxBuffer: 16384,
  });
  const output = (result.stdout ?? "") + "\n" + (result.stderr ?? "");
  check(!result.error, "portable-apple-evidence-unavailable");
  if (result.status === 1 && output.includes("code object is not signed at all")) return "unsigned";
  check(result.status === 0, "portable-apple-evidence-unavailable");
  if (/^TeamIdentifier=[A-Z0-9]{10}$/mu.test(output)) return "team-identified";
  check(/^Signature=adhoc$/mu.test(output), "portable-apple-evidence-unavailable");
  return "ad-hoc";
}

async function rejectPortable(code, predicate, exercise) {
  try {
    await exercise();
  } catch (error) {
    check(predicate(error), code);
    return;
  }
  check(false, code);
}

function nativeCopyInput(layout, scope, kind, expected) {
  const currentPath = layout[kind];
  const copiedPath = join(scope, kind);
  const expectedSha256 = expected[kind];
  check(sha256FileChunked(currentPath) === expectedSha256, "portable-installed-native-digest");
  copyFileSync(currentPath, copiedPath);
  return {
    kind: kind === "supervisor" ? "runtime-supervisor" : kind,
    currentPath,
    copiedPath,
    expectedSha256,
  };
}

/** @public Named assertion bound by the release-lab contract inventory. */
export async function checkNativeCopies(layout, scratch, expected) {
  const { verifyPortableHandoffNativeCopy: verify, PortableHandoffNativeVerificationError } =
    await installedPortableModule(
      layout,
      "keiko-server",
      "update-portable-handoff-native-verification",
    );
  const area = join(scratch, "verified-native-copies");
  mkdirSync(area, { mode: 0o700 });
  for (const kind of ["coordinator", "supervisor"]) {
    const input = nativeCopyInput(layout, area, kind, expected);
    await verify(input);
    const bytes = readFileSync(input.copiedPath);
    bytes[0] ^= 1;
    const damaged = join(area, kind + "-changed");
    writeFileSync(damaged, bytes, { flag: "wx", mode: 0o600 });
    await rejectPortable(
      "portable-copy-digest-control",
      (error) =>
        error instanceof PortableHandoffNativeVerificationError &&
        error.message === "portable handoff native plan identity changed",
      () => verify({ ...input, copiedPath: damaged }),
    );
    linkSync(input.copiedPath, join(area, kind + "-hard-link"));
    await rejectPortable(
      "portable-copy-link-control",
      (error) =>
        error.name === "PortableHandoffBuilderError" &&
        error.message === "portable handoff artifact is unsafe",
      () => verify(input),
    );
  }
}

function changedRegistration(scratch, registration) {
  const control = join(scratch, "registration-control");
  const changed = registration.launcherIdentitySha256 === "0".repeat(64) ? "1" : "0";
  mkdirSync(control, { mode: 0o700 });
  writeFileSync(
    join(control, portableRecord),
    JSON.stringify({ ...registration, launcherIdentitySha256: changed.repeat(64) }),
    { flag: "wx", mode: 0o600 },
  );
  return control;
}

function assertRegistrationControl({ control, attestation, refused, attest }) {
  const controlSha256 = sha256FileChunked(join(control, portableRecord));
  check(
    refused.status === "unsupported" &&
      refused.reason === "portable-registration-invalid" &&
      !attest({ ...attestation, stateDir: control, expectedSha256: controlSha256 }),
    "portable-registration-control",
  );
}

export async function inspectPortableRegistration({ layout, scratch, target, version, expected }) {
  const [
    { detectUpdateInstallMode, productionUpdateFacts },
    { attestPortableManagedRegistration },
  ] = await Promise.all([
    installedPortableModule(layout, "keiko-server", "update-install-mode"),
    installedPortableModule(layout, "keiko-server", "update-portable-activation-files"),
  ]);
  const env = process.env;
  const facts = productionUpdateFacts(env);
  const mode = detectUpdateInstallMode(facts, env);
  check(
    mode.status === "supported" &&
      mode.installKind === "portable-managed" &&
      mode.portable?.target === target &&
      facts.packageRoot === layout.packageRoot,
    "portable-registration-admission",
  );
  const stateDir = env.KEIKO_STATE_DIR;
  const record = join(stateDir, portableRecord);
  const contents = readOwnerPrivateFile(record, { maxBytes: 65536 });
  check(contents !== undefined, "portable-registration-owner-private");
  const registration = JSON.parse(contents);
  check(
    registration.launcherIdentitySha256 === expected.coordinator &&
      registration.setupManifestSha256 === expected.setup &&
      registration.packageVersion === version,
    "portable-registration-binding",
  );
  const attestation = {
    stateDir,
    managedRoot: layout.bundle,
    target,
    version,
    expectedSha256: sha256FileChunked(record),
  };
  check(attestPortableManagedRegistration(attestation), "portable-registration-attestation");
  const control = changedRegistration(scratch, registration);
  const refused = detectUpdateInstallMode({ ...facts, portableStateDir: control }, env);
  assertRegistrationControl({
    control,
    attestation,
    refused,
    attest: attestPortableManagedRegistration,
  });
  await checkNativeCopies(layout, scratch, expected);
  return { facts, mode, nativeCopies: 2, appleSignature: appleBundlePosture(layout.bundle) };
}
