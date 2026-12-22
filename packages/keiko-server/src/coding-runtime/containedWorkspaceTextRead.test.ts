import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as diagnostics from "../diagnostics-log.js";
import type { DevLaneSecureReadBinding } from "./devLanePortableCodingRuntime.js";
import { createDevLaneSecureWorkspaceTextReadPort } from "./devLaneSecureWorkspaceTextRead.js";
import { HelperNotCreated } from "./nativeChildCreation.js";
import {
  createContainedWorkspaceTextReadPort,
  createSecureWorkspaceTextReadPort,
  exactWorkspaceRead,
  workspaceReadForRun,
  type SecureWorkspaceTextReadPort,
} from "./secureWorkspaceTextRead.js";
import {
  createNodeSecureWorkspaceReadProcessFactory,
  type SecureWorkspaceReadNodeChild,
  type SecureWorkspaceReadNodeSpawn,
} from "./secureWorkspaceTextReadNodeProcess.js";
import {
  SECURE_WORKSPACE_TEXT_READ_MAX_BYTES,
  SECURE_WORKSPACE_TEXT_READ_LEGACY_MAX_BYTES,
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
  expect(diagnostics.emitServerDiagnostic).toHaveBeenCalledTimes(2);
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
    await expect(port.readTextSnapshot?.(request)).resolves.toEqual({
      ok: false,
      reason: "snapshot-unavailable",
    });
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
    "recovers after a silent abnormal close and rechecks the reader each time (%s)",
    async (output) => {
      const verify = vi.fn(() => true);
      await expectWindowsText(
        windowsPort(() => readerClose(output), verify),
        "ReaderInterrupted",
      );
      expect(verify).toHaveBeenCalledTimes(4);
    },
  );

  it("keeps a failed integrity check, cancellation and non-Workbench policy closed", async () => {
    const verify = vi.fn(() => false).mockReturnValueOnce(true);
    const changed = windowsPort(() => readerClose(), verify);
    await expect(changed.readText(request)).resolves.toEqual({
      ok: false,
      reason: "artifact-unverified",
    });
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
