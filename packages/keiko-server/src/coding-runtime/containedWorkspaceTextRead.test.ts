import { WINDOWS_PROGRAM_VERDICT_MS } from "./windowsProgramProbe.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKSPACE_MEMBERSHIP_READ_ATTEMPTS } from "@oscharko-dev/keiko-workspace/internal/fs";

import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { deferred } from "../_support.js";
import * as diagnostics from "../diagnostics-log.js";
import type { DevLaneSecureReadBinding } from "./devLanePortableCodingRuntime.js";
import { createDevLaneSecureWorkspaceTextReadPort } from "./devLaneSecureWorkspaceTextRead.js";
import { HelperNotCreated } from "./nativeChildCreation.js";
import { discoverInstructionSources } from "./codingRuntimeInstructionSources.js";
import { createCodingRuntimeProjectItemNamesPort } from "./codingRuntimeProjectItemNames.js";
import { createCodingRuntimeRepositoryItemsPort } from "./codingRuntimeRepositoryItems.js";
import {
  createContainedWorkspaceTextReadPort,
  createSecureWorkspaceTextReadPort,
  exactWorkspaceRead,
  workspaceReadForRun,
  type SecureWorkspaceTextReadPort,
} from "./secureWorkspaceTextRead.js";
import {
  createNodeSecureWorkspaceReadProcessFactory,
  type NodeSecureWorkspaceReadProcessFactoryOptions,
  type SecureWorkspaceReadNodeChild,
  type SecureWorkspaceReadNodeSpawn,
} from "./secureWorkspaceTextReadNodeProcess.js";
import {
  decodeSecureWorkspaceReadRequest,
  encodeSecureWorkspaceReadResponse,
  SECURE_WORKSPACE_TEXT_READ_MAX_BYTES,
  SECURE_WORKSPACE_TEXT_READ_LEGACY_MAX_BYTES,
  SECURE_WORKSPACE_NATIVE_MAX_DIRECTORY_ENTRIES,
  SECURE_WORKSPACE_NATIVE_MAX_PATH_COMPONENTS,
} from "./secureWorkspaceTextReadProtocol.js";

const platform = { os: "darwin", arch: "arm64" };
const request = { relativePath: "example.txt" };
let root: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-contained-read-")));
  writeFileSync(join(root, request.relativePath), "sample content");
  vi.spyOn(diagnostics, "emitServerDiagnostic").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { force: true, recursive: true });
});

function contained(
  resolveWorkspaceRoot: (id: string | undefined) => string | undefined = () => root,
): SecureWorkspaceTextReadPort {
  return createContainedWorkspaceTextReadPort({
    platform,
    resolveWorkspaceRoot,
    unavailable: "missing",
  });
}

describe("Workbench text when the optional reader is absent", () => {
  it.each(["missing", "policy-refused"] as const)(
    "reads a complete text and snapshot under a live run (%s)",
    async (unavailable) => {
      const resolveWorkspaceRoot = vi.fn(() => root);
      const source = createContainedWorkspaceTextReadPort({
        platform,
        resolveWorkspaceRoot,
        unavailable,
      });
      const port = workspaceReadForRun(source, "run-4944-a2");
      expect(port.nativeFileIO).toBeUndefined();
      const file = join(root, request.relativePath);
      const text = "\ufeffRésumé\r\n";
      writeFileSync(file, text);
      await expect(port.readText({ ...request, runId: "ignored" })).resolves.toEqual({
        ok: true,
        text: "Résumé\r\n",
      });
      await expect(port.readTextSnapshot?.(request)).resolves.toEqual({
        ok: true,
        text,
        info: {
          type: "file",
          size: Buffer.byteLength(text),
          mtimeMs: Number(statSync(file, { bigint: true }).mtimeNs) / 1_000_000,
        },
      });
      expect(resolveWorkspaceRoot.mock.calls).toEqual(
        Array.from({ length: 4 }, () => ["run-4944-a2"]),
      );
      expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          operation: "coding-runtime.workspace-read",
          correlationId: "run-4944-a2",
          source: "secure-workspace-text-read.contained",
          message: "secure-read-contained",
          diagnosticOutcome: "routine",
          errorClass: unavailable === "missing" ? "ReaderMissing" : "ReaderPolicyRefused",
        }),
      );
      const events = JSON.stringify(vi.mocked(diagnostics.emitServerDiagnostic).mock.calls);
      expect(events).not.toContain(request.relativePath);
      expect(events).not.toContain("Résumé");
      expect(events).not.toContain(root);
    },
  );

  it("uses the established byte ceiling, complete UTF-8 and unchanged line endings", async () => {
    const path = join(root, request.relativePath);
    const port = contained();
    writeFileSync(path, Buffer.alloc(SECURE_WORKSPACE_TEXT_READ_MAX_BYTES, 65));
    const full = await port.readText(request);
    expect(full.ok && full.text.length).toBe(SECURE_WORKSPACE_TEXT_READ_MAX_BYTES);
    writeFileSync(path, Buffer.alloc(SECURE_WORKSPACE_TEXT_READ_MAX_BYTES + 1, 65));
    await expect(port.readTextSnapshot?.(request)).resolves.toEqual({
      ok: false,
      reason: "too-large",
    });
    writeFileSync(path, Buffer.from([0xc3]));
    await expect(port.readText(request)).resolves.toEqual({ ok: false, reason: "not-text" });
    writeFileSync(path, Buffer.from([65, 0, 66]));
    await expect(port.readTextSnapshot?.(request)).resolves.toEqual({
      ok: false,
      reason: "not-text",
    });
  });

  it("names the system error of a read that stays closed, never the file", async () => {
    const path = join(root, request.relativePath);
    const originalOpen = fs.openSync;
    const open = vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
      if (target === path) throw Object.assign(new Error(`EBUSY: ${path}`), { code: "EBUSY" });
      return originalOpen(target, flags, mode);
    });
    syncBuiltinESMExports();
    try {
      await expect(contained().readText(request)).resolves.toEqual({ ok: false, reason: "denied" });
    } finally {
      open.mockRestore();
      syncBuiltinESMExports();
    }
    expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledExactlyOnceWith(
      undefined,
      expect.objectContaining({ code: "TEXT_REFUSED_EBUSY", message: "secure-read-contained" }),
    );
    expect(JSON.stringify(vi.mocked(diagnostics.emitServerDiagnostic).mock.calls)).not.toContain(
      request.relativePath,
    );
  });

  it("names a project that keeps changing during the read, and returns nothing", async () => {
    const originalOpen = fs.openSync;
    let neighbours = 0;
    const open = vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
      if (target === join(root, request.relativePath)) {
        neighbours += 1;
        mkdirSync(join(root, `built-${String(neighbours)}`));
      }
      return originalOpen(target, flags, mode);
    });
    syncBuiltinESMExports();
    try {
      await expect(contained().readText(request)).resolves.toEqual({
        ok: false,
        reason: "unstable",
      });
    } finally {
      open.mockRestore();
      syncBuiltinESMExports();
    }
    expect(neighbours).toBe(WORKSPACE_MEMBERSHIP_READ_ATTEMPTS);
    expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledExactlyOnceWith(
      undefined,
      expect.objectContaining({ code: "TEXT_REFUSED_DIRECTORY_MEMBERSHIP_CHANGED" }),
    );
  });

  it("retains the existing path decisions and absence proof before edit materialization", async () => {
    const resolveWorkspaceRoot = vi.fn(() => root);
    const port = contained(resolveWorkspaceRoot);
    for (const relativePath of [".env", "../example.txt", "/example.txt", ".keiko/state"]) {
      await expect(port.readText({ relativePath })).resolves.toEqual({
        ok: false,
        reason: "denied",
      });
    }
    expect(resolveWorkspaceRoot).not.toHaveBeenCalled();
    mkdirSync(join(root, "src"));
    await expect(port.readText({ relativePath: "src/new.ts" })).resolves.toEqual({
      ok: false,
      reason: "not-found",
      absence: "absent",
    });
    await expect(port.readText({ ...request, signal: AbortSignal.abort() })).resolves.toEqual({
      ok: false,
      reason: "cancelled",
    });
  });

  it("drops the result if the live root or run binding changes", async () => {
    const resolveWorkspaceRoot = vi
      .fn(() => root)
      .mockReturnValueOnce(root)
      .mockReturnValueOnce(join(root, "next"));
    await expect(contained(resolveWorkspaceRoot).readTextSnapshot?.(request)).resolves.toEqual({
      ok: false,
      reason: "workspace-unavailable",
    });
    const active = vi.fn(() => false).mockReturnValueOnce(true);
    await expect(
      exactWorkspaceRead(contained(), active, "denied").readText(request),
    ).resolves.toEqual({ ok: false, reason: "denied" });
  });

  it("does not extend the exception to the community target", async () => {
    const port = createContainedWorkspaceTextReadPort({
      unavailable: "missing",
      platform: { os: "linux", arch: "x64" },
      resolveWorkspaceRoot: () => root,
    });
    await expect(port.readText(request)).resolves.toEqual({
      ok: false,
      reason: "unsupported-platform",
    });
  });
});

