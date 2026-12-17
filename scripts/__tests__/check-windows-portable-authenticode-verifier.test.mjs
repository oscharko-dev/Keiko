import { Buffer } from "node:buffer";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COMMITTED_VERIFIER_ASSET,
  REVIEWED_WINDOWS_2025_VS2026_NOVEMBER_TOOLCHAIN,
  REVIEWED_WINDOWS_2025_VS2026_OCTOBER_TOOLCHAIN,
  REVIEWED_WINDOWS_2025_VS2026_TOOLCHAIN,
  assertCommittedVerifierAsset,
  discoverTrustedVerifierToolchain,
  executeCheckCli,
  resolveTrustedVerifierToolchain,
  selectReviewedVerifierToolchain,
} from "../check-windows-portable-authenticode-verifier.mjs";
import { WINDOWS_RUNTIME_TOOLCHAIN } from "../lib/windows-msvc.mjs";

const roots = [];
const pinnedVersion = WINDOWS_RUNTIME_TOOLCHAIN.visualStudio.installationVersion;
const compilerSuffix = join("MSBuild", "Current", "Bin", "Roslyn", "csc.exe");

function compilerFixture(installationPath) {
  const compilerPath = join(installationPath, compilerSuffix);
  mkdirSync(join(compilerPath, ".."), { recursive: true });
  writeFileSync(compilerPath, "reviewed compiler");
  return compilerPath;
}

