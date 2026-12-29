import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import { isMcpLocalAbsolutePath } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { ManagedMcpError } from "./definitions.js";

export const MCP_STDIO_ENV_PREFIX = "KEIKO_MCP_STDIO_ENV_";
export const MCP_NATIVE_STDIO_OWNER_MAX_BYTES = 4 * 1024 * 1024;

interface WindowsWorkerTree {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  onTreeExit(listener: (code: number | null) => void): void;
  reconcile(): Promise<boolean>;
  terminate(signal: "graceful" | "force"): void;
}

type StartTree = (launch: {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}) => WindowsWorkerTree;

export interface McpNativeStdioOwner {
  acquire(
    correlationId: string,
    signal: AbortSignal,
  ): Promise<{
    readonly path?: string;
    readonly startTree?: StartTree | undefined;
    /** A fresh private copy can be refused even after a successful probe. */
    readonly refused?: ((error: unknown) => boolean) | undefined;
    /** Removes the verified copy; reports any persistent cleanup failure through safe diagnostics. */
    release(): Promise<void>;
  }>;
}

interface McpNativeStdioArtifact {
  readonly executable: string;
  readonly sha256: string;
}

interface OwnedStdioLaunchOptions {
  readonly nativeOwner?: McpNativeStdioOwner | undefined;
  readonly correlationId?: string;
  readonly platform?: NodeJS.Platform;
  readonly systemRoot?: string;
  readonly signal?: AbortSignal;
}

export interface OwnedStdioLaunch {
  readonly command: string;
  readonly workerArgs?: readonly string[];
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly startTree?: StartTree | undefined;
  readonly refused?: ((error: unknown) => boolean) | undefined;
  readonly releaseOwner?: () => Promise<void>;
}

export function isNativeMcpLocalAbsolutePath(
  value: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    isMcpLocalAbsolutePath(value) &&
    (platform === "win32" ? /^[A-Za-z]:[\\/]/u.test(value) : posix.isAbsolute(value))
  );
}

export function supportsOwnedMcpStdio(
  platform: NodeJS.Platform = process.platform,
  nativeOwner?: McpNativeStdioOwner,
): boolean {
  return (
    platform === "darwin" ||
    platform === "linux" ||
    (platform === "win32" && typeof nativeOwner?.acquire === "function")
  );
}

export function assertMcpNativeStdioOwner(owner: McpNativeStdioArtifact): void {
  if (!isNativeMcpLocalAbsolutePath(owner.executable) || !/^[a-f0-9]{64}$/u.test(owner.sha256))
    throw new ManagedMcpError("not-admitted");
  const metadata = lstatSync(owner.executable);
  if (
    !metadata.isFile() ||
    metadata.size > MCP_NATIVE_STDIO_OWNER_MAX_BYTES ||
    createHash("sha256").update(readFileSync(owner.executable)).digest("hex") !== owner.sha256
  )
    throw new ManagedMcpError("not-admitted");
}

export function guardianEnvironment(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  root: string | undefined = process.env.SYSTEMROOT ?? process.env.SystemRoot,
): Record<string, string> {
  const safe = { HOME: cwd, TMPDIR: cwd };
  if (platform !== "win32") return safe;
  if (root === undefined || !win32.isAbsolute(root) || !isMcpLocalAbsolutePath(root))
    throw new ManagedMcpError("not-admitted");
  return {
    ...safe,
    SYSTEMROOT: root,
    WINDIR: root,
    COMSPEC: win32.join(root, "System32", "cmd.exe"),
    PATH: win32.join(root, "System32"),
    USERPROFILE: cwd,
    TEMP: cwd,
    TMP: cwd,
  };
}

/** Keep interpreter and loader variables away from the lifetime owner itself. */
export async function ownedStdioLaunch(
  command: readonly [string, ...string[]],
  environment: Readonly<Record<string, string>>,
  cwd: string,
  options: OwnedStdioLaunchOptions = {},
): Promise<OwnedStdioLaunch> {
  const { platform = process.platform, nativeOwner } = options;
  if (!supportsOwnedMcpStdio(platform, nativeOwner)) throw new ManagedMcpError("not-admitted");
  options.signal?.throwIfAborted();
  const worker = fileURLToPath(
    new URL(
      import.meta.url.endsWith(".ts") ? "../dist/owned-stdio-worker.js" : "./owned-stdio-worker.js",
      import.meta.url,
    ),
  );
  const cleared = Object.fromEntries(
    Object.keys(environment)
      .filter((key) => !key.startsWith(MCP_STDIO_ENV_PREFIX))
      .map((key) => [key, ""]),
  );
  const encoded = Object.fromEntries(
    Object.entries(environment).map((entry, index) => [
      `${MCP_STDIO_ENV_PREFIX}${String(index)}`,
      JSON.stringify(entry),
    ]),
  );
  const env = {
    ...cleared,
    ...guardianEnvironment(cwd, platform, options.systemRoot),
    ...encoded,
  };
  if (platform === "win32" && nativeOwner !== undefined) {
    const args = [worker, "--tracked-tree", ...command] as const;
    const signal = options.signal ?? new AbortController().signal;
    return await acquireWindowsStdioLaunch(
      nativeOwner,
      args,
      env,
      options.correlationId ?? "unknown",
      signal,
    );
  }
  return { command: process.execPath, args: [worker, ...command], env };
}

async function acquireWindowsStdioLaunch(
  owner: McpNativeStdioOwner,
  args: readonly [string, string, ...string[]],
  env: Record<string, string>,
  correlationId: string,
  signal: AbortSignal,
): Promise<OwnedStdioLaunch> {
  const copy = await owner.acquire(correlationId, signal);
  const valid =
    copy.path === undefined
      ? copy.startTree !== undefined
      : isNativeMcpLocalAbsolutePath(copy.path, "win32");
  if (signal.aborted || !valid) {
    await copy.release();
    signal.throwIfAborted();
    throw new ManagedMcpError("not-admitted");
  }
  const releaseOwner = (): Promise<void> => copy.release();
  if (copy.path === undefined) {
    return {
      command: process.execPath,
      args: [...args],
      env,
      releaseOwner,
      startTree: copy.startTree,
    };
  }
  return {
    command: copy.path,
    args: ["--stdio-owner", process.execPath, args[0], "--native-job", ...args.slice(2)],
    workerArgs: args,
    env,
    releaseOwner,
    startTree: copy.startTree,
    refused: copy.refused,
  };
}