interface HelperOptions {
  readonly code: string;
  readonly delayed?: boolean;
  readonly enabled?: boolean;
  readonly verify?: () => boolean;
}

function verifiedHelper(options: HelperOptions): SecureWorkspaceTextReadPort {
  const artifact = {
    target: "darwin-arm64",
    installRelativePath: "runtime/native/keiko-secure-workspace-read",
    sha256: "a".repeat(64),
    protocol: "KSR1/KSS1",
    sourceCommit: "b".repeat(40),
    sourceTreeSha256: "c".repeat(64),
    signed: true,
    byteCap: SECURE_WORKSPACE_TEXT_READ_LEGACY_MAX_BYTES,
  };
  return createSecureWorkspaceTextReadPort({
    platform,
    artifact,
    resolveWorkspaceRoot: () => root,
    allowContainedReadOnLaunchRefusal: options.enabled ?? true,
    artifactVerifier: { verify: options.verify ?? ((): boolean => true) },
    processFactory: createNodeSecureWorkspaceReadProcessFactory({
      safeCwd: root,
      binding: {
        artifact,
        executable: join(root, "reader"),
        resourceRoot: root,
        helperSizeBytes: 256,
      },
      spawn: () => {
        const reason = Object.assign(new Error("reader creation failed"), { code: options.code });
        if (options.delayed === true) throw new HelperNotCreated(Promise.resolve(reason));
        throw reason;
      },
    }),
  });
}

describe("verified Workbench reader creation refused by the OS", () => {
  it.each([true, false])(
    "retains the verified cap and records a creation refusal (deferred=%s)",
    async (delayed) => {
      const port = verifiedHelper({ code: "EACCES", delayed });
      await expect(port.readText(request)).resolves.toEqual({ ok: true, text: "sample content" });
      expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ errorClass: "ReaderLaunchRefused" }),
      );
      writeFileSync(
        join(root, request.relativePath),
        Buffer.alloc(SECURE_WORKSPACE_TEXT_READ_LEGACY_MAX_BYTES + 1, 65),
      );
      await expect(port.readText(request)).resolves.toEqual({ ok: false, reason: "too-large" });
      await expect(port.readTextSnapshot?.(request)).resolves.toEqual({
        ok: false,
        reason: "snapshot-unavailable",
      });
    },
  );

  it.each([false, true])(
    "refuses an unverified artifact before or after a launch refusal (initially verified=%s)",
    async (initial) => {
      const verify = vi.fn(() => false).mockReturnValueOnce(initial);
      const port = verifiedHelper({ code: "EPERM", verify });
      await expect(port.readText(request)).resolves.toEqual({
        ok: false,
        reason: "artifact-unverified",
      });
      expect(diagnostics.emitServerDiagnostic).not.toHaveBeenCalled();
    },
  );

  it.each([
    { code: "EACCES", enabled: false },
    { code: "ENOENT", enabled: true },
    { code: "EIO", enabled: true },
  ])(
    "keeps ordinary reads and unrelated spawn failures closed ($code, enabled=$enabled)",
    async (options) => {
      await expect(verifiedHelper(options).readText(request)).resolves.toEqual({
        ok: false,
        reason: "process-failed",
      });
      expect(diagnostics.emitServerDiagnostic).not.toHaveBeenCalled();
    },
  );
});

const windows = { os: "win32", arch: "x64" };

function windowsBinding(): DevLaneSecureReadBinding {
  const artifact = {
    target: "win32-x64",
    installRelativePath: "runtime/native/keiko-secure-workspace-read.exe",
    sha256: createHash("sha256").update("reader").digest("hex"),
    protocol: "KSR1/KSS1",
    sourceCommit: "b".repeat(40),
    sourceTreeSha256: "c".repeat(64),
    signed: true,
  };
  const helperPath = join(root, artifact.installRelativePath);
  mkdirSync(dirname(helperPath), { recursive: true });
  writeFileSync(helperPath, "reader");
  return { artifact, helperPath, helperSizeBytes: 6 };
}

function windowsPort(
  spawn: SecureWorkspaceReadNodeSpawn,
  verify = (): boolean => true,
  enabled = true,
  probeSpawn?: NodeSecureWorkspaceReadProcessFactoryOptions["probeSpawn"],
): SecureWorkspaceTextReadPort {
  const { artifact: original, helperPath, helperSizeBytes } = windowsBinding();
  const artifact = { ...original, snapshotProtocol: "KSR2/KSS2" as const };
  return createSecureWorkspaceTextReadPort({
    platform: windows,
    resolveWorkspaceRoot: () => root,
    allowContainedReadOnLaunchRefusal: enabled,
    artifact,
    artifactVerifier: { verify },
    processFactory: createNodeSecureWorkspaceReadProcessFactory({
      safeCwd: root,
      binding: { artifact, executable: helperPath, resourceRoot: root, helperSizeBytes },
      spawn,
      ...(probeSpawn === undefined ? {} : { probeSpawn }),
    }),
  });
}