function trustedToolchainFixture() {
  const root = mkdtempSync(join(tmpdir(), "keiko-verifier-cli-test-"));
  roots.push(root);
  const programFiles = join(root, "Program Files");
  const programFilesX86 = join(root, "Program Files (x86)");
  const referenceDirectory = join(
    programFilesX86,
    "Reference Assemblies",
    "Microsoft",
    "Framework",
    ".NETFramework",
    "v4.8.1",
  );
  const installationPath = join(programFiles, "Microsoft Visual Studio", "2022", "Enterprise");
  const compilerPath = compilerFixture(installationPath);
  const vswherePath = join(programFilesX86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  mkdirSync(referenceDirectory, { recursive: true });
  mkdirSync(join(vswherePath, ".."), { recursive: true });
  writeFileSync(vswherePath, "reviewed locator");
  return {
    compilerPath,
    environment: { ProgramFiles: programFiles, "ProgramFiles(x86)": programFilesX86 },
    installationPath,
    referenceDirectory,
    vswherePath,
  };
}

function dedicatedInstallation(fixture) {
  return join(
    fixture.environment["ProgramFiles(x86)"],
    "Microsoft Visual Studio",
    "Keiko",
    pinnedVersion,
  );
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("committed Windows portable Authenticode verifier asset", () => {
  it("preserves the pin failure when optional toolchain inspection fails", () => {
    const pinError = new Error(
      "C# compiler digest does not match the reviewed generated-asset pin",
    );
    const diagnostics = [];
    expect(() =>
      executeCheckCli({
        discover: () => ({ compilerPath: "/trusted/csc", referenceDirectory: "/trusted/refs" }),
        check: () => {
          throw pinError;
        },
        inspect: () => {
          throw new Error("diagnostic read failed");
        },
        writeError: (line) => diagnostics.push(line),
        writeOutput: () => {
          throw new Error("success must not be reported");
        },
      }),
    ).toThrow(pinError);
    expect(diagnostics).toEqual(["windows-verifier-toolchain: inspection-unavailable\n"]);
  });

  it("reports a reviewed fingerprint but still throws the original pin failure", () => {
    const pinError = new Error(
      "C# compiler digest does not match the reviewed generated-asset pin",
    );
    const fingerprint = { compilerSha256: "a".repeat(64) };
    const output = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(() =>
        executeCheckCli({
          discover: () => ({ compilerPath: "/trusted/csc", referenceDirectory: "/trusted/refs" }),
          check: () => {
            throw pinError;
          },
          inspect: () => fingerprint,
        }),
      ).toThrow(pinError);
      expect(output).toHaveBeenCalledWith(
        `windows-verifier-toolchain: ${JSON.stringify(fingerprint)}\n`,
      );
    } finally {
      output.mockRestore();
    }
  });

  it("does not inspect unrelated failures or report success", () => {
    const failure = new Error("unrelated verifier failure");
    const inspect = vi.fn();
    const writeError = vi.fn();
    const writeOutput = vi.fn();
    expect(() =>
      executeCheckCli({
        discover: () => ({ compilerPath: "/trusted/csc", referenceDirectory: "/trusted/refs" }),
        check: () => {
          throw failure;
        },
        inspect,
        writeError,
        writeOutput,
      }),
    ).toThrow(failure);
    expect(inspect).not.toHaveBeenCalled();
    expect(writeError).not.toHaveBeenCalled();
    expect(writeOutput).not.toHaveBeenCalled();
  });

  it("reports a verified success", () => {
    const toolchain = { compilerPath: "/trusted/csc", referenceDirectory: "/trusted/refs" };
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(executeCheckCli({ discover: () => toolchain, check: () => undefined })).toBe(
        toolchain,
      );
      expect(output).toHaveBeenCalledWith("windows-portable-authenticode-verifier: PASS\n");
    } finally {
      output.mockRestore();
    }
  });

  it.each([
    REVIEWED_WINDOWS_2025_VS2026_TOOLCHAIN,
    REVIEWED_WINDOWS_2025_VS2026_OCTOBER_TOOLCHAIN,
    REVIEWED_WINDOWS_2025_VS2026_NOVEMBER_TOOLCHAIN,
  ])("accepts a reviewed compiler only with its exact distribution and references", (toolchain) => {
    expect(selectReviewedVerifierToolchain(toolchain)).toBe(toolchain);
    expect(() =>
      selectReviewedVerifierToolchain({
        ...toolchain,
        compilerDistribution: {
          ...toolchain.compilerDistribution,
          sha256: "0".repeat(64),
        },
      }),
    ).toThrow(/reviewed generated-asset pin/u);
    expect(() =>
      selectReviewedVerifierToolchain({
        ...toolchain,
        compilerSha256: "0".repeat(64),
      }),
    ).toThrow(/reviewed generated-asset pin/u);
    for (const key of ["fileCount", "totalBytes"]) {
      expect(() =>
        selectReviewedVerifierToolchain({
          ...toolchain,
          compilerDistribution: { ...toolchain.compilerDistribution, [key]: 1 },
        }),
      ).toThrow(/reviewed generated-asset pin/u);
    }
    for (const name of Object.keys(toolchain.referenceSha256)) {
      expect(() =>
        selectReviewedVerifierToolchain({
          ...toolchain,
          referenceSha256: { ...toolchain.referenceSha256, [name]: "0".repeat(64) },
        }),
      ).toThrow(/reviewed generated-asset pin/u);
    }
  });

  it("binds the canonical source and exact assembly bytes to SHA-256", () => {
    expect(assertCommittedVerifierAsset(COMMITTED_VERIFIER_ASSET)).toHaveLength(
      COMMITTED_VERIFIER_ASSET.assemblyByteLength,
    );
  });

  it("rejects corrupt, truncated, and source-mismatched generated assets", () => {
    const bytes = Buffer.from(COMMITTED_VERIFIER_ASSET.assemblyBase64, "base64");
    const corrupt = Buffer.from(bytes);
    corrupt[Math.floor(corrupt.length / 2)] ^= 0xff;
    expect(() =>
      assertCommittedVerifierAsset({
        ...COMMITTED_VERIFIER_ASSET,
        assemblyBase64: corrupt.toString("base64"),
      }),
    ).toThrow(/assembly digest/u);
    expect(() =>
      assertCommittedVerifierAsset({
        ...COMMITTED_VERIFIER_ASSET,
        assemblyBase64: bytes.subarray(0, bytes.length - 1).toString("base64"),
      }),
    ).toThrow(/assembly digest/u);
    expect(() =>
      assertCommittedVerifierAsset({
        ...COMMITTED_VERIFIER_ASSET,
        source: `${COMMITTED_VERIFIER_ASSET.source}\n`,
      }),
    ).toThrow(/source digest/u);
  });

  it("rejects malformed compiler and framework-reference pins before regeneration", () => {
    expect(() =>
      assertCommittedVerifierAsset({
        ...COMMITTED_VERIFIER_ASSET,
        compilerDistribution: null,
      }),
    ).toThrow(/compiler-distribution pin/u);
    expect(() =>
      assertCommittedVerifierAsset({
        ...COMMITTED_VERIFIER_ASSET,
        referenceSha256: {
          ...COMMITTED_VERIFIER_ASSET.referenceSha256,
          "System.Core.dll": "not-a-digest",
        },
      }),
    ).toThrow(/System.Core.dll pin/u);
  });

  it("accepts only canonical toolchain paths inside the approved Windows system roots", () => {
    const fixture = trustedToolchainFixture();
    expect(resolveTrustedVerifierToolchain(fixture, fixture.environment)).toEqual({
      compilerPath: realpathSync(fixture.compilerPath),
      referenceDirectory: realpathSync(fixture.referenceDirectory),
    });
    expect(() =>
      resolveTrustedVerifierToolchain(
        { ...fixture, compilerPath: join(fixture.compilerPath, "..", "..", "other.exe") },
        fixture.environment,
      ),
    ).toThrow(/approved Visual Studio toolchain layout/u);
    expect(() =>
      resolveTrustedVerifierToolchain(
        {
          ...fixture,
          compilerPath: join(fixture.environment.ProgramFiles, "..", "attacker", "csc.exe"),
        },
        fixture.environment,
      ),
    ).toThrow(/approved system root/u);
    expect(() =>
      resolveTrustedVerifierToolchain(
        { ...fixture, referenceDirectory: join(fixture.referenceDirectory, "..") },
        fixture.environment,
      ),
    ).toThrow(/approved .NET Framework 4.8.1 path/u);
  });

  it("selects the exact reviewed hosted installation with a newer host present", () => {
    const fixture = trustedToolchainFixture();
    const newerInstallation = join(fixture.installationPath, "..", "Newer");
    compilerFixture(newerInstallation);
    const run = vi.fn((_executable, args) => ({
      status: 0,
      stdout: args.includes("-latest")
        ? `${newerInstallation}\r\n`
        : JSON.stringify([
            { installationPath: newerInstallation, installationVersion: "18.13.12503.80" },
            { installationPath: fixture.installationPath, installationVersion: pinnedVersion },
          ]),
    }));

    expect(discoverTrustedVerifierToolchain(fixture.environment, run)).toEqual({
      compilerPath: realpathSync(fixture.compilerPath),
      referenceDirectory: realpathSync(fixture.referenceDirectory),
    });
    expect(run).toHaveBeenCalledWith(
      realpathSync(fixture.vswherePath),
      expect.arrayContaining([
        "-requires",
        "Microsoft.Component.MSBuild",
        "-format",
        "json",
        "-utf8",
      ]),
      expect.objectContaining({ shell: false }),
    );
  });

  it("accepts the exact dedicated BuildTools installation from the same resolver", () => {
    const fixture = trustedToolchainFixture();
    const installationPath = dedicatedInstallation(fixture);
    const compilerPath = compilerFixture(installationPath);
    const run = vi.fn().mockReturnValue({
      status: 0,
      stdout: JSON.stringify([{ installationPath, installationVersion: pinnedVersion }]),
    });
    expect(discoverTrustedVerifierToolchain(fixture.environment, run)).toEqual({
      compilerPath: realpathSync(compilerPath),
      referenceDirectory: realpathSync(fixture.referenceDirectory),
    });
  });

  it("refuses an unreviewed host when the exact installation is missing", () => {
    const fixture = trustedToolchainFixture();
    const run = vi.fn().mockReturnValue({
      status: 0,
      stdout: JSON.stringify([
        { installationPath: fixture.installationPath, installationVersion: "18.13.12503.80" },
      ]),
    });
    expect(() => discoverTrustedVerifierToolchain(fixture.environment, run)).toThrow(pinnedVersion);
  });

  it("refuses a different x86 installation even when its loader has the expected suffix", () => {
    const fixture = trustedToolchainFixture();
    const compilerPath = compilerFixture(join(dedicatedInstallation(fixture), "..", "nearby"));
    expect(() =>
      resolveTrustedVerifierToolchain({ ...fixture, compilerPath }, fixture.environment),
    ).toThrow(/approved system root/u);
  });

  it("refuses a dedicated installation whose path resolves through a reparse point", () => {
    const fixture = trustedToolchainFixture();
    const installationPath = dedicatedInstallation(fixture);
    mkdirSync(join(installationPath, ".."), { recursive: true });
    symlinkSync(fixture.installationPath, installationPath, "junction");
    const compilerPath = join(installationPath, compilerSuffix);
    expect(() =>
      resolveTrustedVerifierToolchain({ ...fixture, compilerPath }, fixture.environment),
    ).toThrow(/dedicated Visual Studio toolchain path/u);
  });

  it.each([
    ["non-base64 assembly text", { assemblyBase64: "not base64!" }, /assembly encoding/u],
    ["a zero assembly byte length", { assemblyByteLength: 0 }, /assembly encoding/u],
    ["a noncanonical assembly digest", { assemblySha256: "A".repeat(64) }, /assembly digest/u],
    ["a noncanonical source digest", { sourceSha256: "A".repeat(64) }, /source digest/u],
    ["a noncanonical compiler digest", { compilerSha256: "A".repeat(64) }, /compiler pin/u],
    [
      "an empty compiler distribution receipt",
      {
        compilerDistribution: {
          ...COMMITTED_VERIFIER_ASSET.compilerDistribution,
          fileCount: 0,
        },
      },
      /compiler-distribution pin/u,
    ],
    [
      "a missing framework-reference receipt",
      {
        referenceSha256: {
          ...COMMITTED_VERIFIER_ASSET.referenceSha256,
          "System.dll": undefined,
        },
      },
      /System\.dll pin/u,
    ],
  ])("rejects %s", (_label, override, expectedError) => {
    expect(() =>
      assertCommittedVerifierAsset({
        ...COMMITTED_VERIFIER_ASSET,
        ...override,
      }),
    ).toThrow(expectedError);
  });
});
