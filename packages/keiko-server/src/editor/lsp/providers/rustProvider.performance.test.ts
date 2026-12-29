// #2279 audit finding (medium, epic-wide pattern from #2275/#2277/#2278): the rust-analyzer
// provider had no dedicated performance-evidence coverage for cargo metadata/index cold start,
// warm-operation reuse, large-crate handling, and disposal, despite the issue's Expected
// Verification explicitly requiring it. Mirrors goProvider.performance.test.ts,
// javaProvider.performance.test.ts, and shellProvider.performance.test.ts. This is a hermetic,
// in-process measurement (no real rust-analyzer, no cargo, no network): it proves the mechanism —
// one warm pooled process reused across ops, bounded latency, a large generated crate source
// served without hanging or respawning, and a graceful shutdown/exit sequence on disposal — rather
// than asserting tight wall-clock budgets, which would flake under CI load for no product reason.
// Browser-measured wall-clock budgets (cold start, memory growth) are the release-evidence
// harness's job (tests/e2e/editor-performance.spec.ts); that harness is generic across languages.
// prepareSpawn is overridden (like the Java performance test) because RUST_PROVIDER_SPEC.prepareSpawn
// is prepareRustSpawn, an egress-isolation wrapper via planIsolatedRun/bwrap that would otherwise
// throw "Rust LSP egress isolation unavailable" for every operation in this hermetic environment.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LanguageServiceRequest, WorkspaceInfo } from "@oscharko-dev/keiko-contracts";
import type { CommandRule } from "@oscharko-dev/keiko-tools";
import type { LspSpawnFn } from "../lspNodeAdapter.js";
import { createFakeLspProcess } from "../testing/fakeLspProcess.js";
import {
  diagnosticClock,
  EXPECTED_DIAGNOSTIC_LATENCY,
  providerConformanceCapabilities,
  providerConformanceResults,
} from "../testing/providerConformanceFixture.js";
import {
  listHostLspHealthSnapshotsForRoot,
  runHostLanguageOperation,
  shutdownHostLspPool,
} from "../hostLanguageOperation.js";

let binDir = "";
let root = "";
let libRsPath = "";