function readerClose(
  output?: "partial" | "stderr" | "empty-success" | "error" | "early-input-close",
  cancel?: AbortController,
): SecureWorkspaceReadNodeChild {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    kill: (): boolean => child.emit("close", 1),
  });
  queueMicrotask(() => {
    cancel?.abort();
    if (output === "early-input-close")
      child.stdin.emit("error", Object.assign(new Error("reader exited"), { code: "EPIPE" }));
    if (output === "partial") child.stdout.write("KSS");
    if (output === "stderr") child.stderr.write("private detail");
    if (output === "error") child.emit("error", new Error("private detail"));
    child.emit("close", output === "empty-success" ? 0 : 1);
  });
  return child;
}

async function expectWindowsText(
  port: SecureWorkspaceTextReadPort,
  errorClass: string,
): Promise<void> {
  const live = { ...request, runId: "reader-run-4944" };
  await expect(port.readText(live)).resolves.toEqual({ ok: true, text: "sample content" });
  await expect(port.readTextSnapshot?.(live)).resolves.toMatchObject({
    ok: true,
    text: "sample content",
    info: { type: "file", size: 14 },
  });
  expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledWith(
    undefined,
    expect.objectContaining({
      operation: "coding-runtime.workspace-read",
      errorClass,
      code: "TEXT_READ",
      correlationId: live.runId,
    }),
  );
  const records = JSON.stringify(vi.mocked(diagnostics.emitServerDiagnostic).mock.calls);
  for (const detail of [root, live.relativePath, "sample content", "private detail"])
    expect(records).not.toContain(detail);
}

describe("loss of a Windows Workbench reader after activation", () => {
  it("serves text and snapshots only for an absent reader under intact directories", async () => {
    const binding = windowsBinding();
    const port = createDevLaneSecureWorkspaceTextReadPort({
      binding,
      safeCwd: root,
      resolveWorkspaceRoot: () => root,
      platform: windows,
      allowContainedReadOnLaunchRefusal: true,
    });
    const refused = { ok: false, reason: "artifact-unverified" };
    rmSync(binding.helperPath);
    await expectWindowsText(port, "ReaderMissing");
    writeFileSync(binding.helperPath, "wrong!");
    await expect(port.readTextSnapshot?.(request)).resolves.toEqual(refused);
    rmSync(dirname(binding.helperPath), { recursive: true });
    await expect(port.readText(request)).resolves.toEqual(refused);
    expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledTimes(2);
  });

  it("proves removal between verification and spawn and rejects an unrelated ENOENT", async () => {
    const enoent = Object.assign(new Error("private detail"), { code: "ENOENT" });
    const launch = vi.fn((path: string): never => {
      rmSync(path);
      throw new HelperNotCreated(Promise.resolve(enoent));
    });
    await expectWindowsText(windowsPort(launch), "ReaderMissing");
    expect(launch).toHaveBeenCalledOnce();
    const port = windowsPort(() => {
      throw enoent;
    });
    await expect(port.readText(request)).resolves.toEqual({ ok: false, reason: "process-failed" });
  });

  it.each([undefined, "early-input-close"] as const)(
    "never changes the read path after an interrupted request (%s)",
    async (output) => {
      const verify = vi.fn(() => true);
      const port = windowsPort(() => readerClose(output), verify);
      await expect(port.readText(request)).resolves.toEqual({
        ok: false,
        reason: "process-failed",
      });
      expect(verify).toHaveBeenCalledOnce();
      expect(diagnostics.emitServerDiagnostic).not.toHaveBeenCalled();
    },
  );

  it("keeps a failed integrity check, cancellation and non-Workbench policy closed", async () => {
    const launch = vi.fn(() => readerClose());
    const changed = windowsPort(launch, () => false);
    await expect(changed.readText(request)).resolves.toEqual({
      ok: false,
      reason: "artifact-unverified",
    });
    expect(launch).not.toHaveBeenCalled();
    const cancel = new AbortController();
    const cancelled = windowsPort(() => readerClose(undefined, cancel));
    await expect(cancelled.readText({ ...request, signal: cancel.signal })).resolves.toEqual({
      ok: false,
      reason: "cancelled",
    });
    const strict = windowsPort(() => readerClose(), undefined, false);
    await expect(strict.readText(request)).resolves.toEqual({
      ok: false,
      reason: "process-failed",
    });
    expect(diagnostics.emitServerDiagnostic).not.toHaveBeenCalled();
  });

  it.each([
    ["partial", "process-failed"],
    ["stderr", "protocol-invalid"],
    ["error", "process-failed"],
    ["empty-success", "protocol-invalid"],
  ] as const)("keeps %s authoritative", async (output, reason) => {
    const port = windowsPort(() => readerClose(output));
    await expect(port.readText(request)).resolves.toEqual({ ok: false, reason });
    expect(diagnostics.emitServerDiagnostic).not.toHaveBeenCalled();
  });
});

function readerProbeChild(
  reply?: Uint8Array,
  exitCode = 0,
  noise?: string,
): {
  child: ChildProcessWithoutNullStreams;
  stdout: PassThrough;
  input: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const input = vi.fn();
  const kill = vi.fn();
  stdin.on("data", input);

  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr],
    kill,
    unref: vi.fn(),
  }) as unknown as ChildProcessWithoutNullStreams;
  if (reply !== undefined) {
    stdin.on("end", () => {
      if (noise !== undefined) stderr.end(noise);
      stdout.end(reply);
      child.emit("exit", exitCode);
    });
  }
  return { child, stdout, input, kill };
}

