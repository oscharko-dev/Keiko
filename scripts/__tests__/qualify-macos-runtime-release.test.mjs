import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertSameExecutable,
  executionAppRoot,
  parseMacosQualificationArgs,
  qualificationReceiptFor,
  qualifyMacosRuntimeRelease,
  runQualificationCommand,
  runQuietQualificationCommand,
  writeQualificationEvidenceReceipt,
} from "../qualify-macos-runtime-release.mjs";
import { RUNTIME_QUALIFICATION_SUITE } from "../runtime-activation-manifest.mjs";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const MONITOR_PATH =
  "Contents/Library/SystemExtensions/com.oscharko.keiko.runtime-monitor.systemextension/Contents/MacOS/KeikoRuntimeMonitor";
const roots = [];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function root() {
  const value = mkdtempSync(join(tmpdir(), "keiko-macos-runtime-qualification-"));
  roots.push(value);
  return value;
}

function fixture(target = "macos-arm64") {
  const stageRoot = root();
  const stagedAppRoot = join(stageRoot, "payload", "Keiko", "Keiko.app");
  const resourceRoot = join(stagedAppRoot, "Contents", "Resources");
  const executionAppRoot = join(stageRoot, "execution", "KeikoQualification-fixture.app");
  const supervisor = Buffer.from("supervisor\n");
  const secureRead = Buffer.from("secure-read\n");
  const manager = Buffer.from("manager\n");
  const helpers = [
    {
      name: "keiko-runtime-supervisor",
      platformTarget: target,
      executablePath: "runtime/native/keiko-runtime-supervisor",
      sizeBytes: supervisor.length,
      shippedSha256: sha256(supervisor),
    },
    {
      name: "keiko-secure-workspace-read",
      platformTarget: target,
      executablePath: "runtime/native/keiko-secure-workspace-read",
      sizeBytes: secureRead.length,
      shippedSha256: sha256(secureRead),
    },
  ];
  for (const [helper, bytes] of [
    [helpers[0], supervisor],
    [helpers[1], secureRead],
  ]) {
    const stagedPath = join(resourceRoot, ...helper.executablePath.split("/"));
    mkdirSync(dirname(stagedPath), { recursive: true });
    writeFileSync(stagedPath, bytes);
    if (helper.name === "keiko-runtime-supervisor") {
      const executionPath = join(
        executionAppRoot,
        "Contents",
        "Resources",
        ...helper.executablePath.split("/"),
      );
      mkdirSync(dirname(executionPath), { recursive: true });
      writeFileSync(executionPath, bytes);
    }
  }
  for (const appRoot of [stagedAppRoot, executionAppRoot]) {
    const path = join(appRoot, "Contents", "MacOS", "KeikoSystemExtensionManager");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, manager);
    const monitor = join(appRoot, MONITOR_PATH);
    mkdirSync(dirname(monitor), { recursive: true });
    writeFileSync(monitor, "monitor\n");
  }
  const activation = {
    schemaVersion: 1,
    suiteVersion: RUNTIME_QUALIFICATION_SUITE,
    product: { packageName: "@oscharko-dev/keiko", packageVersion: "0.2.15" },
    sourceCommitSha: COMMIT,
    platformTarget: target,
    artifact: { platformTarget: target },
    runtime: {
      nodePlatform: "darwin",
      nodeArchitecture: target === "macos-arm64" ? "arm64" : "x64",
    },
    security: { verificationStatus: "verified-production" },
    nativeHelpers: helpers,
    // runtimeActivationManifest emits nativeAddons unconditionally (#3455), so a real activation
    // manifest always carries the key; omitting it here restated a shape the producer never sees.
    nativeAddons: [],
    sidecarRuntimes: [{ name: "opencode-compatible", payloadSha256: "a".repeat(64) }],
    releaseImpact: { entryId: "fixture" },
  };
  const activationPath = join(resourceRoot, ".portable", "runtime-activation.json");
  mkdirSync(dirname(activationPath), { recursive: true });
  writeFileSync(activationPath, `${JSON.stringify(activation)}\n`);
  return {
    activation,
    activationPath,
    executionAppRoot,
    resourceRoot,
    stageRoot,
    stagedAppRoot,
    target,
  };
}

afterEach(() => {
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
});

function qualificationResponse(_command, args) {
  if (args[0] === "--activate-qualification-monitor") return "active";
  if (args[0] === "--qualification-monitor") return "000000c800000001";
  return "";
}