beforeEach(() => {
  binDir = mkdtempSync(join(tmpdir(), "keiko-rust-perf-bin-"));
  root = mkdtempSync(join(tmpdir(), "keiko-rust-perf-ws-"));
  libRsPath = join(root, "lib.rs");
  for (const name of ["cargo", "rust-analyzer", "rustc", "rustfmt"]) {
    writeFileSync(join(binDir, name), "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(join(binDir, name), 0o755);
  }
  writeFileSync(join(root, "Cargo.toml"), "[package]\nname='app'\nversion='0.1.0'\n", "utf8");
  writeFileSync(libRsPath, "pub fn value() -> u8 { 1 }\n", "utf8");
});

afterEach(async () => {
  await shutdownHostLspPool();
  rmSync(binDir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

function workspaceInfo(): WorkspaceInfo {
  return {
    root,
    selectedRoot: root,
    name: undefined,
    version: undefined,
    testFramework: "unknown",
    sourceDirs: [],
    testDirs: [],
    languages: ["rust"],
    ignoreLines: [],
  };
}

function diagnosticsRequest(text: string): LanguageServiceRequest {
  return {
    operation: "diagnostics",
    root,
    document: { path: "lib.rs", languageId: "rust", text },
  };
}

function hoverRequest(text: string): LanguageServiceRequest {
  return {
    operation: "hover",
    root,
    document: { path: "lib.rs", languageId: "rust", text },
    position: { line: 0, character: 5 },
  };
}

function countingSpawn(onMessage?: (method: string) => void): {
  spawn: LspSpawnFn;
  spawnCount: () => number;
  controllers: () => readonly ReturnType<typeof createFakeLspProcess>[];
} {
  let count = 0;
  const controllers: ReturnType<typeof createFakeLspProcess>[] = [];
  const spawn: LspSpawnFn = () => {
    count += 1;
    const controller = createFakeLspProcess({
      onMessage,
      initializeResult: providerConformanceCapabilities(true),
      results: providerConformanceResults(libRsPath, true),
    });
    controllers.push(controller);
    return controller.handle;
  };
  return {
    spawn,
    spawnCount: (): number => count,
    controllers: (): readonly ReturnType<typeof createFakeLspProcess>[] => controllers,
  };
}

function runOp(
  request: LanguageServiceRequest,
  spawn: LspSpawnFn,
  now?: () => number,
): ReturnType<typeof runHostLanguageOperation> {
  const rules: readonly CommandRule[] = [
    { executable: "cargo" },
    { executable: "rust-analyzer" },
    { executable: "rustc" },
    { executable: "rustfmt" },
  ];
  return runHostLanguageOperation(request, {
    workspace: workspaceInfo(),
    processEnv: { PATH: binDir },
    commandRules: rules,
    overlayAbsolutePath: libRsPath,
    signal: new AbortController().signal,
    spawn,
    prepareSpawn: (input) => ({ ...input, executable: "/usr/bin/true" }),
    now,
    activationAuthorized: true,
    activationStillAuthorized: (): boolean => true,
    protocolConfiguration: { revision: 1, settings: {}, initializationOptions: {} },
  });
}

function largeRustSource(functionCount: number): string {
  const lines: string[] = [];
  for (let index = 0; index < functionCount; index += 1) {
    lines.push(`pub fn generated_fn_${String(index)}() -> u32 { ${String(index)} }`);
  }
  return `${lines.join("\n")}\n`;
}

describe("rust-analyzer provider performance evidence (#2279)", () => {
  it("cargo metadata/index cold start: the first Rust operation spawns rust-analyzer exactly once and completes", async () => {
    const { spawn, spawnCount } = countingSpawn();
    const startedAtMs = performance.now();

    const outcome = await runOp(diagnosticsRequest("pub fn value() -> u8 { 1 }\n"), spawn);

    const elapsedMs = performance.now() - startedAtMs;
    expect(outcome).toMatchObject({ kind: "diagnostics" });
    expect(spawnCount()).toBe(1);
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it("warm operations: repeated ops reuse the pooled process without leaking in-flight requests", async () => {
    const { spawn, spawnCount } = countingSpawn();
    const text = "pub fn value() -> u8 { 1 }\n";

    await runOp(diagnosticsRequest(text), spawn);
    await runOp(hoverRequest(text), spawn);
    await runOp(diagnosticsRequest(text), spawn);

    expect(spawnCount()).toBe(1);
    const [snapshot] = listHostLspHealthSnapshotsForRoot(root);
    expect(snapshot?.requestCount).toBe(3);
    expect(snapshot?.successCount).toBe(3);
    expect(snapshot?.pendingRequestCount).toBe(0);
  });

  it("index latency: the health-snapshot latency histogram records bounded warm latency", async () => {
    const clock = diagnosticClock();
    const { spawn } = countingSpawn(clock.onMessage);
    const text = "pub fn value() -> u8 { 1 }\n";
    await runOp(diagnosticsRequest(text), spawn, clock.now);

    await runOp(diagnosticsRequest(text), spawn, clock.now);

    const [snapshot] = listHostLspHealthSnapshotsForRoot(root);
    expect(snapshot?.latency).toEqual(EXPECTED_DIAGNOSTIC_LATENCY);
  });

  it("large crates: a large generated Rust source file completes on the warm process without respawning", async () => {
    const { spawn, spawnCount } = countingSpawn();
    await runOp(diagnosticsRequest("pub fn value() -> u8 { 1 }\n"), spawn);
    const large = largeRustSource(20_000);
    expect(Buffer.byteLength(large, "utf8")).toBeGreaterThan(500_000);

    const outcome = await runOp(diagnosticsRequest(large), spawn);

    expect(outcome).toMatchObject({ kind: "diagnostics" });
    expect(outcome).not.toMatchObject({ kind: "error" });
    expect(spawnCount()).toBe(1);
  });

  it("disposal: shutdown gracefully sequences shutdown/exit and a later op spawns a fresh process", async () => {
    const { spawn, spawnCount, controllers } = countingSpawn();
    await runOp(diagnosticsRequest("pub fn value() -> u8 { 1 }\n"), spawn);
    const [firstController] = controllers();

    await shutdownHostLspPool();

    expect(firstController?.receivedMethods()).toContain("shutdown");
    expect(firstController?.receivedMethods()).toContain("exit");
    expect(firstController?.exitEmitted()).toBe(true);
    // Immediate-child exit is not descendant proof. Disposal force-reaps the bounded tree while the
    // generation handle is live, then releases runtime state only after that proof and root exit.
    expect(firstController?.killed()).toContain("SIGKILL");
    expect(listHostLspHealthSnapshotsForRoot(root)).toHaveLength(0);

    await runOp(diagnosticsRequest("pub fn value() -> u8 { 1 }\n"), spawn);
    expect(spawnCount()).toBe(2);
  });
});
