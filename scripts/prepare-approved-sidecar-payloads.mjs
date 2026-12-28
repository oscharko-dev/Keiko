import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { loadPortableRuntimeApprovals } from "./portable-runtime-approvals.mjs";
import { hashDirectoryTree, PORTABLE_TARGET_NAMES, sha256File } from "./portable-runtime.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { createPortableZipAdapter } from "./stage-portable-runtime.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// A hosted runner occasionally loses one download (a stalled connection ends in the timeout). A
// bounded number of fresh attempts with a short pause absorbs that; a refused, redirected,
// oversized or mismatching input is never retried. Worst case per input: three attempts of
// DOWNLOAD_TIMEOUT_MS plus the pauses, so the three inputs of a runtime stay well inside the
// 60-minute Portable assets job.
const DOWNLOAD_TIMEOUT_MS = 180_000;
export const DOWNLOAD_ATTEMPTS = 3;
const RETRY_PAUSES_MS = Object.freeze([2_000, 5_000]);
const MAX_RETRY_AFTER_MS = 30_000;
const TRANSIENT_FETCH_MESSAGES = new Set(["fetch failed", "terminated"]);
const LICENSE_MAX_BYTES = 1024 * 1024;
const PROTOCOL_SCHEMA_MAX_BYTES = 16 * 1024 * 1024;
const ARCHIVE_FINAL_HOSTS = Object.freeze([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
  "opencode.ai",
]);
const RAW_EVIDENCE_FINAL_HOSTS = Object.freeze(["raw.githubusercontent.com"]);
export const SPEC_EXECUTABLE_DIR = "bin";
const SPEC_EVIDENCE_DIR = "evidence";
const DEFAULT_PREPARE_DEPS = Object.freeze({ fetchFn: globalThis.fetch, sleep: delay });

function fail(message) {
  throw new Error(`prepare-sidecar-payloads: ${message}`);
}

export function parsePrepareArgs(argv) {
  const options = {
    archives: new Map(),
    license: undefined,
    outputRoot: undefined,
    protocolSchema: undefined,
    target: "",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) fail(`${arg} requires a value`);
    applyPrepareArgument(options, arg, value);
    index += 1;
  }
  if (!PORTABLE_TARGET_NAMES.includes(options.target)) {
    fail(`--target must be one of ${PORTABLE_TARGET_NAMES.join(", ")}`);
  }
  options.outputRoot ??= resolve(repoRoot, ".portable-sidecar-payloads");
  return options;
}

function applyPrepareArgument(options, arg, value) {
  if (arg === "--target") options.target = value;
  else if (arg === "--output-root") options.outputRoot = resolve(value);
  else if (arg === "--archive") addLocalArchive(options.archives, value);
  else if (arg === "--license") options.license = resolve(value);
  else if (arg === "--protocol-schema") options.protocolSchema = resolve(value);
  else fail(`unsupported argument ${arg}`);
}

export function validateProtocolSchemaBytes(rawBytes, schema) {
  const digest = createHash("sha256").update(rawBytes).digest("hex");
  if (digest !== schema.sha256) fail("protocol schema digest mismatch");
  try {
    JSON.parse(rawBytes.toString("utf8"));
  } catch {
    fail("protocol schema is not valid JSON");
  }
  return digest;
}

function addLocalArchive(archives, value) {
  const separator = value.indexOf("=");
  if (separator <= 0) fail("--archive must use <runtime-name>=<path>");
  archives.set(value.slice(0, separator), resolve(value.slice(separator + 1)));
}

function assertApprovedResponseUrl(responseUrl, context, allowedHosts) {
  let url;
  try {
    url = new URL(responseUrl);
  } catch {
    fail(`${context} redirect target is not a valid URL`);
  }
  if (url.protocol !== "https:" || !allowedHosts.includes(url.hostname)) {
    fail(`${context} redirect target host is not approved for ${context}`);
  }
}

function assertImmutableSchemaRedirect(sourceUrl, finalUrl, context) {
  if (
    context === "protocol schema" &&
    new URL(finalUrl).toString() !== new URL(sourceUrl).toString()
  ) {
    fail("protocol schema redirect target must remain commit-addressed");
  }
}

