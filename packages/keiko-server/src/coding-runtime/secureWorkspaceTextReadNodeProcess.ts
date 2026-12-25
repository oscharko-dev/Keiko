import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { relative, sep } from "node:path";
import { proveWorkspacePathAbsent } from "./secureWorkspaceTextReadAbsence.js";
import { requireCreatedChild } from "./nativeChildCreation.js";
import { secureWorkspaceReadArtifactByteCap } from "./secureWorkspaceTextReadArtifact.js";
import type { SecureWorkspaceTextReadArtifact } from "./secureWorkspaceTextReadArtifact.js";
import {
  createSecureWorkspaceReadProcessPort,
  type SecureWorkspaceReadChild,
  type SecureWorkspaceReadProcessSpawn,
  type SecureWorkspaceTextReadProcess,
  type SecureWorkspaceTextReadProcessFactory,
} from "./secureWorkspaceTextReadProcess.js";
import { encodeSecureWorkspaceReadResponse } from "./secureWorkspaceTextReadProtocol.js";
import {
  isWindowsProgramCreationRefusalCode,
  pinnedWindowsProgramSource,
  probeWindowsProgram,
  discardWindowsProgramProbe,
  recordWindowsProgramExchanged,
  rememberWindowsProgramRefusal,
  type WindowsLaunchProbeOutcome,
  type WindowsProbeSource,
} from "./windowsProgramProbe.js";
import type { PortableSecureWorkspaceReadBinding } from "./secureWorkspaceTextReadPortable.js";

interface NodeSpawnOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, never>>;
  readonly shell: false;
  readonly stdio: readonly ["pipe", "pipe", "pipe"];
  readonly windowsHide: true;
}

export interface SecureWorkspaceReadNodeChild {
  readonly stdin: {
    end(data?: Uint8Array): unknown;
    on(event: "error", listener: (error: unknown) => void): unknown;
  };
  readonly stdout: {
    on(event: "data" | "error", listener: ((chunk: Uint8Array) => void) | (() => void)): unknown;
  };
  readonly stderr: SecureWorkspaceReadChild["stdout"];
  kill(signal: "SIGKILL"): boolean;
  on(event: "error" | "close", listener: (code?: number | null) => void): unknown;
  once(event: "close", listener: () => void): unknown;
}

export type SecureWorkspaceReadNodeSpawn = (
  command: string,
  args: readonly [],
  options: NodeSpawnOptions,
) => SecureWorkspaceReadNodeChild;

export interface NodeSecureWorkspaceReadProcessFactoryOptions {
  readonly binding: PortableSecureWorkspaceReadBinding;
  readonly safeCwd: string;
  readonly spawn?: SecureWorkspaceReadNodeSpawn | undefined;
  readonly probeSpawn?: typeof spawnNodeChild;
}

// Use only the server-bound executable. The portable root contains runtime/,
// while a staged development or npm binding starts at the runtime directory.
async function missingReader(
  binding: PortableSecureWorkspaceReadBinding,
  artifact: SecureWorkspaceTextReadArtifact,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (artifact.target !== "win32-x64" || !sameArtifact(binding.artifact, artifact)) return false;
  const relativePath = relative(binding.resourceRoot, binding.executable).split(sep).join("/");
  if (
    relativePath !== artifact.installRelativePath &&
    "runtime/" + relativePath !== artifact.installRelativePath
  )
    return false;
  const proof = await proveWorkspacePathAbsent({
    root: binding.resourceRoot,
    relativePath,
    missingLeafOnly: true,
    signal,
  });
  return proof === "absent";
}

export function createNodeSecureWorkspaceReadProcessFactory(
  options: NodeSecureWorkspaceReadProcessFactoryOptions,
): SecureWorkspaceTextReadProcessFactory {
  const spawn = nodeProcessSpawn(options.spawn ?? spawnNodeChild);
  return Object.freeze({
    ...(options.spawn === undefined || options.probeSpawn !== undefined
      ? {
          probeWindowsStart: (
            artifact: SecureWorkspaceTextReadArtifact,
            signal: AbortSignal,
            correlationId?: string,
          ) => probeReader(options, artifact, signal, correlationId),
        }
      : {}),
    missing: (artifact: SecureWorkspaceTextReadArtifact, signal: AbortSignal | undefined) =>
      missingReader(options.binding, artifact, signal),
    create: (artifact: SecureWorkspaceTextReadArtifact) => {
      if (!sameArtifact(options.binding.artifact, artifact))
        throw new Error("secure-workspace-read-artifact-mismatch");
      const port = createSecureWorkspaceReadProcessPort({
        executable: options.binding.executable,
        cwd: options.safeCwd,
        spawn,
        ...(artifact.target === "win32-x64" ? { windows: true } : {}),
        ...(artifact.nativeProtocol === undefined
          ? {}
          : { nativeProtocol: artifact.nativeProtocol }),
        ...(artifact.snapshotProtocol === undefined
          ? {}
          : { snapshotProtocol: artifact.snapshotProtocol }),
      });
      return observeActualReaderStart(port, options, artifact);
    },
  });
}

const EMPTY_REQUEST_REPLY = Buffer.from(
  encodeSecureWorkspaceReadResponse({ status: "malformed-request" }),
);

function readerProbeSource(
  binding: PortableSecureWorkspaceReadBinding,
  correlationId?: string,
): Promise<WindowsProbeSource | undefined> {
  return pinnedWindowsProgramSource(
    {
      path: binding.executable,
      sha256: binding.artifact.sha256,
      sizeBytes: binding.helperSizeBytes,
    },
    correlationId,
  );
}

