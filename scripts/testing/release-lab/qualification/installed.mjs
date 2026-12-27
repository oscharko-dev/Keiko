import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsFlags,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { types } from "node:util";
import { nullSecurityLogSink, redact } from "@oscharko-dev/keiko-security";
import {
  openSafeArtifactFile,
  removeSafeArtifactFile,
  verifySafeArtifactFileDescriptor,
} from "@oscharko-dev/keiko-security/fs-hardening";
import {
  inspectWindowsOwnerPrivateFiles,
  protectWindowsOwnerPrivateFile,
  windowsOwnerPrivateDirectoryVerdict,
  windowsOwnerPrivateVerdict,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import { check, withCaseCleanup } from "../desktop/proof.mjs";
import { evidenceVersion } from "./version.mjs";

const diagnosticSecrets = new AsyncLocalStorage();
const MAX_DIAGNOSTIC_FAILURES = 512;
const MAX_DIAGNOSTIC_NODES = 96;
const MAX_DIAGNOSTIC_DEPTH = 12;
const MAX_DIAGNOSTIC_MEMBERS = 16;
const MAX_DIAGNOSTIC_FIELD = 16_384;
const MAX_DIAGNOSTIC_TEXT = 256 * 1024;
const unsupportedField = Symbol("unsupported diagnostic field");
const diagnosticTextFields = new Set(["name", "message", "stack", "code"]);

export const repo = fileURLToPath(new URL("../../../../", import.meta.url));
export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function linkProof(root, key, file) {
  const link = readlinkSync(file);
  const target = relative(join(root, "node_modules"), realpathSync(file));
  if (
    !key.split("/").includes(".bin") ||
    isAbsolute(link) ||
    isAbsolute(target) ||
    target === ".." ||
    target.startsWith(".." + sep)
  )
    throw new Error("unverifiable package member");
  return JSON.stringify([key, "link", link]);
}

function fingerprint(root, dir, hash, installation = false) {
  for (const name of readdirSync(join(root, dir)).sort()) {
    const key = dir ? dir + "/" + name : name;
    const file = join(root, key);
    const stat = lstatSync(file);
    if (stat.isDirectory()) fingerprint(root, key, hash, installation);
    else if (stat.isFile())
      hash.update(JSON.stringify([key, stat.size])).update(readFileSync(file));
    else if (stat.isSymbolicLink() && installation) hash.update(linkProof(root, key, file));
    else throw new Error("unverifiable package member");
  }
}

export function installationDigest(installDir) {
  const hash = createHash("sha256");
  fingerprint(installDir, "node_modules", hash, true);
  hash.update(readFileSync(join(installDir, "package.json")));
  hash.update(readFileSync(join(installDir, "package-lock.json")));
  return hash.digest("hex");
}

export function packagePayloadDigest(packageRoot) {
  const hash = createHash("sha256");
  for (const dir of ["dist", "vendor", "node_modules/@oscharko-dev"])
    fingerprint(packageRoot, dir, hash);
  hash.update(readFileSync(join(packageRoot, "package.json")));
  return hash.digest("hex");
}

function saveCaptureBytes(source, destination, capture, mode, code) {
  const { size, algorithm, expected } = capture;
  const output = openSync(destination, "wx", mode);
  let verified = false;
  try {
    const bytes = Buffer.alloc(Math.min(size, 1024 * 1024));
    const hash = createHash(algorithm);
    let offset = 0;
    while (offset < size) {
      const read = readSync(source, bytes, 0, Math.min(bytes.length, size - offset), offset);
      check(read > 0, code);
      const content = bytes.subarray(0, read);
      writeFileSync(output, content);
      hash.update(content);
      offset += read;
    }
    check(fstatSync(source).size === size && hash.digest("hex") === expected, code);
    verified = true;
  } finally {
    try {
      closeSync(output);
    } finally {
      if (!verified) rmSync(destination, { force: true });
    }
  }
}

function captureFile(input, maximum, code) {
  const path = lstatSync(input.file, { bigint: true, throwIfNoEntry: false });
  const algorithm = input.sha512 === undefined ? "sha256" : "sha512";
  const expected = input[algorithm];
  const format = algorithm === "sha256" ? /^[a-f0-9]{64}$/u : /^[a-f0-9]{128}$/u;
  check(path?.isFile() && format.test(expected), code);
  const size = Number(path.size);
  check(size > 0 && size <= maximum && (input.size === undefined || size === input.size), code);
  return { path, size, algorithm, expected };
}

// Every parser, replay and executable consumes the verified copy in the case's private scratch.
export function copyVerifiedCapture(input, destination, { maximum, code, executable = false }) {
  const capture = captureFile(input, maximum, code);
  const { path, size } = capture;
  const flags = fsFlags.O_RDONLY | (fsFlags.O_NOFOLLOW ?? 0) | (fsFlags.O_NONBLOCK ?? 0);
  const source = openSync(input.file, flags);
  try {
    const descriptor = fstatSync(source, { bigint: true });
    check(
      descriptor.isFile() && sameIdentity(path, descriptor) && descriptor.size === path.size,
      code,
    );
    saveCaptureBytes(source, destination, capture, executable ? 0o700 : 0o600, code);
    return { file: destination, size };
  } finally {
    closeSync(source);
  }
}

export function requireUnchangedInstallations(...bindings) {
  for (const binding of bindings) {
    if (binding && installationDigest(binding.artifact.installDir) !== binding.subject.sha256)
      throw new Error("installation changed during qualification");
  }
}

function requireManifest(record) {
  if (record.schemaVersion !== 1 || !["checkout", "npm", "tarball"].includes(record.from))
    throw new Error("unsupported manifest");
}

function packageIdentity(installDir, version) {
  const lock = readJson(join(installDir, "package-lock.json"));
  const entry = lock.packages?.["node_modules/@oscharko-dev/keiko"];
  if (entry?.version !== version || !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(entry.integrity))
    throw new Error("unidentified package");
  return entry.integrity;
}

// Include the actual shipped UI, server and vendored workspaces in addition to the CLI.
export function installed(recordPath) {
  const record = readJson(recordPath);
  const installDir = realpathSync(join(dirname(recordPath), "install"));
  const root = join(installDir, "node_modules", "@oscharko-dev", "keiko");
  const bin = join(root, "dist", "cli", "index.js");
  requireManifest(record);
  if (
    realpathSync(record.installDir) !== installDir ||
    realpathSync(record.bin) !== bin ||
    resolve(record.bin) !==
      resolve(
        record.installDir,
        "node_modules",
        "@oscharko-dev",
        "keiko",
        "dist",
        "cli",
        "index.js",
      )
  )
    throw new Error("wrong installation");
  const pkg = readJson(join(root, "package.json"));
  if (
    pkg.name !== "@oscharko-dev/keiko" ||
    pkg.version !== record.productVersion ||
    !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(pkg.version)
  )
    throw new Error("wrong product");
  const subject = {
    from: record.from,
    version: pkg.version,
    sha256: installationDigest(installDir),
    payloadSha256: packagePayloadDigest(root),
    integrity: packageIdentity(installDir, pkg.version),
  };
  return {
    subject,
    artifact: { schemaVersion: 1, from: record.from, productVersion: pkg.version, bin, installDir },
  };
}

export async function scratch(operation) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-release-"));
  return withCaseCleanup(
    Promise.resolve().then(() => {
      if (process.platform === "win32") {
        protectWindowsOwnerPrivateFile(root, {
          securityLogSink: nullSecurityLogSink(),
          inheritToChildren: true,
        });
        verifyWindowsDiagnosticCustody(root, diagnosticDirectory(root));
      }
      return operation(root);
    }),
    () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  );
}