describe("macOS runtime qualification", () => {
  it.each(["macos-arm64", "macos-x64"])(
    "binds exact %s activation, helper bytes, and mandatory OpenCode",
    (target) => {
      const value = fixture(target);
      expect(
        qualificationReceiptFor({
          activationPath: value.activationPath,
          resourceRoot: value.resourceRoot,
          sourceCommitSha: COMMIT,
          target,
        }),
      ).toMatchObject({
        platformTarget: target,
        supervisorSha256: value.activation.nativeHelpers[0].shippedSha256,
        secureReadSha256: value.activation.nativeHelpers[1].shippedSha256,
        sidecars: [{ name: "opencode-compatible", sha256: "a".repeat(64) }],
        backend: "macos-endpoint-security",
        result: "passed",
      });
    },
  );

  it("qualifies the copied /Applications app and verifies the persisted receipt", () => {
    const value = fixture();
    const runFn = vi.fn(qualificationResponse);
    const runQuietFn = vi.fn();
    const deps = {
      executionAppRootFn: () => value.executionAppRoot,
      platform: "darwin",
      runFn,
      runQuietFn,
    };
    const options = {
      "execution-app-root": "/Applications/KeikoQualification-fixture.app",
      "source-commit-sha": COMMIT,
      "stage-root": value.stageRoot,
      target: value.target,
    };
    qualifyMacosRuntimeRelease(options, deps);
    const receiptPath = join(value.resourceRoot, ".portable", "runtime-qualification.json");
    expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
      backend: "macos-endpoint-security",
      result: "passed",
    });
    expect(runQuietFn).toHaveBeenCalledTimes(2);
    expect(runFn.mock.calls.map(([, args]) => args[0])).toEqual([
      "--activate-qualification-monitor",
      "--qualification-monitor",
      "native/runtime-supervisor/macos/test-protocol.mjs",
      "--qualification-monitor",
    ]);
    expect(runFn.mock.calls[0]?.[1]).toEqual([
      "--activate-qualification-monitor",
      join(value.executionAppRoot, MONITOR_PATH),
    ]);
    expect(runFn.mock.calls[1]?.[1]).toEqual([
      "--qualification-monitor",
      join(value.executionAppRoot, MONITOR_PATH),
    ]);
    expect(runFn.mock.calls[3]?.[1]).toEqual(runFn.mock.calls[1]?.[1]);
    qualifyMacosRuntimeRelease({ ...options, "verify-only": "true" }, deps);
  });

  it("refuses to activate an execution app whose nested monitor differs from the stage", () => {
    const value = fixture();
    writeFileSync(join(value.executionAppRoot, MONITOR_PATH), "altered\n");
    const runFn = vi.fn(() => "active");
    expect(() =>
      qualifyMacosRuntimeRelease(
        {
          "source-commit-sha": COMMIT,
          "stage-root": value.stageRoot,
          target: value.target,
        },
        {
          executionAppRootFn: () => value.executionAppRoot,
          platform: "darwin",
          runFn,
          runQuietFn: vi.fn(),
        },
      ),
    ).toThrow("system extension monitor bytes are invalid");
    expect(runFn).not.toHaveBeenCalled();
  });

  it.each([
    ["a different monitor is already active", [""]],
    ["the matching monitor changed during the tests", ["000000c800000001", "000000c800000002"]],
  ])("does not write a passed receipt when %s", (_reason, observations) => {
    const value = fixture();
    let monitorObservation = 0;
    const runFn = vi.fn((_command, args) => {
      if (args[0] === "--activate-qualification-monitor") return "active";
      if (args[0] === "--qualification-monitor") return observations[monitorObservation++];
      return "";
    });
    expect(() =>
      qualifyMacosRuntimeRelease(
        { "source-commit-sha": COMMIT, "stage-root": value.stageRoot, target: value.target },
        {
          executionAppRootFn: () => value.executionAppRoot,
          platform: "darwin",
          runFn,
          runQuietFn: vi.fn(),
        },
      ),
    ).toThrow(/candidate monitor identity/u);
    expect(readdirSync(dirname(value.activationPath))).toEqual(["runtime-activation.json"]);
    expect(monitorObservation).toBe(observations.length);
    expect(runFn).toHaveBeenCalledTimes(observations.length === 1 ? 2 : 4);
  });

  it.each([
    ["null", null],
    ["an object", { usearch: {} }],
    ["a string", "usearch"],
    ["absent", undefined],
  ])("refuses an activation manifest whose nativeAddons is %s", (_label, value) => {
    // exactKeys only proves the key exists, so a malformed nativeAddons would otherwise receive a
    // successful qualification receipt. The gate fails closed on every shape that is not an array.
    const state = fixture();
    const activation = { ...state.activation };
    if (value === undefined) delete activation.nativeAddons;
    else activation.nativeAddons = value;
    writeFileSync(state.activationPath, `${JSON.stringify(activation)}\n`);

    expect(() =>
      qualificationReceiptFor({
        activationPath: state.activationPath,
        resourceRoot: state.resourceRoot,
        target: state.target,
        sourceCommitSha: COMMIT,
      }),
    ).toThrow("activation manifest is invalid");
  });

  it("accepts the optional pinned-tool section and refuses every malformed shape of it", () => {
    // runtimeActivationManifest emits `nativeTools` only when the manifest carries tools (ripgrep,
    // Epic #3897); every other key stays closed, and the section itself must be a one-element array.
    const state = fixture();
    const input = {
      activationPath: state.activationPath,
      resourceRoot: state.resourceRoot,
      target: state.target,
      sourceCommitSha: COMMIT,
    };
    const writeActivation = (extra) =>
      writeFileSync(state.activationPath, `${JSON.stringify({ ...state.activation, ...extra })}\n`);

    writeActivation({ nativeTools: [{ name: "ripgrep" }] });
    expect(qualificationReceiptFor(input)).toMatchObject({ result: "passed" });

    for (const malformed of [null, {}, "ripgrep", [], [{}, {}]]) {
      writeActivation({ nativeTools: malformed });
      expect(() => qualificationReceiptFor(input)).toThrow("activation manifest is invalid");
    }
    writeActivation({ nativeToolz: [] });
    expect(() => qualificationReceiptFor(input)).toThrow("activation manifest is invalid");
  });

  it("rejects incomplete identity, approval, verification mode, and stale receipts", () => {
    const value = fixture();
    const base = {
      "execution-app-root": "/Applications/KeikoQualification-fixture.app",
      "source-commit-sha": COMMIT,
      "stage-root": value.stageRoot,
      target: value.target,
    };
    expect(() => qualifyMacosRuntimeRelease(base, { platform: "linux" })).toThrow(
      "qualification requires macOS",
    );
    expect(() =>
      qualifyMacosRuntimeRelease({ ...base, target: "macos-ppc" }, { platform: "darwin" }),
    ).toThrow("qualification identity is invalid");
    expect(() =>
      qualifyMacosRuntimeRelease(
        { ...base, "verify-only": "sometimes" },
        {
          executionAppRootFn: () => value.executionAppRoot,
          platform: "darwin",
          runFn: qualificationResponse,
          runQuietFn: vi.fn(),
        },
      ),
    ).toThrow("--verify-only is invalid");
    expect(() =>
      qualifyMacosRuntimeRelease(base, {
        executionAppRootFn: () => value.executionAppRoot,
        platform: "darwin",
        runFn: () => "pending",
        runQuietFn: vi.fn(),
      }),
    ).toThrow("system extension requires approval");
  });

  it("fails closed while parsing malformed CLI arguments and activation documents", () => {
    expect(
      parseMacosQualificationArgs(["--target", "macos-arm64", "--source-commit-sha", COMMIT]),
    ).toEqual({ "source-commit-sha": COMMIT, target: "macos-arm64" });
    expect(() => parseMacosQualificationArgs(["--target"])).toThrow("invalid arguments");
    expect(() => parseMacosQualificationArgs(["target", "macos-arm64"])).toThrow(
      "invalid arguments",
    );
    expect(() => qualifyMacosRuntimeRelease({}, { platform: "darwin" })).toThrow(
      "--target is required",
    );

    const directoryActivation = fixture();
    expect(() =>
      qualificationReceiptFor({
        activationPath: dirname(directoryActivation.activationPath),
        resourceRoot: directoryActivation.resourceRoot,
        sourceCommitSha: COMMIT,
        target: directoryActivation.target,
      }),
    ).toThrow("activation manifest is invalid");

    const malformedActivation = fixture();
    writeFileSync(malformedActivation.activationPath, "{");
    expect(() =>
      qualificationReceiptFor({
        activationPath: malformedActivation.activationPath,
        resourceRoot: malformedActivation.resourceRoot,
        sourceCommitSha: COMMIT,
        target: malformedActivation.target,
      }),
    ).toThrow("activation manifest is invalid");
  });

  it("validates the canonical execution root and same-byte executable boundary", () => {
    const directory = { isDirectory: () => true, isSymbolicLink: () => false };
    expect(
      executionAppRoot(
        { "execution-app-root": "/Applications/KeikoQualification-abc_1.app" },
        () => directory,
      ),
    ).toBe("/Applications/KeikoQualification-abc_1.app");
    expect(() => executionAppRoot({}, () => directory)).toThrow("--execution-app-root is required");
    expect(() =>
      executionAppRoot({ "execution-app-root": "/tmp/Keiko.app" }, () => directory),
    ).toThrow("execution app root is invalid");

    const value = fixture();
    const staged = join(value.stagedAppRoot, "Contents", "MacOS", "KeikoSystemExtensionManager");
    const execution = join(
      value.executionAppRoot,
      "Contents",
      "MacOS",
      "KeikoSystemExtensionManager",
    );
    expect(() => assertSameExecutable(staged, execution, "manager")).not.toThrow();
    writeFileSync(execution, "tampered\n");
    expect(() => assertSameExecutable(staged, execution, "manager")).toThrow(
      "manager bytes are invalid",
    );
  });

  it("writes a receipt.json + artifact pair the #3390 checker reads (audit F8)", () => {
    const receiptsDir = root();
    writeQualificationEvidenceReceipt({
      receiptsDir,
      scenarioId: "packaged-macos-arm64-reference",
      receipt: { sourceCommitSha: COMMIT, platformTarget: "macos-arm64", result: "passed" },
      recordedAt: "2026-09-04T12:00:00Z",
    });
    expect(
      JSON.parse(
        readFileSync(join(receiptsDir, "packaged-macos-arm64-reference.receipt.json"), "utf8"),
      ),
    ).toEqual({
      scenarioId: "packaged-macos-arm64-reference",
      commitSha: COMMIT,
      platform: "macos-arm64",
      testStatus: "passed",
      recordedAt: "2026-09-04T12:00:00Z",
      provenance: "real-model",
    });
  });

  it("bridges a real qualification receipt into #3390 evidence when --qualification-receipts is set (audit F8)", () => {
    const value = fixture();
    const receiptsDir = root();
    const runFn = vi.fn(qualificationResponse);
    const runQuietFn = vi.fn();
    qualifyMacosRuntimeRelease(
      {
        "execution-app-root": "/Applications/KeikoQualification-fixture.app",
        "qualification-receipts": receiptsDir,
        "scenario-id": "packaged-macos-arm64-reference",
        "source-commit-sha": COMMIT,
        "stage-root": value.stageRoot,
        target: value.target,
      },
      {
        executionAppRootFn: () => value.executionAppRoot,
        platform: "darwin",
        runFn,
        runQuietFn,
      },
    );
    const receiptJson = JSON.parse(
      readFileSync(join(receiptsDir, "packaged-macos-arm64-reference.receipt.json"), "utf8"),
    );
    expect(receiptJson).toMatchObject({
      scenarioId: "packaged-macos-arm64-reference",
      commitSha: COMMIT,
      platform: "macos-arm64",
      testStatus: "passed",
      provenance: "real-model",
    });
    const artifact = readFileSync(join(receiptsDir, "packaged-macos-arm64-reference.artifact"));
    expect(JSON.parse(artifact.toString("utf8"))).toMatchObject({ result: "passed" });
  });

  it("writes nothing when --qualification-receipts is not set", () => {
    const value = fixture();
    const receiptsDir = root();
    qualifyMacosRuntimeRelease(
      {
        "execution-app-root": "/Applications/KeikoQualification-fixture.app",
        "source-commit-sha": COMMIT,
        "stage-root": value.stageRoot,
        target: value.target,
      },
      {
        executionAppRootFn: () => value.executionAppRoot,
        platform: "darwin",
        runFn: vi.fn(qualificationResponse),
        runQuietFn: vi.fn(),
      },
    );
    // No throw and no --scenario-id required: the bridge is opt-in.
    expect(readdirSync(receiptsDir)).toEqual([]);
  });

  it("requires --scenario-id when writing qualification evidence", () => {
    const receiptsDir = root();
    const value = fixture();
    expect(() =>
      qualifyMacosRuntimeRelease(
        {
          "execution-app-root": "/Applications/KeikoQualification-fixture.app",
          "qualification-receipts": receiptsDir,
          "source-commit-sha": COMMIT,
          "stage-root": value.stageRoot,
          target: value.target,
        },
        {
          executionAppRootFn: () => value.executionAppRoot,
          platform: "darwin",
          runFn: vi.fn(qualificationResponse),
          runQuietFn: vi.fn(),
        },
      ),
    ).toThrow("--scenario-id is required");
  });

  it("closes command execution on status, stderr, and spawn failures", () => {
    const success = vi.fn(() => ({ status: 0, stdout: "active\n", stderr: "" }));
    expect(runQualificationCommand("/bin/tool", ["--status"], "tool", success)).toBe("active");
    expect(() =>
      runQualificationCommand("/bin/tool", [], "tool", () => ({
        status: 0,
        stdout: "",
        stderr: "unexpected",
      })),
    ).toThrow("tool failed");
    expect(() =>
      runQuietQualificationCommand("/bin/tool", [], "tool", () => ({
        error: new Error("spawn"),
        status: null,
      })),
    ).toThrow("tool failed");
  });
});