async function probeReader(
  options: NodeSecureWorkspaceReadProcessFactoryOptions,
  artifact: SecureWorkspaceTextReadArtifact,
  signal: AbortSignal,
  correlationId: string | undefined,
): Promise<WindowsLaunchProbeOutcome> {
  const { binding, safeCwd } = options;
  if (artifact.target !== "win32-x64" || !sameArtifact(binding.artifact, artifact))
    return "probe-failed";
  const source = await readerProbeSource(binding, correlationId);
  if (source === undefined) return "probe-failed";
  const spawn = options.probeSpawn ?? spawnNodeChild;
  const verdict = await probeWindowsProgram(
    {
      program: "text-reader",
      spawn: () => spawn(binding.executable, [], nodeOptions(safeCwd)),
      expected: [EMPTY_REQUEST_REPLY],
      closeInput: true,
      isRefusalCode: isWindowsProgramCreationRefusalCode,
      correlationId,
    },
    signal,
    source,
  );
  // Whatever keeps the program from being proven again, its absence included, voids the verdict.
  const after = await readerProbeSource(binding, correlationId).catch((error: unknown) => {
    discardWindowsProgramProbe(source);
    throw error;
  });
  if (source.identity === after?.identity) return verdict;
  discardWindowsProgramProbe(source);
  if (after !== undefined) recordWindowsProgramExchanged(correlationId);
  return "probe-failed";
}

function observeActualReaderStart(
  port: SecureWorkspaceTextReadProcess,
  options: NodeSecureWorkspaceReadProcessFactoryOptions,
  artifact: SecureWorkspaceTextReadArtifact,
): SecureWorkspaceTextReadProcess {
  if (
    artifact.target !== "win32-x64" ||
    (options.spawn !== undefined && options.probeSpawn === undefined)
  )
    return port;
  return {
    run: async (request): Promise<Uint8Array> => {
      const source = await readerProbeSource(options.binding, request.correlationId);
      if (source === undefined) throw new Error("secure-workspace-read-probe-binding-changed");
      const response = await port.run(request);
      // A clean exit carrying no reply is decisive. A pipe fault or cancelled invocation
      // rejects above and cannot change the remembered verdict.
      if (
        response.length === 0 &&
        source.identity ===
          (await readerProbeSource(options.binding, request.correlationId))?.identity
      )
        rememberWindowsProgramRefusal(source, "probe-silent-exit");
      return response;
    },
  };
}

function spawnNodeChild(
  command: string,
  args: readonly [],
  options: NodeSpawnOptions,
): ChildProcessWithoutNullStreams {
  const child = nodeSpawn(command, [...args], {
    cwd: options.cwd,
    env: {},
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  requireCreatedChild(child);
  return child;
}

function nodeProcessSpawn(spawn: SecureWorkspaceReadNodeSpawn): SecureWorkspaceReadProcessSpawn {
  return Object.freeze({
    spawn: (request: Parameters<SecureWorkspaceReadProcessSpawn["spawn"]>[0]) =>
      adaptNodeChild(spawn(request.command, [], nodeOptions(request.cwd))),
  });
}

function nodeOptions(cwd: string): NodeSpawnOptions {
  const options: NodeSpawnOptions = {
    cwd,
    env: {},
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  };
  return Object.freeze(options);
}

function hasReadPipes(child: Partial<SecureWorkspaceReadNodeChild>): boolean {
  if (child.stdin && child.stdout && child.stderr) return true;
  child.stdin?.on("error", () => undefined);
  child.stdout?.on("error", () => undefined);
  child.stderr?.on("error", () => undefined);
  return false;
}

function adaptNodeChild(child: SecureWorkspaceReadNodeChild): SecureWorkspaceReadChild {
  // Node can emit the creation error on its next tick without providing any streams.
  if (!hasReadPipes(child)) {
    child.on("error", () => undefined);
    throw new Error("secure-workspace-read-spawn-failed");
  }
  const reaped = new Promise<void>((resolve) => child.once("close", resolve));
  // A helper that dies before reading its request surfaces EPIPE on the stdin stream. Without a
  // listener that asynchronous stream error is an uncaught exception in the server process; the
  // close path settles the read. An input write error alone proves neither failure nor success.
  // An interrupted request does not change the reader availability decision.
  child.stdin.on("error", () => undefined);
  return Object.freeze({
    stdin: { end: (data: Uint8Array) => child.stdin.end(data) },
    stdout: child.stdout,
    stderr: child.stderr,
    on: (event: "error" | "close", listener: (code?: number | null) => void) =>
      child.on(event, listener),
    kill: () => {
      child.kill("SIGKILL");
    },
    reap: () => reaped,
  });
}

function sameArtifact(
  expected: SecureWorkspaceTextReadArtifact,
  actual: SecureWorkspaceTextReadArtifact,
): boolean {
  return (
    expected.target === actual.target &&
    expected.installRelativePath === actual.installRelativePath &&
    expected.sha256 === actual.sha256 &&
    expected.protocol === actual.protocol &&
    expected.snapshotProtocol === actual.snapshotProtocol &&
    expected.nativeProtocol === actual.nativeProtocol &&
    secureWorkspaceReadArtifactByteCap(expected) === secureWorkspaceReadArtifactByteCap(actual) &&
    expected.sourceCommit === actual.sourceCommit &&
    expected.sourceTreeSha256 === actual.sourceTreeSha256 &&
    expected.signed === actual.signed
  );
}