const selectionHeaders = new Map([
  ["LAB-0033", ["files-source-limit-controls", "release-lab-files-controls"]],
  ["LAB-0412", ["customer-memory-controls", "release-lab-customer-memory"]],
  ["LAB-0154", ["portable-staging-controls", "release-lab-portable-staging"]],
  ["LAB-0430", ["native-portable-update-controls", "release-lab-portable-staging"]],
  ["LAB-0435", ["limited-browser-export-controls", "release-lab-desktop-controls"]],
  ["LAB-0436", ["cold-workbench-restore-controls", "release-lab-workbench-controls"]],
  ["LAB-0004", ["workbench-approval-reconnect-controls", "release-lab-workbench-controls"]],
  ["LAB-0005", ["workbench-retry-race-controls", "release-lab-workbench-controls"]],
  ["LAB-0437", ["files-creation-admission-controls", "release-lab-files-controls"]],
  ["LAB-0413", ["published-standalone-controls", "release-lab-published-standalone"]],
  ["LAB-0418", ["published-npm-folder-controls", "release-lab-published-npm-folders"]],
  ["LAB-0419", ["npm-closure-controls", "release-lab-npm-closure"]],
  ["LAB-0420", ["desktop-platform-controls", "release-lab-desktop-platforms"]],
  ["LAB-0421", ["checkout-gates-controls", "release-lab-checkout-gates"]],
  ["LAB-0422", ["npm-pr-resolver-controls", "release-lab-npm-prerelease"]],
  ["LAB-0423", ["npm-prerelease-updater-controls", "release-lab-npm-prerelease"]],
  ["LAB-0424", ["linux-native-dialog-controls", "release-lab-desktop-platforms"]],
  ["LAB-0425", ["speech-preparation-controls", "release-lab-speech-preparation"]],
  ["LAB-0427", ["voice-readiness-refusal-controls", "release-lab-voice-readiness-refusal"]],
  ["LAB-0428", ["files-same-fingerprint-controls", "release-lab-files-controls"]],
  ["LAB-0429", ["workbench-agent-selection-controls", "release-lab-workbench-controls"]],
  ["LAB-0438", ["workbench-custom-agent-controls", "release-lab-workbench-controls"]],
  ["LAB-0431", ["files-bind-admission-controls", "release-lab-files-controls"]],
  ["LAB-0432", ["grounded-logical-synthesis-controls", "release-lab-models-controls"]],
  ["LAB-0433", ["files-failed-edge-navigation-controls", "release-lab-files-controls"]],
  ["LAB-0434", ["files-folder-selection-controls", "release-lab-files-controls"]],
  ["LAB-0060", ["gateway-transport-controls", "release-lab-models-controls"]],
]);