async function streamToFile(body, destination, maxBytes) {
  mkdirSync(dirname(destination), { recursive: true });
  const output = await open(destination, "wx");
  const hash = createHash("sha256");
  let sizeBytes = 0;
  try {
    for await (const rawChunk of body) {
      const chunk = Buffer.from(rawChunk);
      sizeBytes += chunk.byteLength;
      if (sizeBytes > maxBytes) fail("approved input size is outside limits");
      hash.update(chunk);
      await output.write(chunk);
    }
    if (sizeBytes === 0) fail("approved input size is outside limits");
    await output.close();
    return hash.digest("hex");
  } catch (error) {
    await output.close();
    rmSync(destination, { force: true });
    throw error;
  }
}

class TransientDownloadError extends Error {
  name = "TransientDownloadError";

  constructor(message, retryAfterMs) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMs(response) {
  const seconds = Number(response.headers?.get?.("retry-after"));
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
    : undefined;
}

async function discardBody(response) {
  if (typeof response.body?.cancel === "function") await response.body.cancel();
}

function isTransientDownloadFailure(error) {
  if (error instanceof TransientDownloadError) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  return error instanceof TypeError && TRANSIENT_FETCH_MESSAGES.has(error.message);
}

async function withDownloadRetry(attempt, download, context, deps) {
  try {
    await download();
  } catch (error) {
    if (attempt >= DOWNLOAD_ATTEMPTS || !isTransientDownloadFailure(error)) throw error;
    const pause = error.retryAfterMs ?? RETRY_PAUSES_MS[attempt - 1] ?? 0;
    console.error(
      `approved ${context} download attempt ${String(attempt)} of ${String(DOWNLOAD_ATTEMPTS)} failed (${error.name}); retrying in ${String(pause)} ms`,
    );
    await (deps.sleep ?? delay)(pause);
    await withDownloadRetry(attempt + 1, download, context, deps);
  }
}

async function downloadVerified(url, expected, destination, allowedFinalHosts, context, deps) {
  await withDownloadRetry(
    1,
    () => downloadVerifiedOnce(url, expected, destination, allowedFinalHosts, context, deps),
    context,
    deps,
  );
}

async function downloadVerifiedOnce(url, expected, destination, allowedFinalHosts, context, deps) {
  const { maxBytes, sha256 } = expected;
  const response = await deps.fetchFn(url, {
    redirect: "follow",
    signal: globalThis.AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  // The redirect checks come first: an unapproved redirect is refused, never retried, even when
  // the host it reached answers with a transient status.
  const finalUrl = response.url === "" ? url : response.url;
  try {
    assertApprovedResponseUrl(finalUrl, context, allowedFinalHosts);
    assertImmutableSchemaRedirect(url, finalUrl, context);
  } catch (error) {
    await discardBody(response);
    throw error;
  }
  if (!response.ok) {
    const message = `download failed for approved input: HTTP ${String(response.status)}`;
    await discardBody(response);
    if (response.status === 429 || response.status >= 500)
      throw new TransientDownloadError(message, retryAfterMs(response));
    fail(message);
  }
  if (response.body === null || response.body === undefined) fail("approved input has no body");
  const digest = await streamToFile(response.body, destination, maxBytes);
  if (digest !== sha256) {
    rmSync(destination, { force: true });
    fail("approved input digest mismatch");
  }
}

async function materializeInput(
  url,
  expected,
  destination,
  localPath,
  allowedFinalHosts,
  context,
  deps,
) {
  if (localPath !== undefined) {
    if (!existsSync(localPath) || !statSync(localPath).isFile()) {
      fail("local input path must be an existing file");
    }
    if ((await sha256File(localPath)) !== expected.sha256) fail("local input digest mismatch");
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(localPath, destination);
    return;
  }
  await downloadVerified(url, expected, destination, allowedFinalHosts, context, deps);
}

async function verifyProtocolSchema(runtime, runtimeRoot, localPath, deps) {
  const schemaPath = join(runtimeRoot, "protocol-schema.raw.json");
  try {
    await materializeInput(
      runtime.protocolSchema.url,
      { maxBytes: PROTOCOL_SCHEMA_MAX_BYTES, sha256: runtime.protocolSchema.sha256 },
      schemaPath,
      localPath,
      RAW_EVIDENCE_FINAL_HOSTS,
      "protocol schema",
      deps,
    );
    validateProtocolSchemaBytes(readFileSync(schemaPath), runtime.protocolSchema);
  } finally {
    rmSync(schemaPath, { force: true });
  }
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { encoding: "utf8", ...options });
  if (result.error !== undefined || result.status !== 0) {
    fail(`${cmd} failed while extracting approved archive`);
  }
  return result;
}

function runResolvedHostExecutable(cmd, args, options = {}) {
  return run(resolveHostExecutable(cmd), args, options);
}

function assertSafeSingleExecutableEntry(entries, executableName) {
  if (entries.length !== 1 || entries[0] !== executableName) {
    fail(`approved archive must contain exactly one entry named ${executableName}`);
  }
}

export function extractApprovedExecutable(
  archivePath,
  executableName,
  destination,
  archiveAdapter,
) {
  const adapter = archiveAdapter ?? approvedArchiveAdapter(archivePath);
  assertSafeSingleExecutableEntry(adapter.list(archivePath), executableName);
  const extractRoot = mkdtempSync(join(tmpdir(), "keiko-sidecar-extract-"));
  try {
    adapter.extract(archivePath, extractRoot);
    const extracted = join(extractRoot, executableName);
    if (!existsSync(extracted) || !statSync(extracted).isFile()) {
      fail("approved archive did not produce the expected executable");
    }
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(extracted, destination);
    chmodExecutable(destination);
  } finally {
    rmSync(extractRoot, { recursive: true, force: true });
  }
}

function approvedArchiveAdapter(archivePath) {
  return archivePath.endsWith(".tar.gz")
    ? createPortableTarAdapter(runResolvedHostExecutable)
    : createPortableZipAdapter(process.platform, runResolvedHostExecutable);
}

export function createPortableTarAdapter(commandRunner = runResolvedHostExecutable) {
  return {
    list(archivePath) {
      const names = tarLines(runTarCommand(commandRunner, ["-tzf", archivePath]));
      const details = tarLines(runTarCommand(commandRunner, ["-tvzf", archivePath]));
      if (names.length !== details.length || details.some((line) => line[0] !== "-")) {
        fail("approved tar archive must contain only regular files");
      }
      return names;
    },
    extract(archivePath, extractRoot) {
      runTarCommand(commandRunner, ["-xzf", archivePath, "-C", extractRoot, "--no-same-owner"]);
    },
  };
}

function runTarCommand(commandRunner, args) {
  try {
    const result = commandRunner("tar", args);
    if (typeof result?.stdout !== "string") fail("approved tar command returned invalid output");
    return result.stdout;
  } catch {
    fail("approved tar archive command failed");
  }
}

function tarLines(output) {
  return output
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function chmodExecutable(path) {
  try {
    chmodSync(path, 0o755);
  } catch {
    // Best-effort on Windows.
  }
}

export function sidecarSbomDocument(runtime, target, executableSha256) {
  const version = runtime.upstream.version;
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      component: {
        type: "application",
        name: runtime.name,
        version,
      },
    },
    components: [
      {
        type: "application",
        name: runtime.upstream.name,
        version,
        purl: `pkg:github/${runtime.upstream.owner}/${runtime.upstream.repository}@${runtime.upstream.tag}`,
        licenses: [{ license: { id: runtime.license.spdxId } }],
        hashes: [{ alg: "SHA-256", content: executableSha256 }],
        externalReferences: [
          {
            type: "distribution",
            url: runtime.archives[target].url,
            hashes: [{ alg: "SHA-256", content: runtime.archives[target].sha256 }],
          },
        ],
      },
    ],
  };
}

async function extractVerifiedRuntimeExecutable(runtime, target, sourceRoot, archivePath) {
  const archive = runtime.archives[target];
  const executableRelative = `${SPEC_EXECUTABLE_DIR}/${archive.executableName}`;
  extractApprovedExecutable(
    archivePath,
    archive.executableName,
    join(sourceRoot, SPEC_EXECUTABLE_DIR, archive.executableName),
  );
  const executableSha256 = await sha256File(join(sourceRoot, executableRelative));
  const executableTreeSha256 = hashDirectoryTree(sourceRoot);
  if (executableTreeSha256 !== archive.executableTreeSha256) {
    fail("approved executable tree digest mismatch");
  }
  return { executableRelative, executableSha256 };
}

function writeSidecarSbom(runtime, target, sourceRoot, executableSha256) {
  const document = `${JSON.stringify(sidecarSbomDocument(runtime, target, executableSha256), null, 2)}\n`;
  const generatedSha256 = createHash("sha256").update(document, "utf8").digest("hex");
  if (generatedSha256 !== runtime.archives[target].sbomSha256) {
    fail("generated sidecar SBOM digest does not match approved catalog");
  }
  writeFileSync(join(sourceRoot, SPEC_EVIDENCE_DIR, "sbom.cdx.json"), document);
}

export function sidecarSpecDocument(runtime, target, sourceRoot, executableRelative) {
  const archive = runtime.archives[target];
  return {
    approvalSchemaVersion: 2,
    name: runtime.name,
    kind: runtime.kind,
    sourceRoot,
    executablePath: executableRelative,
    licenseEvidencePath: `${SPEC_EVIDENCE_DIR}/LICENSE`,
    sbomEvidencePath: `${SPEC_EVIDENCE_DIR}/sbom.cdx.json`,
    upstream: runtime.upstream,
    adapterCompatibility: runtime.adapterCompatibility,
    protocolSchema: runtime.protocolSchema,
    releaseApproval: runtime.releaseApproval,
    license: {
      spdxId: runtime.license.spdxId,
      url: runtime.license.url,
      sha256: runtime.license.sha256,
    },
    archive: {
      platformTarget: target,
      url: archive.url,
      sizeBytes: archive.sizeBytes,
      sha256: archive.sha256,
    },
    platformTarget: target,
    executableTreeAlgorithm: runtime.executableTreeAlgorithm,
    expectedExecutableTreeSha256: archive.executableTreeSha256,
    expectedPayloadSha256: hashDirectoryTree(sourceRoot),
  };
}

async function prepareRuntime(runtime, target, options, deps) {
  const archive = runtime.archives[target];
  const runtimeRoot = join(options.outputRoot, target, runtime.name);
  const sourceRoot = join(runtimeRoot, "payload");
  rmSync(runtimeRoot, { recursive: true, force: true });
  mkdirSync(join(sourceRoot, SPEC_EVIDENCE_DIR), { recursive: true });
  const archivePath = join(runtimeRoot, basename(new URL(archive.url).pathname));
  await materializeInput(
    archive.url,
    { maxBytes: archive.sizeBytes, sha256: archive.sha256 },
    archivePath,
    options.archives.get(runtime.name),
    ARCHIVE_FINAL_HOSTS,
    "archive",
    deps,
  );
  if (statSync(archivePath).size !== archive.sizeBytes) fail("approved archive size mismatch");
  const protocolSchemaVerifier = deps.protocolSchemaVerifier ?? verifyProtocolSchema;
  await protocolSchemaVerifier(runtime, runtimeRoot, options.protocolSchema, deps);
  const { executableRelative, executableSha256 } = await extractVerifiedRuntimeExecutable(
    runtime,
    target,
    sourceRoot,
    archivePath,
  );
  await materializeInput(
    runtime.license.url,
    { maxBytes: LICENSE_MAX_BYTES, sha256: runtime.license.sha256 },
    join(sourceRoot, SPEC_EVIDENCE_DIR, "LICENSE"),
    options.license,
    RAW_EVIDENCE_FINAL_HOSTS,
    "license",
    deps,
  );
  writeSidecarSbom(runtime, target, sourceRoot, executableSha256);
  const spec = sidecarSpecDocument(runtime, target, sourceRoot, executableRelative);
  const specPath = join(runtimeRoot, `${runtime.name}.spec.json`);
  writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`);
  return { name: runtime.name, payloadSha256: spec.expectedPayloadSha256, specPath };
}

export async function prepareApprovedSidecarPayloads(
  argv,
  deps = DEFAULT_PREPARE_DEPS,
  root = repoRoot,
) {
  const options = parsePrepareArgs(argv);
  const approvals = loadPortableRuntimeApprovals(root);
  // One runtime after another: each one downloads and extracts into the same output root.
  const results = await approvals.sidecarRuntimes.reduce(
    async (prepared, runtime) => [
      ...(await prepared),
      await prepareRuntime(runtime, options.target, options, deps),
    ],
    Promise.resolve([]),
  );
  return { results, target: options.target };
}

if (startedDirectly(import.meta)) {
  try {
    const summary = await prepareApprovedSidecarPayloads(process.argv.slice(2));
    for (const entry of summary.results) {
      console.log(
        `prepared ${entry.name} for ${summary.target}: payload ${entry.payloadSha256.slice(0, 12)} spec ${entry.specPath}`,
      );
    }
    if (summary.results.length === 0) {
      console.log(`no approved sidecar runtimes configured for ${summary.target}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