describe("Windows Workbench reader identification before the request", () => {
  it.each([
    [Buffer.alloc(0), "ReaderProbeNoReply"],
    [Buffer.from("foreign output"), "ReaderProbeWrongReply"],
  ] as const)("remembers refusal and sends no file request (%s)", async (reply, errorClass) => {
    const probe = readerProbeChild(reply);
    const start = vi.fn(() => probe.child);
    const launchRead = vi.fn(() => readerClose());
    await expectWindowsText(windowsPort(launchRead, undefined, true, start), errorClass);
    expect(start).toHaveBeenCalledOnce();
    expect(launchRead).not.toHaveBeenCalled();
    expect(probe.input).not.toHaveBeenCalled();
    expect(probe.kill).not.toHaveBeenCalled();
  });

  it.each([0, 1])(
    "remembers a reader probe that writes to stderr and exits %s without identifying itself",
    async (code) => {
      const probe = readerProbeChild(Buffer.alloc(0), code, "private detail");
      const spawn = vi.fn(() => probe.child);
      const launchRead = vi.fn(() => readerClose());
      await expectWindowsText(
        windowsPort(launchRead, undefined, true, spawn),
        "ReaderProbeNoReply",
      );
      expect(spawn).toHaveBeenCalledOnce();
      expect(launchRead).not.toHaveBeenCalled();
      expect(probe.input).not.toHaveBeenCalled();
    },
  );

  it("reads exact binary bytes and file information after a confirmed refusal", async () => {
    const probe = readerProbeChild(Buffer.alloc(0));
    const launchRead = vi.fn(() => readerClose());
    const port = windowsPort(launchRead, undefined, true, () => probe.child);
    const io = port.nativeFileIO;
    if (!io) throw new Error("Missing file primitives");
    writeFileSync(join(root, "image.bin"), Buffer.from([255, 0, 170]));
    const req = { relativePath: "image.bin" };
    await expect(io.readBytes(req)).resolves.toMatchObject({
      ok: true,
      bytes: Buffer.from([255, 0, 170]),
      info: { type: "file", size: 3 },
    });
    await expect(io.readBytes({ ...req, range: { offset: 1, length: 1 } })).resolves.toMatchObject({
      ok: true,
      bytes: Buffer.from([0]),
    });
    await expect(io.stat(req)).resolves.toMatchObject({
      ok: true,
      info: { type: "file", size: 3 },
    });
    expect(launchRead).not.toHaveBeenCalled();
    expect(probe.input).not.toHaveBeenCalled();
  });

  it("applies the same deny list, regular-file and size checks to the binary fallback", async () => {
    const probe = readerProbeChild(Buffer.alloc(0));
    const port = windowsPort(
      () => readerClose(),
      undefined,
      true,
      () => probe.child,
    );
    const io = port.nativeFileIO;
    if (!io) throw new Error("Missing file primitives");
    writeFileSync(join(root, ".env"), "PRIVATE_BYTES");
    mkdirSync(join(root, "other"));
    writeFileSync(join(root, "other", "private.bin"), "PRIVATE_BYTES");
    symlinkSync(join(root, "other"), join(root, "junction"), "junction");
    for (const relativePath of [".env", "junction/private.bin", "a.txt:stream"]) {
      await expect(io.readBytes({ relativePath })).resolves.toMatchObject({
        ok: false,
        reason: "denied",
      });
      await expect(io.stat({ relativePath })).resolves.toMatchObject({
        ok: false,
        reason: "denied",
      });
    }
    writeFileSync(join(root, "large.bin"), Buffer.alloc(SECURE_WORKSPACE_TEXT_READ_MAX_BYTES + 1));
    await expect(
      io.readBytes({
        relativePath: "large.bin",
        range: { offset: 0, length: 1 },
      }),
    ).resolves.toMatchObject({ ok: false, reason: "too-large" });
    await expect(io.list({ relativePath: "other" })).resolves.toMatchObject({
      ok: true,
      entries: [{ name: "private.bin", type: "file" }],
    });
  });

  it.each(["directory", "parent"] as const)(
    "discards the listing after its %s is exchanged",
    async (exchange) => {
      const probe = readerProbeChild(Buffer.alloc(0));
      const port = windowsPort(
        () => readerClose(),
        undefined,
        true,
        () => probe.child,
      );
      const parent = join(root, "parent");
      const directory = join(parent, "listing");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "original.txt"), "");
      const selected = exchange === "directory" ? directory : parent;
      const originalOpen = fs.opendirSync;
      const open = vi.spyOn(fs, "opendirSync").mockImplementation((path, options) => {
        if (path === directory) {
          renameSync(selected, selected + "-old");
          mkdirSync(directory, { recursive: true });
          writeFileSync(join(directory, "foreign-name.txt"), "");
        }
        return originalOpen(path, options);
      });
      syncBuiltinESMExports();
      try {
        await expect(port.nativeFileIO?.list({ relativePath: "parent/listing" })).resolves.toEqual({
          ok: false,
          reason: "unstable",
        });
        expect(open.mock.calls.some(([path]) => path === directory)).toBe(true);
      } finally {
        open.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it.each([
    { neighbour: "in the folder", changes: 1, expected: { ok: true } },
    { neighbour: "beside its parent", changes: 1, expected: { ok: true } },
    { neighbour: "in the folder", changes: 99, expected: { ok: false, reason: "unstable" } },
  ])(
    "lists a folder while $changes files appear $neighbour",
    async ({ neighbour, changes, expected }) => {
      const probe = readerProbeChild(Buffer.alloc(0));
      const port = windowsPort(
        () => readerClose(),
        undefined,
        true,
        () => probe.child,
      );
      const directory = join(root, "parent", "listing");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "original.txt"), "");
      const beside = neighbour === "in the folder" ? directory : root;
      const originalOpen = fs.opendirSync;
      let created = 0;
      const open = vi.spyOn(fs, "opendirSync").mockImplementation((path, options) => {
        if (path === directory && created < changes) {
          created += 1;
          mkdirSync(join(beside, `built-${String(created)}`));
        }
        return originalOpen(path, options);
      });
      syncBuiltinESMExports();
      try {
        const listed = await port.nativeFileIO?.list({ relativePath: "parent/listing" });
        expect(listed).toMatchObject(expected);
        if (listed?.ok === true)
          expect(listed.entries.map(({ name }) => name)).toContain("original.txt");
      } finally {
        open.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it("refuses a junction, a listing over the entry limit and a path over the depth limit", async () => {
    const probe = readerProbeChild(Buffer.alloc(0));
    const port = windowsPort(
      () => readerClose(),
      undefined,
      true,
      () => probe.child,
    );
    const directory = join(root, "bounded");
    mkdirSync(directory);
    symlinkSync(directory, join(root, "alias"), "junction");
    for (let index = 0; index < SECURE_WORKSPACE_NATIVE_MAX_DIRECTORY_ENTRIES; index++)
      writeFileSync(join(directory, `entry-${String(index)}.txt`), "");
    const bounded = await port.nativeFileIO?.list({ relativePath: "bounded" });
    expect(bounded?.ok && bounded.entries.length).toBe(
      SECURE_WORKSPACE_NATIVE_MAX_DIRECTORY_ENTRIES,
    );
    writeFileSync(join(directory, "overflow.txt"), "");
    for (const [relativePath, reason] of [
      ["alias", "denied"],
      ["bounded", "too-large"],
      ["deep/".repeat(SECURE_WORKSPACE_NATIVE_MAX_PATH_COMPONENTS) + "tail", "denied"],
    ] as const)
      await expect(port.nativeFileIO?.list({ relativePath })).resolves.toEqual({
        ok: false,
        reason,
      });
  });

  it("finds nested project instructions and admits the skill when the reader is refused", async () => {
    const probe = readerProbeChild(Buffer.alloc(0));
    const launchRead = vi.fn(() => readerClose());
    const port = windowsPort(launchRead, undefined, true, () => probe.child);
    mkdirSync(join(root, "docs", "deep"), { recursive: true });
    writeFileSync(join(root, "docs", "deep", "nested.md"), "Use nested project rules.\n");
    writeFileSync(
      join(root, "opencode.json"),
      JSON.stringify({ instructions: ["docs/**/nested.md"] }),
    );
    const skill = join(root, ".opencode", "skills", "demo");
    mkdirSync(skill, { recursive: true });
    writeFileSync(
      join(skill, "SKILL.md"),
      "---\nname: demo\ndescription: Demo skill\n---\nUse the skill.\n",
    );
    const { sources } = await discoverInstructionSources({
      workspaceRoot: root,
      home: root,
      globalConfigDirectory: join(root, "unconfigured"),
      workspace: port,
    });
    expect(sources).toContainEqual(
      expect.objectContaining({
        label: "docs/deep/nested.md",
        text: "Use nested project rules.\n",
      }),
    );
    const discoveryRoot = mkdtempSync(join(tmpdir(), "keiko-contained-skills-"));
    try {
      await createCodingRuntimeRepositoryItemsPort({
        enabled: true,
        source: port,
        isRunWorkspace: () => true,
        activityLog: undefined,
      }).admitForRun({ runId: "reader-refused-skill", discoveryRoot });
      expect(readFileSync(join(discoveryRoot, "skills", "demo", "SKILL.md"), "utf8")).toContain(
        "Use the skill.",
      );
      expect(launchRead).not.toHaveBeenCalled();
    } finally {
      rmSync(discoveryRoot, { recursive: true, force: true });
    }
  });

  it("keeps native operations unavailable after a valid probe and a broken reader", async () => {
    const probe = readerProbeChild(
      encodeSecureWorkspaceReadResponse({ status: "malformed-request" }),
    );
    const port = windowsPort(
      () => readerClose("partial"),
      undefined,
      true,
      () => probe.child,
    );
    await expect(port.readText(request)).resolves.toEqual({ ok: false, reason: "process-failed" });
    await expect(port.nativeFileIO?.readBytes(request)).resolves.toEqual({
      ok: false,
      reason: "native-io-unavailable",
    });
    await expect(port.nativeFileIO?.list({ relativePath: "" })).resolves.toEqual({
      ok: false,
      reason: "native-io-unavailable",
    });
    await expect(port.nativeFileIO?.stat(request)).resolves.toEqual({
      ok: false,
      reason: "native-io-unavailable",
    });
  });

  const repositoryDefinitions = [
    {
      kind: "agent",
      path: ".opencode/agents/reviewer.md",
      copy: "agents/reviewer.md",
      text: "---\ndescription: Check changes\nmode: subagent\n---\nReview the sample.",
    },
    {
      kind: "command",
      path: ".opencode/commands/document.md",
      copy: "commands/document.md",
      text: "Document the sample.",
    },
    {
      kind: "skill",
      path: ".claude/skills/demo/SKILL.md",
      copy: "skills/demo/SKILL.md",
      text: "---\nname: demo\ndescription: Demo skill\n---\nUse the sample.",
    },
  ] as const;

  function workingTextReader(
    replies: ReadonlyMap<string, string>,
    beforeRead?: (path: string) => void,
  ): { readonly port: SecureWorkspaceTextReadPort; readonly asked: readonly string[] } {
    const asked: string[] = [];
    const start = (): ChildProcessWithoutNullStreams => {
      const { child, stdout } = readerProbeChild();
      const requestBytes: Buffer[] = [];
      child.stdin.on("data", (chunk: Buffer) => requestBytes.push(chunk));
      child.stdin.on("end", () => {
        const { relativePath } = decodeSecureWorkspaceReadRequest(Buffer.concat(requestBytes));
        asked.push(relativePath);
        beforeRead?.(relativePath);
        const text = replies.get(relativePath);
        const reply =
          text === undefined
            ? { status: "access-denied" as const }
            : { status: "ok" as const, bytes: Buffer.from(text) };
        stdout.end(encodeSecureWorkspaceReadResponse(reply));
        child.emit("close", 0);
      });
      return child;
    };
    const started = encodeSecureWorkspaceReadResponse({ status: "malformed-request" });
    return {
      port: windowsPort(start, undefined, true, () => readerProbeChild(started).child),
      asked,
    };
  }

  it.each(repositoryDefinitions)(
    "admits a Windows repository $kind through the verified text-only reader",
    async ({ path, copy, text }) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
      const { port, asked } = workingTextReader(new Map([[path, text]]));
      const discoveryRoot = mkdtempSync(join(tmpdir(), "keiko-contained-repository-items-"));
      const activityLog = createBufferedServerLogSink();
      try {
        await createCodingRuntimeRepositoryItemsPort({
          enabled: true,
          source: port,
          isRunWorkspace: () => true,
          activityLog,
        }).admitForRun({ runId: "reader-candidate-admission", discoveryRoot });

        const event = activityLog.events.find(
          ({ op }) => op === "coding-runtime.repository-items.admitted",
        );
        expect(event).toMatchObject({ extra: { state: "completed" } });
        expect(readFileSync(join(discoveryRoot, copy), "utf8")).toContain(text.split("\n").at(-1));
        expect(asked).toContain(path);
      } finally {
        rmSync(discoveryRoot, { recursive: true, force: true });
      }
    },
  );

  it("keeps project restrictions without importing JSON definitions on the Windows Markdown path", async () => {
    const { path, copy, text } = repositoryDefinitions[0];
    const activityLog = createBufferedServerLogSink();
    const files = new Map([
      [path, text],
      [".opencode/agents/inspector.md", text],
      [repositoryDefinitions[1].path, repositoryDefinitions[1].text],
      [
        "opencode.json",
        JSON.stringify({
          agents: {
            reviewer: { disable: true },
            inspector: { system: "Use the Markdown definition." },
            guarded: { permission: { edit: "deny" }, system: "Guard." },
            build: { model: "lab/small" },
            "config-agent": { description: "Sample agent", mode: "subagent", system: "Check it." },
          },
          agent: { guarded: { prompt: "Another definition." } },
          commands: {
            "config-command": { template: "Check the sample." },
            document: { template: "Use Markdown instead." },
            "bad name": { template: "Invalid." },
          },
          command: { "config-command": { template: "Another command." } },
        }),
      ],
    ]);
    for (const [file, body] of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), body);
    }
    const { port, asked } = workingTextReader(files);
    const discoveryRoot = mkdtempSync(join(tmpdir(), "keiko-markdown-repository-items-"));
    try {
      const admission = await createCodingRuntimeRepositoryItemsPort({
        enabled: true,
        source: port,
        isRunWorkspace: () => true,
        activityLog,
      }).admitForRun({ runId: "reader-markdown-only", discoveryRoot });
      expect(asked).toContain("opencode.json");
      expect(admission.agents).toEqual(new Set(["inspector"]));
      expect(admission.unsupportedCommands).toEqual(["config-command"]);
      expect(admission.withheldAgents).toEqual(new Set(["reviewer", "guarded"]));
      expect(admission.refusedAgents).toEqual([
        { name: "guarded", reason: "restriction-unrepresentable" },
        { name: "config-agent", reason: "items-unsupported" },
      ]);
      const event = activityLog.events.find(
        ({ op }) => op === "coding-runtime.repository-items.admitted",
      );
      expect(event).toMatchObject({
        extra: {
          agentAdmittedCount: 1,
          // The reserved agent's settings count as a refusal but add no notice.
          agentRefusedCount: 3,
          commandAdmittedCount: 1,
          commandRefusedCount: 2,
          refusalReasons: expect.arrayContaining(["items-unsupported"]) as unknown,
        },
      });
      expect(JSON.stringify(event)).not.toContain("config-agent");
      expect(JSON.stringify(event)).not.toContain("config-command");
      expect(JSON.stringify(event)).not.toContain("Check it.");
      expect(fs.existsSync(join(discoveryRoot, copy))).toBe(false);
      expect(fs.existsSync(join(discoveryRoot, "agents/config-agent.md"))).toBe(false);
      expect(fs.existsSync(join(discoveryRoot, "commands/config-command.md"))).toBe(false);
    } finally {
      rmSync(discoveryRoot, { recursive: true, force: true });
    }
  });

  it("refuses linked, denied, outside and unreadable Windows repository candidates", async () => {
    const denied = ".env";
    const unreadable = ".opencode/commands/unreadable.md";
    mkdirSync(dirname(join(root, unreadable)), { recursive: true });
    mkdirSync(join(root, "unrelated"));
    writeFileSync(join(root, denied), "Denied text");
    writeFileSync(join(root, unreadable), "Unreadable definition");
    symlinkSync(join(root, "unrelated"), join(root, ".opencode/agents"), "junction");
    const { port, asked } = workingTextReader(new Map());
    const run = workspaceReadForRun(port, "reader-candidate-scope");
    const source = await run.repositoryItemCandidates?.(new AbortController().signal);
    if (source === undefined) throw new Error("Missing verified candidate source");
    await expect(source.list({ relativePath: ".opencode/agents" })).resolves.toMatchObject({
      ok: false,
      reason: "denied",
    });
    await expect(source.list({ relativePath: "unrelated" })).resolves.toEqual({
      ok: false,
      reason: "denied",
    });
    await expect(source.readText({ relativePath: denied })).resolves.toEqual({
      ok: false,
      reason: "denied",
    });
    expect(asked).toEqual([]);

    const discoveryRoot = mkdtempSync(join(tmpdir(), "keiko-refused-repository-items-"));
    const activityLog = createBufferedServerLogSink();
    try {
      await createCodingRuntimeRepositoryItemsPort({
        enabled: true,
        source: port,
        isRunWorkspace: () => true,
        activityLog,
      }).admitForRun({ runId: "reader-refuses-candidate", discoveryRoot });
      expect(asked).toContain(unreadable);
      expect(fs.existsSync(join(discoveryRoot, "commands", "unreadable.md"))).toBe(false);
      const event = activityLog.events.find(
        ({ op }) => op === "coding-runtime.repository-items.admitted",
      );
      expect(event).toMatchObject({ extra: { commandAdmittedCount: 0, commandRefusedCount: 1 } });
    } finally {
      rmSync(discoveryRoot, { recursive: true, force: true });
    }
  });

  it("refuses a Windows candidate if its verified reader becomes unavailable", async () => {
    const { path, text } = repositoryDefinitions[1];
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    const started = encodeSecureWorkspaceReadResponse({ status: "malformed-request" });
    const spawn = vi.fn((): never => {
      const error = Object.assign(new Error("Fixture program refused"), { code: "EPERM" });
      throw new HelperNotCreated(Promise.resolve(error));
    });
    const port = windowsPort(spawn, undefined, true, () => readerProbeChild(started).child);
    const run = workspaceReadForRun(port, "reader-candidate-failure");
    const source = await run.repositoryItemCandidates?.(new AbortController().signal);
    if (source === undefined) throw new Error("Missing verified candidate source");
    await expect(source.list({ relativePath: ".opencode/commands" })).resolves.toEqual({
      ok: true,
      entries: [{ name: "document.md", type: "file" }],
    });
    await expect(source.readText({ relativePath: path })).resolves.toEqual({
      ok: false,
      reason: "process-failed",
    });
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("discards a verified Windows definition when its run ends during the read", async () => {
    const { path, copy, text } = repositoryDefinitions[1];
    let current = true;
    const { port, asked } = workingTextReader(new Map([[path, text]]), (relativePath) => {
      if (relativePath === path) current = false;
    });
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    const discoveryRoot = mkdtempSync(join(tmpdir(), "keiko-ended-repository-items-"));
    const activityLog = createBufferedServerLogSink();
    try {
      await createCodingRuntimeRepositoryItemsPort({
        enabled: true,
        source: port,
        isRunWorkspace: () => current,
        activityLog,
      }).admitForRun({ runId: "reader-candidate-ended", discoveryRoot });
      expect(asked).toContain(path);
      expect(fs.existsSync(join(discoveryRoot, copy))).toBe(false);
      const event = activityLog.events.find(
        ({ op }) => op === "coding-runtime.repository-items.admitted",
      );
      expect(event).toMatchObject({
        extra: { state: "unavailable", reason: "workspace-unavailable" },
      });
    } finally {
      rmSync(discoveryRoot, { recursive: true, force: true });
    }
  });

  it.each(["workspace-unavailable", "cancelled"] as const)(
    "refuses to publish a verified Windows definition after %s",
    async (reason) => {
      const { path, copy, text } = repositoryDefinitions[0];
      const definition = text.replace("mode: subagent", "mode: subagent\nmodel: lab/small");
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), definition);
      const { port } = workingTextReader(new Map([[path, definition]]));
      const controller = new AbortController();
      let current = true;
      const agentModel = vi.fn(() => {
        if (reason === "workspace-unavailable") current = false;
        else controller.abort();
        return "keiko-runtime/small";
      });
      const discoveryRoot = mkdtempSync(join(tmpdir(), "keiko-ended-repository-items-"));
      const activityLog = createBufferedServerLogSink();
      try {
        const admission = await createCodingRuntimeRepositoryItemsPort({
          enabled: true,
          source: port,
          isRunWorkspace: () => current,
          activityLog,
          agentModel,
        }).admitForRun({
          runId: "reader-candidate-publication",
          discoveryRoot,
          signal: controller.signal,
        });
        expect(agentModel).toHaveBeenCalledWith("lab/small");
        expect(admission.agents.size).toBe(0);
        expect(fs.existsSync(join(discoveryRoot, copy))).toBe(false);
        const event = activityLog.events.find(
          ({ op }) => op === "coding-runtime.repository-items.admitted",
        );
        expect(event).toMatchObject({ extra: { reason, agentAdmittedCount: 0 } });
      } finally {
        rmSync(discoveryRoot, { recursive: true, force: true });
      }
    },
  );

  // On a usual Windows computer the reader starts, but it has no folder listing (#4974).
  it("names the project's items for the notice when a started reader lists no folder", async () => {
    const probe = readerProbeChild(
      encodeSecureWorkspaceReadResponse({ status: "malformed-request" }),
    );
    const port = windowsPort(
      () => readerClose(),
      undefined,
      true,
      () => probe.child,
    );
    mkdirSync(join(root, ".opencode", "commands"), { recursive: true });
    writeFileSync(join(root, ".opencode", "commands", "ship.md"), "Ship it.\n");
    const names = createCodingRuntimeProjectItemNamesPort({
      enabled: true,
      source: port,
      isRunWorkspace: () => true,
      activityLog: undefined,
    });
    await expect(names.namesForRun({ runId: "reader-lists-nothing" })).resolves.toEqual([
      { kind: "command", name: "ship" },
    ]);
    expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        errorClass: "ReaderWithoutListing",
        code: "LIST_READ",
        correlationId: "reader-lists-nothing",
      }),
    );
    const io = port.nativeFileIO;
    const unavailable = { ok: false, reason: "native-io-unavailable" };
    await expect(io?.list({ relativePath: ".opencode/commands" })).resolves.toEqual(unavailable);
    await expect(io?.readBytes(request)).resolves.toEqual(unavailable);
    await expect(io?.stat(request)).resolves.toEqual(unavailable);
  });

  // Both ways a Windows computer has no listing reader: it starts but lists nothing, or it is absent
  // or refused from the start, as under application control.
  const listingPorts = {
    "a started reader": (): SecureWorkspaceTextReadPort => {
      const reply = encodeSecureWorkspaceReadResponse({ status: "malformed-request" });
      return windowsPort(
        () => readerClose(),
        undefined,
        true,
        () => readerProbeChild(reply).child,
      );
    },
    "no reader": (): SecureWorkspaceTextReadPort =>
      createContainedWorkspaceTextReadPort({
        platform: windows,
        resolveWorkspaceRoot: () => root,
        unavailable: "policy-refused",
      }),
  };

  it.each(["a started reader", "no reader"] as const)(
    "keeps the deny list, the no-link rule and the run for the notice's folders with %s",
    async (reader) => {
      for (const folder of ["elsewhere", ".git", ".claude/projects", ".opencode/commands"])
        mkdirSync(join(root, folder), { recursive: true });
      writeFileSync(join(root, ".opencode", "commands", "ship.md"), "Ship it.\n");
      symlinkSync(join(root, "elsewhere"), join(root, ".opencode", "agents"), "junction");
      const port = workspaceReadForRun(listingPorts[reader](), "run-names");
      const listed = (relativePath: string): ReturnType<NonNullable<typeof port.listNames>> => {
        if (port.listNames === undefined) throw new Error("Missing listing");
        return port.listNames({ relativePath });
      };
      await expect(listed(".opencode/commands")).resolves.toMatchObject({
        ok: true,
        entries: [{ name: "ship.md", type: "file" }],
      });
      for (const relativePath of [".opencode/agents", ".git", ".claude/projects", "../elsewhere"])
        await expect(listed(relativePath)).resolves.toMatchObject({ ok: false, reason: "denied" });
      await expect(listed(".agents/skills")).resolves.toEqual({ ok: false, reason: "not-found" });
      const codes = vi
        .mocked(diagnostics.emitServerDiagnostic)
        .mock.calls.map(([, line]) => line)
        .filter(({ correlationId, code }) => correlationId === "run-names" && code !== "READY")
        .map(({ code }) => code);
      expect(codes).toEqual(["LIST_READ", "LIST_REFUSED_OUTSIDE_ROOT", "LIST_REFUSED"]);

      const stale = { relativePath: ".opencode/commands", isCurrent: (): boolean => false };
      await expect(port.listNames?.(stale)).resolves.toEqual({ ok: false, reason: "denied" });
      const names = createCodingRuntimeProjectItemNamesPort({
        enabled: true,
        source: port,
        isRunWorkspace: () => true,
        activityLog: undefined,
      });
      await expect(names.namesForRun({ runId: "run-names-port" })).resolves.toEqual([
        { kind: "command", name: "ship" },
      ]);

      const ended = exactWorkspaceRead(port, () => false, "workspace-unavailable");
      await expect(ended.listNames?.({ relativePath: ".opencode/commands" })).resolves.toEqual({
        ok: false,
        reason: "workspace-unavailable",
      });
    },
  );

  it.each(["UNKNOWN", "EACCES", "EPERM"] as const)(
    "falls back after each of three %s creation refusals without remembering one",
    async (code) => {
      const refused = (): never => {
        throw Object.assign(new Error("reader creation refused"), { code });
      };
      const start = vi.fn(refused);
      const launch = vi.fn(refused);
      const beforeProbe = windowsPort(launch, undefined, true, start);
      for (let attempt = 0; attempt < 3; attempt++)
        await expect(beforeProbe.readText(request)).resolves.toEqual({
          ok: true,
          text: "sample content",
        });
      expect(start).toHaveBeenCalledTimes(3);
      expect(launch).not.toHaveBeenCalled();

      const probe = readerProbeChild(
        encodeSecureWorkspaceReadResponse({ status: "malformed-request" }),
      );
      const afterProbe = windowsPort(launch, undefined, true, () => probe.child);
      for (let attempt = 0; attempt < 3; attempt++)
        await expect(afterProbe.readText(request)).resolves.toEqual({
          ok: true,
          text: "sample content",
        });
      expect(launch).toHaveBeenCalledTimes(3);
      expect(probe.input).not.toHaveBeenCalled();
    },
  );

  it("reads with the checked descriptor while a silent probe stays alive", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    // The read's own time limit runs on the same clock as the start check here.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const limit = new AbortController();
      setTimeout(() => {
        limit.abort(new DOMException("timed out", "TimeoutError"));
      }, milliseconds);
      return limit.signal;
    });
    try {
      const probe = readerProbeChild();
      const spawned = deferred<undefined>();
      const start = vi.fn(() => {
        spawned.resolve(undefined);
        return probe.child;
      });
      const launchRead = vi.fn(() => readerClose());
      const port = windowsPort(launchRead, undefined, true, start);
      const pending = port.readText(request);
      await spawned.promise;
      await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
      await expect(pending).resolves.toEqual({ ok: true, text: "sample content" });
      await expect(port.readText(request)).resolves.toEqual({
        ok: true,
        text: "sample content",
      });
      await expect(port.nativeFileIO?.list({ relativePath: "" })).resolves.toMatchObject({
        ok: true,
        entries: expect.arrayContaining([{ name: request.relativePath, type: "file" }]) as unknown,
      });
      expect(start).toHaveBeenCalledOnce();
      expect(launchRead).not.toHaveBeenCalled();
      expect(probe.input).not.toHaveBeenCalled();
      expect(probe.kill).not.toHaveBeenCalled();
      expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ code: "WAITING" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a slow reader start outlast the read's own limit and then reads through it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const limit = new AbortController();
      setTimeout(() => {
        limit.abort(new DOMException("timed out", "TimeoutError"));
      }, milliseconds);
      return limit.signal;
    });
    try {
      const probe = readerProbeChild();
      const spawned = deferred<undefined>();
      const start = vi.fn(() => {
        spawned.resolve(undefined);
        return probe.child;
      });
      const launchRead = vi.fn(() => readerClose());
      const port = windowsPort(launchRead, undefined, true, start);
      const pending = port.readText(request);
      await spawned.promise;
      await vi.advanceTimersByTimeAsync(20_000);
      (probe.child.stdout as PassThrough).end(
        Buffer.from(encodeSecureWorkspaceReadResponse({ status: "malformed-request" })),
      );
      probe.child.emit("exit", 0);
      // The answer arrived, so the read went to the reader instead of timing out.
      await expect(pending).resolves.not.toEqual({ ok: false, reason: "timeout" });
      expect(launchRead).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps reads out of the slots and off their clock while the early check is pending", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const limit = new AbortController();
      setTimeout(() => {
        limit.abort(new DOMException("timed out", "TimeoutError"));
      }, milliseconds);
      return limit.signal;
    });
    try {
      const probe = readerProbeChild();
      const spawned = deferred<undefined>();
      const start = vi.fn(() => {
        spawned.resolve(undefined);
        return probe.child;
      });
      const port = windowsPort(
        vi.fn(() => readerClose()),
        undefined,
        true,
        start,
      );
      const early = port.warmStartCheck?.("warm-run");
      const reads = Array.from({ length: 8 }, () => port.readText(request));
      await spawned.promise;
      await vi.advanceTimersByTimeAsync(WINDOWS_PROGRAM_VERDICT_MS);
      await early;
      // As many reads as there are slots, waiting four read limits long: none timed out.
      const results = await Promise.all(reads);
      expect(results.filter((result) => result.ok)).toHaveLength(8);
      expect(start).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("records an early check that could not run instead of failing it", async () => {
    const port = windowsPort(
      vi.fn(() => readerClose()),
      () => {
        throw Object.assign(new Error("private detail"), { code: "EBUSY" });
      },
    );
    await expect(port.warmStartCheck?.("warm-run")).resolves.toBeUndefined();
    expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ correlationId: "warm-run", code: "CHECK_FAILED_EBUSY" }),
    );
  });

  it("keeps a transient probe creation error closed and permits a fresh probe", async () => {
    const refused = readerProbeChild(Buffer.alloc(0));
    const launchRead = vi.fn(() => readerClose());
    const spawn = vi
      .fn(() => refused.child)
      .mockImplementationOnce(() => {
        throw new HelperNotCreated(
          Promise.resolve(Object.assign(new Error("resource"), { code: "EMFILE" })),
        );
      });
    const port = windowsPort(launchRead, undefined, true, spawn);
    await expect(port.readText(request)).resolves.toEqual({ ok: false, reason: "process-failed" });
    expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledExactlyOnceWith(
      undefined,
      expect.objectContaining({ code: "FAILED_EMFILE" }),
    );
    await expect(port.readText(request)).resolves.toEqual({ ok: true, text: "sample content" });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(launchRead).not.toHaveBeenCalled();
  });

  it("uses the native reader after a valid probe and never reroutes its failed request", async () => {
    const probe = readerProbeChild(
      encodeSecureWorkspaceReadResponse({ status: "malformed-request" }),
    );
    const launchRead = vi.fn(() => readerClose());
    const port = windowsPort(launchRead, undefined, true, () => probe.child);
    await expect(port.readText(request)).resolves.toEqual({ ok: false, reason: "process-failed" });
    expect(launchRead).toHaveBeenCalledOnce();
    expect(probe.input).not.toHaveBeenCalled();
    expect(diagnostics.emitServerDiagnostic).not.toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ source: "secure-workspace-text-read.contained" }),
    );
  });

  it("updates the remembered reader verdict after the real instance exits with no reply", async () => {
    const probe = readerProbeChild(
      encodeSecureWorkspaceReadResponse({ status: "malformed-request" }),
    );
    const launchRead = vi.fn(() => readerClose("empty-success"));
    const start = vi.fn(() => probe.child);
    const port = windowsPort(launchRead, undefined, true, start);
    await expect(port.readText(request)).resolves.toEqual({
      ok: false,
      reason: "protocol-invalid",
    });
    await expect(port.readText(request)).resolves.toEqual({ ok: true, text: "sample content" });
    expect(start).toHaveBeenCalledOnce();
    expect(launchRead).toHaveBeenCalledOnce();
  });

  it("keeps denied paths closed and rejects a junction under the admitted root", async () => {
    const probe = readerProbeChild(Buffer.alloc(0));
    const launchRead = vi.fn(() => readerClose());
    const port = windowsPort(launchRead, undefined, true, () => probe.child);
    mkdirSync(join(root, "other"));
    writeFileSync(join(root, "other", "private.txt"), "PRIVATE_BYTES");
    symlinkSync(join(root, "other"), join(root, "junction"), "junction");
    for (const relativePath of [".env", "junction/private.txt"]) {
      await expect(port.readText({ relativePath })).resolves.toMatchObject({
        ok: false,
        reason: "denied",
      });
    }
    expect(launchRead).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(diagnostics.emitServerDiagnostic).mock.calls)).not.toContain(
      "PRIVATE_BYTES",
    );
  });

  it.each(["text", "bytes"] as const)(
    "does not return %s if a parent turns into a junction at open",
    async (kind) => {
      const probe = readerProbeChild(Buffer.alloc(0));
      const port = windowsPort(
        () => readerClose(),
        undefined,
        true,
        () => probe.child,
      );
      const real = join(root, "real");
      const moved = join(root, "moved");
      const other = join(root, "other");
      mkdirSync(real);
      mkdirSync(other);
      writeFileSync(join(real, "read.txt"), "safe");
      writeFileSync(join(other, "read.txt"), "PRIVATE_BYTES");
      const originalOpen = fs.openSync;
      const open = vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
        if (path === join(real, "read.txt")) {
          renameSync(real, moved);
          symlinkSync(other, real, "junction");
        }
        return originalOpen(path, flags, mode);
      });
      syncBuiltinESMExports();
      try {
        const path = { relativePath: "real/read.txt" };
        const result = await (kind === "text"
          ? port.readText(path)
          : port.nativeFileIO?.readBytes(path));
        expect(result?.ok).toBe(false);
        expect(JSON.stringify(result)).not.toContain("PRIVATE_BYTES");
        expect(open.mock.calls.some(([path]) => path === join(real, "read.txt"))).toBe(true);
      } finally {
        open.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );
});