export function selectionReportIdentity(ids) {
  const special = ids.length === 1 ? selectionHeaders.get(ids[0]) : undefined;
  const [kind, instrumentId] = special ?? ["selected-controls", "release-lab-selected-controls"];
  return { kind, instrumentId };
}

export function header(kind, instrumentId = "release-lab-selected-controls") {
  return {
    schemaVersion: 1,
    kind,
    instrumentId,
    labVersion: evidenceVersion(repo),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
  };
}

// A run can take hours. Refuse a destination that could not hold its receipt before it starts.
export function requireFreshReceipt(path) {
  const parent = lstatSync(realpathSync(dirname(resolve(path))));
  if (!parent.isDirectory() || lstatSync(path, { throwIfNoEntry: false }))
    throw new Error("receipt destination unavailable");
}

export function recordReceipt(path, body) {
  if (body.labVersion !== evidenceVersion(repo))
    throw new Error("instrument changed during execution");
  writeFileSync(path, JSON.stringify(body, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

function secretSpellings(value) {
  const uri = encodeURIComponent(value.toWellFormed());
  const bytes = Buffer.from(value);
  const json = JSON.stringify(value).slice(1, -1);
  const singleQuotedLocator = json.replaceAll('\\"', '"').replaceAll("'", "\\'");
  return [
    value,
    json,
    singleQuotedLocator,
    uri,
    uri.replace(/%[A-F0-9]{2}/gu, (encoded) => encoded.toLowerCase()),
    bytes.toString("base64"),
    bytes.toString("base64url"),
  ];
}

function collectSecret(target, value) {
  if (typeof value !== "string" || value.length === 0) return;
  for (const variant of secretSpellings(value)) target.add(variant);
}

export function holdDiagnosticSecret(value) {
  const secrets = diagnosticSecrets.getStore();
  if (secrets) collectSecret(secrets, value);
}

function diagnosticReplacer(secrets) {
  const alternatives = [...secrets].sort((a, b) => b.length - a.length);
  const exact = alternatives.length
    ? new RegExp(alternatives.map(RegExp.escape).join("|"), "gu")
    : null;
  return (key, value) => {
    if (!diagnosticTextFields.has(key) || typeof value !== "string") return value;
    return redact(exact ? value.replaceAll(exact, "[REDACTED]") : value);
  };
}

function diagnosticField(source, key) {
  try {
    return Reflect.get(source, key);
  } catch {
    return unsupportedField;
  }
}

function diagnosticText(text, budget) {
  if (typeof text !== "string") return "[UNSUPPORTED]";
  if (text.length > MAX_DIAGNOSTIC_FIELD || text.length > budget.text.remaining)
    return "[TRUNCATED]";
  budget.text.remaining -= text.length;
  return text;
}

function aggregateMembers(members, budget, depth, active) {
  if (types.isProxy(members) || !Array.isArray(members)) return [{ name: "UnsupportedMembers" }];
  const bounded = [];
  for (let index = 0; index < Math.min(members.length, MAX_DIAGNOSTIC_MEMBERS); index++) {
    bounded.push(errorTree(diagnosticField(members, index), budget, depth, active));
  }
  if (members.length > MAX_DIAGNOSTIC_MEMBERS) bounded.push({ name: "TruncatedMembers" });
  return bounded;
}

function errorDetails(error, budget, depth, active) {
  const fields = {
    name: diagnosticText(diagnosticField(error, "name"), budget),
    message: diagnosticText(diagnosticField(error, "message"), budget),
  };
  for (const key of ["stack", "code"]) {
    const text = diagnosticField(error, key);
    if (text !== undefined) fields[key] = diagnosticText(text, budget);
  }
  if (Object.hasOwn(error, "cause")) {
    fields.cause = errorTree(diagnosticField(error, "cause"), budget, depth + 1, active);
  }
  if (error instanceof AggregateError) {
    fields.errors = aggregateMembers(diagnosticField(error, "errors"), budget, depth + 1, active);
  }
  return fields;
}

function errorTree(error, budget, depth = 0, active = new Set()) {
  if (depth >= MAX_DIAGNOSTIC_DEPTH || budget.nodes <= 0) return { name: "TruncatedError" };
  budget.nodes -= 1;
  if (typeof error === "string")
    return { name: "ThrownString", message: diagnosticText(error, budget) };
  if (error === unsupportedField) return { name: "UnsupportedError" };
  if (!Error.isError(error)) return { name: "ThrownValue", type: typeof error };
  if (active.has(error)) return { name: "CircularError" };
  active.add(error);
  try {
    return errorDetails(error, budget, depth, active);
  } catch {
    return { name: "UnsupportedError" };
  } finally {
    active.delete(error);
  }
}

function sameIdentity(first, second) {
  return first.dev === second.dev && first.ino === second.ino;
}

function hasPosixDiagnosticCustody(stat) {
  const owner = process.getuid?.();
  return owner !== undefined && stat.uid === BigInt(owner) && (stat.mode & 0o077n) === 0n;
}

function requireDiagnosticMacPermissions(path) {
  if (process.platform !== "darwin") return;
  const listing = execFileSync("/bin/ls", ["-lde", path], {
    encoding: "utf8",
    env: { LC_ALL: "C" },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5000,
    maxBuffer: 16384,
  }).trimEnd();
  if (listing.includes("\n") || !/^[d-][rwxstST-]{9}[ @]/u.test(listing))
    throw new Error("private diagnostics path has unverified access entries");
}

function diagnosticDirectory(parent, expected) {
  const current = lstatSync(parent, { bigint: true });
  if (
    !current.isDirectory() ||
    (expected && !sameIdentity(current, expected)) ||
    (process.platform !== "win32" && !hasPosixDiagnosticCustody(current))
  )
    throw new Error("private diagnostics directory unavailable");
  requireDiagnosticMacPermissions(parent);
  return current;
}

function verifyWindowsDiagnosticCustody(parent, expected, target, opened) {
  const paths = target ? [parent, target] : [parent];
  const {
    principal,
    files: [directory, file],
  } = inspectWindowsOwnerPrivateFiles(paths, {
    securityLogSink: nullSecurityLogSink(),
  });
  const current = diagnosticDirectory(parent, expected);
  if (
    !directory ||
    windowsOwnerPrivateDirectoryVerdict(directory, principal, current, "none").kind !==
      "owner-private"
  )
    throw new Error("private diagnostics directory unavailable");
  if (
    opened &&
    (!file || windowsOwnerPrivateVerdict(file, principal, opened, "none").kind !== "owner-private")
  )
    throw new Error("private diagnostics file unavailable");
}

function diagnosticLocation(path) {
  const absolute = resolve(path);
  const name = basename(absolute);
  if (process.platform === "win32" && /[:*?"<>|]/u.test(name))
    throw new Error("private diagnostics filename unavailable");
  const parent = realpathSync.native(dirname(absolute));
  const fromRepo = relative(realpathSync.native(repo), parent);
  if (!(isAbsolute(fromRepo) || fromRepo === ".." || fromRepo.startsWith(`..${sep}`)))
    throw new Error("private diagnostics must be outside the checkout");
  return { parent, name };
}

function privateDiagnosticDestination(path, custody) {
  const { parent, name } = diagnosticLocation(path);
  if (custody && parent !== custody.parent)
    throw new Error("private diagnostics directory changed");
  const expected = diagnosticDirectory(parent, custody?.identity);
  if (process.platform === "win32") verifyWindowsDiagnosticCustody(parent, expected);
  return { parent, expected, target: join(parent, name + ".errors.json") };
}

function privateDiagnosticChild(path) {
  const { parent, name } = diagnosticLocation(path);
  const current = lstatSync(parent, { bigint: true });
  if (
    !current.isDirectory() ||
    current.uid !== BigInt(process.getuid()) ||
    (current.mode & 0o022n) !== 0n ||
    hasPosixDiagnosticCustody(current)
  )
    throw new Error("shared diagnostics parent unavailable");
  requireDiagnosticMacPermissions(parent);
  const child = join(parent, name + ".diagnostics");
  mkdirSync(child, { mode: 0o700 });
  if (!sameIdentity(current, lstatSync(parent, { bigint: true })))
    throw new Error("shared diagnostics parent changed");
  return {
    path: join(child, "failure"),
    custody: { parent: child, identity: diagnosticDirectory(child) },
  };
}

export function writeFailureDiagnostics(capture, path) {
  const result = capture.write(path);
  if (result !== "withheld" || process.platform === "win32") return result;
  try {
    const child = privateDiagnosticChild(path);
    return capture.write(child.path, child.custody);
  } catch {
    return "withheld";
  }
}

function writePrivateDiagnostic(path, body, custody) {
  const { parent, expected, target } = privateDiagnosticDestination(path, custody);
  const options = { artifactClass: "support-report", trustedRoot: parent };
  const descriptor = openSafeArtifactFile(target, { ...options, mode: "exclusive-create" });
  let opened;
  let written = false;
  try {
    opened = fstatSync(descriptor, { bigint: true });
    diagnosticDirectory(parent, expected);
    if (process.platform === "win32") {
      protectWindowsOwnerPrivateFile(target, { securityLogSink: nullSecurityLogSink() });
      verifyWindowsDiagnosticCustody(parent, expected, target, opened);
    } else if (!hasPosixDiagnosticCustody(opened)) {
      throw new Error("private diagnostics file unavailable");
    }
    requireDiagnosticMacPermissions(target);
    verifySafeArtifactFileDescriptor(descriptor, target, options);
    writeFileSync(descriptor, body);
    written = true;
  } finally {
    try {
      closeSync(descriptor);
    } finally {
      if (!written && opened) {
        removeSafeArtifactFile(target, options, (fd) =>
          sameIdentity(opened, fstatSync(fd, { bigint: true })),
        );
      }
    }
  }
}

export function privateFailureCapture(known = []) {
  const secrets = new Set();
  for (const value of known) collectSecret(secrets, value);
  const failures = [];
  const text = { remaining: MAX_DIAGNOSTIC_TEXT };
  let omittedFailures = 0;
  return {
    run: (operation) => diagnosticSecrets.run(secrets, operation),
    record(location, error) {
      if (failures.length >= MAX_DIAGNOSTIC_FAILURES) {
        omittedFailures++;
        return;
      }
      failures.push({
        ...location,
        error: errorTree(error, { nodes: MAX_DIAGNOSTIC_NODES, text }),
      });
    },
    write(path, custody) {
      if (failures.length === 0) return "absent";
      try {
        const detail = { schemaVersion: 1, failures, omittedFailures };
        writePrivateDiagnostic(
          path,
          JSON.stringify(detail, diagnosticReplacer(secrets), 2) + "\n",
          custody,
        );
        return "written";
      } catch {
        return "withheld";
      }
    },
  };
}
