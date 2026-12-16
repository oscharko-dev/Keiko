import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { hashHelperSourceTree } from "../stage-dev-coding-runtime.mjs";
import { verifyWindowsRuntimeHelperBuild } from "../verify-windows-runtime-helper-build.mjs";

vi.mock("../lib/windows-msvc.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  resolveWindowsRuntimeMsvcEnv: vi.fn(),
  WINDOWS_RUNTIME_TOOLCHAIN: {
    msvc: { version: "14.52.37025", compilerVersion: "19.52.37029", linkerVersion: "14.52.37029" },
    windowsSdk: { version: "10.0.26100.0" },
  },
}));

const scratch = [];
const SECURE_READ = "secure read native fixture";
const SUPERVISOR = "supervisor native fixture";
const sdkVersion = "10.0.26100.0";
const sourcePaths = ["native/secure-workspace-read", "native/runtime-supervisor/windows"];

afterEach(() => {
  for (const root of scratch.splice(0)) rmSync(root, { force: true, recursive: true });
});

function sourceFixture(root, path) {
  const full = join(root, path);
  mkdirSync(full, { recursive: true });
  writeFileSync(join(full, "main.c"), "#include <stdint.h>\n");
  return hashHelperSourceTree(full);
}

function approvedBinary(content) {
  return {
    sha256: createHash("sha256").update(content).digest("hex"),
    sizeBytes: Buffer.byteLength(content),
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "keiko-windows-helper-proof-test-"));
  scratch.push(root);
  const securePin = approvedBinary(SECURE_READ);
  const [secureSource, supervisorSource] = sourcePaths.map((path) => sourceFixture(root, path));
  const approval = {
    helperSha256: securePin.sha256,
    helperSizeBytes: securePin.sizeBytes,
    helperSourceTreeSha256: secureSource,
    runtimeSupervisor: {
      ...approvedBinary(SUPERVISOR),
      sourceTreeSha256: supervisorSource,
    },
  };
  const environment = { VCToolsVersion: "14.52.37025", WindowsSDKVersion: sdkVersion + "\\" };
  const files = [];
  const secureRead = vi.fn(buildFixture(SECURE_READ, files));
  const supervisor = vi.fn(buildFixture(SUPERVISOR, files));
  return {
    root,
    platform: "win32",
    arch: "x64",
    files,
    environment,
    loadApproval: vi.fn(() => approval),
    resolveEnvironment: vi.fn(() => environment),
    secureRead,
    supervisor,
    report: vi.fn(),
  };
}

function buildFixture(content, files) {
  return ({ argv, environment, resolveMsvcEnvImpl }) => {
    const [, helper, target, file] = argv;
    expect(target).toBe("windows-x64");
    expect(basename(file)).toBe(helper + ".exe");
    expect(resolveMsvcEnvImpl()).toBe(environment);
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, content);
    files.push(file);
    return 0;
  };
}

describe("Windows runtime helper reproducibility proof", () => {
  it("uses one admitted environment and reports both unsigned helper matches", async () => {
    const test = fixture();
    await verifyWindowsRuntimeHelperBuild(test);
    expect(test.resolveEnvironment).toHaveBeenCalledOnce();
    expect(test.secureRead).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environment: test.environment }),
    );
    expect(test.supervisor).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environment: test.environment }),
    );
    expect(test.report.mock.calls.flat()).toEqual([
      "VCToolsVersion=14.52.37025; cl.exe=19.52.37029; link.exe=14.52.37029; SDK=10.0.26100.0",
      expect.stringMatching(/^keiko-secure-workspace-read unsigned SHA-256=[a-f0-9]{64} size=/u),
      expect.stringMatching(/^keiko-runtime-supervisor unsigned SHA-256=[a-f0-9]{64} size=/u),
    ]);
    for (const file of test.files) expect(existsSync(dirname(file))).toBe(false);
  });

  it("refuses a different compiler output even if its length is approved", async () => {
    const test = fixture();
    test.secureRead.mockImplementation(buildFixture("x".repeat(SECURE_READ.length), test.files));
    await expect(verifyWindowsRuntimeHelperBuild(test)).rejects.toThrow(
      /keiko-secure-workspace-read: built [a-f0-9]{64}.*approved/u,
    );
    expect(test.supervisor).toHaveBeenCalledOnce();
    for (const file of test.files) expect(existsSync(dirname(file))).toBe(false);
  });

  it("refuses checkout source drift before using a compiler", async () => {
    const test = fixture();
    writeFileSync(join(test.root, sourcePaths[1], "main.c"), "#include <windows.h>\n");
    await expect(verifyWindowsRuntimeHelperBuild(test)).rejects.toThrow(
      "keiko-runtime-supervisor source differs from the Windows runtime approval",
    );
    expect(test.resolveEnvironment).not.toHaveBeenCalled();
    expect(test.secureRead).not.toHaveBeenCalled();
  });

  it("retains a build failure and removes the private build directory", async () => {
    const test = fixture();
    test.supervisor.mockReturnValue(7);
    await expect(verifyWindowsRuntimeHelperBuild(test)).rejects.toThrow(
      "keiko-runtime-supervisor build failed (exit 7)",
    );
    for (const file of test.files) expect(existsSync(dirname(file))).toBe(false);
  });

  it("refuses a different MSVC tools directory even when the SDK matches", async () => {
    const test = fixture();
    test.resolveEnvironment.mockReturnValue({
      ...test.environment,
      VCToolsVersion: "14.52.37026",
    });
    await expect(verifyWindowsRuntimeHelperBuild(test)).rejects.toThrow(
      "unapproved MSVC tools version",
    );
    expect(test.secureRead).not.toHaveBeenCalled();
    expect(test.supervisor).not.toHaveBeenCalled();
  });

  it("refuses an unqualified host before reading Windows approvals", async () => {
    const test = { ...fixture(), platform: "linux" };
    await expect(verifyWindowsRuntimeHelperBuild(test)).rejects.toThrow("native Windows x64");
    expect(test.loadApproval).not.toHaveBeenCalled();
  });
});
