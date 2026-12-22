import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { requireCreatedChild } from "./nativeChildCreation.js";
import { secureWorkspaceReadArtifactByteCap } from "./secureWorkspaceTextReadArtifact.js";
import type { SecureWorkspaceTextReadArtifact } from "./secureWorkspaceTextReadArtifact.js";
import {
  createSecureWorkspaceReadProcessPort,
  type SecureWorkspaceReadChild,
  type SecureWorkspaceReadProcessSpawn,
  type SecureWorkspaceTextReadProcessFactory,
} from "./secureWorkspaceTextReadProcess.js";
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
}

export function createNodeSecureWorkspaceReadProcessFactory(
  options: NodeSecureWorkspaceReadProcessFactoryOptions,
): SecureWorkspaceTextReadProcessFactory {
  const spawn = nodeProcessSpawn(options.spawn ?? spawnNodeChild);
  return Object.freeze({
    create: (artifact: SecureWorkspaceTextReadArtifact) => {
      if (!sameArtifact(options.binding.artifact, artifact))
        throw new Error("secure-workspace-read-artifact-mismatch");
      return createSecureWorkspaceReadProcessPort({
        executable: options.binding.executable,
        cwd: options.safeCwd,
        spawn,
        ...(artifact.nativeProtocol === undefined
          ? {}
          : { nativeProtocol: artifact.nativeProtocol }),
        ...(artifact.snapshotProtocol === undefined
          ? {}
          : { snapshotProtocol: artifact.snapshotProtocol }),
      });
    },
  });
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
  // close path already settles the one-shot run as a process failure, so the write error itself
  // carries no additional signal.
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
