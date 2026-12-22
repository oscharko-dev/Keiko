import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as diagnostics from "../diagnostics-log.js";
import { HelperNotCreated } from "./nativeChildCreation.js";
import {
  createContainedWorkspaceTextReadPort,
  createSecureWorkspaceTextReadPort,
  exactWorkspaceRead,
  workspaceReadForRun,
  type SecureWorkspaceTextReadPort,
} from "./secureWorkspaceTextRead.js";
import { createNodeSecureWorkspaceReadProcessFactory } from "./secureWorkspaceTextReadNodeProcess.js";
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
