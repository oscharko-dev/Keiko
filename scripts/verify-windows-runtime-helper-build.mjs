import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runRuntimeSupervisorBuild } from "./build-runtime-supervisor.mjs";
import { runSecureWorkspaceReadBuild } from "./build-secure-workspace-read.mjs";
import { sha256FileChunked } from "./lib/digest.mjs";
import { loadWindowsPortableApproval } from "./lib/portable-step-node.mjs";
import { resolveWindowsRuntimeMsvcEnv, WINDOWS_RUNTIME_TOOLCHAIN } from "./lib/windows-msvc.mjs";
import { hashHelperSourceTree } from "./stage-dev-coding-runtime.mjs";
import { windowsNativeHelperApprovalFailures } from "./stage-portable-runtime.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const TARGET = "windows-x64";

function helperBuilds(approval, secureRead, supervisor) {
  if (approval.runtimeSupervisor === undefined) {
    throw new Error("The Windows runtime approval has no supervisor.");
  }
  return [
    {
      name: "keiko-secure-workspace-read",
      source: "native/secure-workspace-read",
      sourceTreeSha256: approval.helperSourceTreeSha256,
      build: secureRead,
    },
    {
      name: "keiko-runtime-supervisor",
      source: "native/runtime-supervisor/windows",
      sourceTreeSha256: approval.runtimeSupervisor.sourceTreeSha256,
      build: supervisor,
    },
  ];
}

function sourceTree(checkedOut, helper) {
  const sha256 = hashHelperSourceTree(join(checkedOut, helper.source));
  if (sha256 !== helper.sourceTreeSha256) {
    throw new Error(
      `${helper.name} source differs from the Windows runtime approval: found ${sha256}, approved ${helper.sourceTreeSha256}.`,
    );
  }
  return sha256;
}

async function buildHelper(helper, scratch, environment, report) {
  const output = join(scratch, `${helper.name}.exe`);
  const status = await helper.build({
    argv: [process.execPath, helper.name, TARGET, output],
    environment,
    resolveMsvcEnvImpl: () => environment,
  });
  if (status !== 0) throw new Error(`${helper.name} build failed (exit ${String(status)}).`);
  const file = lstatSync(output, { throwIfNoEntry: false });
  if (file === undefined || !file.isFile() || file.nlink !== 1) {
    throw new Error(`${helper.name} build did not produce one regular file.`);
  }
  const result = {
    name: helper.name,
    sizeBytes: file.size,
    unsignedSha256: sha256FileChunked(output, file.size),
    sourceTreeSha256: helper.sourceTreeSha256,
  };
  report(
    `${result.name} unsigned SHA-256=${result.unsignedSha256} size=${String(result.sizeBytes)} source SHA-256=${result.sourceTreeSha256}`,
  );
  return result;
}

function reportToolchain(environment, toolchain, report) {
  const sdk = environment.WindowsSDKVersion;
  const tools = environment.VCToolsVersion;
  if (tools !== toolchain.msvc.version) {
    throw new Error("The Windows runtime toolchain resolved an unapproved MSVC tools version.");
  }
  if (sdk !== toolchain.windowsSdk.version) {
    throw new Error("The Windows runtime toolchain did not resolve the approved Windows SDK.");
  }
  const { compilerVersion, linkerVersion } = toolchain.msvc;
  report(
    `VCToolsVersion=${tools}; cl.exe=${compilerVersion}; link.exe=${linkerVersion}; SDK=${sdk}`,
  );
}

const DEFAULT_BUILD = {
  root: ROOT,
  platform: process.platform,
  arch: process.arch,
  loadApproval: loadWindowsPortableApproval,
  resolveEnvironment: resolveWindowsRuntimeMsvcEnv,
  secureRead: runSecureWorkspaceReadBuild,
  supervisor: runRuntimeSupervisorBuild,
  toolchain: WINDOWS_RUNTIME_TOOLCHAIN,
  report: (line) => process.stdout.write(`${line}\n`),
};

/** Rebuild both unsigned helpers through their normal build paths and compare their compiled pins. */
export async function verifyWindowsRuntimeHelperBuild(options = {}) {
  const {
    root,
    platform,
    arch,
    loadApproval,
    resolveEnvironment,
    secureRead,
    supervisor,
    toolchain,
    report,
  } = {
    ...DEFAULT_BUILD,
    ...options,
  };
  if (platform !== "win32" || arch !== "x64") {
    throw new Error("Windows runtime helper build proof requires a native Windows x64 process.");
  }
  const approval = loadApproval();
  const helpers = helperBuilds(approval, secureRead, supervisor);
  for (const helper of helpers) sourceTree(root, helper);
  const environment = resolveEnvironment();
  reportToolchain(environment, toolchain, report);
  const scratch = mkdtempSync(join(tmpdir(), "keiko-windows-runtime-helpers-"));
  const [secureReadHelper, supervisorHelper] = helpers;
  try {
    const built = [
      await buildHelper(secureReadHelper, scratch, environment, report),
      await buildHelper(supervisorHelper, scratch, environment, report),
    ];
    for (const helper of helpers) sourceTree(root, helper);
    const failures = windowsNativeHelperApprovalFailures(built, approval);
    if (failures.length !== 0) throw new Error(failures.join("\n"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await verifyWindowsRuntimeHelperBuild();
    process.stdout.write("Windows runtime helper build proof passed.\n");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Windows runtime helper build proof failed: ${message}\n`);
    process.exitCode = 1;
  }
}
