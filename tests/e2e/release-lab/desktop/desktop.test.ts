import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  ACTIVITY_LOG_DIRECTORY_NAME,
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  activityLogSegmentFileName,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { nullSecurityLogSink } from "@oscharko-dev/keiko-security";
import { protectWindowsOwnerPrivateFile } from "@oscharko-dev/keiko-security/windows-owner-private";
import { describe, expect, it, vi } from "vitest";
// Load the drivers with the suite. A first import inside a case would count against its time limit.
import "../../../../scripts/testing/release-lab/desktop/custody.mjs";
import "../../../../scripts/testing/release-lab/desktop/installed-desktop.mjs";
import {
  assertAnalyzer,
  assertBudgetRefusal,
  assertHeldReportWorker,
  assertHistoricalReplay,
  assertPendingExport,
  assertTransientExport,
  assertHistory,
  assertOwners,
  assertRestored,
  assertScopedLayout,
  assertShell,
  mustReject,
  sizedTransport,
} from "../../../../scripts/testing/release-lab/desktop/proof.mjs";

const groundedEvidencePath = "../../../../scripts/testing/release-lab/chat/grounded-evidence.mjs";
const groundedEvidence: unknown = await import(groundedEvidencePath);

it("LAB-0432 distinguishes the exhausted grant from two completed synthesis attempts", async () => {
  const exhausted = {
    physicalCalls: 2,
    logicalCalls: 2,
    completedCalls: 1,
    ledgerRequests: 1,
    repair: "skipped-budget",
    citations: 0,
  };
  const { assertGroundedLogicalSynthesisCeiling, rejectGroundedLogicalSynthesisCeiling } =
    groundedEvidence as {
      assertGroundedLogicalSynthesisCeiling: (receipt: typeof exhausted) => void;
      rejectGroundedLogicalSynthesisCeiling: (receipt: typeof exhausted) => Promise<void>;
    };
  assertGroundedLogicalSynthesisCeiling(exhausted);
  const repaired = {
    ...exhausted,
    completedCalls: 2,
    ledgerRequests: 2,
    repair: "applied",
    citations: 1,
  };
  await expect(rejectGroundedLogicalSynthesisCeiling(repaired)).resolves.toBeUndefined();
  await expect(rejectGroundedLogicalSynthesisCeiling(exhausted)).rejects.toThrow(
    "grounded-ceiling-healthy-repair",
  );
  for (const rejected of [
    { ...exhausted, physicalCalls: 3 },
    { ...exhausted, logicalCalls: 1 },
  ]) {
    expect(() => {
      assertGroundedLogicalSynthesisCeiling(rejected);
    }).toThrow("grounded-ceiling-attempt-counts");
  }
  for (const rejected of [
    { ...exhausted, ledgerRequests: 2 },
    { ...exhausted, repair: "not-needed" },
    { ...exhausted, citations: 1 },
  ]) {
    expect(() => {
      assertGroundedLogicalSynthesisCeiling(rejected);
    }).toThrow("grounded-ceiling-refusal");
  }
});

it("LAB-0432 binds the returned correlation when the original request omits its header", () => {
  const { assertGroundedLogicalSynthesisResponse } = groundedEvidence as {
    assertGroundedLogicalSynthesisResponse: (
      status: number,
      requestId: string | null,
      responseId: string | null,
    ) => void;
  };
  const correlation = "grounded-ceiling-response";
  assertGroundedLogicalSynthesisResponse(200, null, correlation);
  assertGroundedLogicalSynthesisResponse(200, correlation, correlation);
  expect(() => {
    assertGroundedLogicalSynthesisResponse(200, "different-grounded-request", correlation);
  }).toThrow("grounded-ceiling-response");
  expect(() => {
    assertGroundedLogicalSynthesisResponse(200, null, ACTIVITY_LOG_UNKNOWN_CORRELATION_ID);
  }).toThrow("grounded-ceiling-response");
});

const synthesisUiStages = ["answer-warning", "evidence-disclosure", "visible-citation"];

it.each(synthesisUiStages)("LAB-0432 preserves both closed arm outcomes at %s", (stage) => {
  const { assertGroundedLogicalSynthesisTrials } = groundedEvidence as {
    assertGroundedLogicalSynthesisTrials: (trials: readonly object[]) => void;
  };
  const privateText = "synthetic private answer from /fixture/private";
  const trials = [
    {
      result: { status: "rejected", reason: new Error(privateText) },
      evidence: { arm: "healthy", stage, physicalCalls: 2, raw: privateText },
    },
    {
      result: { status: "fulfilled", value: privateText },
      evidence: {
        arm: "ceiling",
        stage: "cleanup",
        physicalCalls: 2,
        observed: { completedCalls: 1, ledgerRequests: 1, raw: privateText },
      },
    },
  ];
  let observed: unknown;
  try {
    assertGroundedLogicalSynthesisTrials(trials);
  } catch (error) {
    observed = error;
  }
  const projected = [
    {
      arm: "healthy",
      stage,
      physicalCalls: 2,
      status: "failed",
      code: "case-exception",
    },
    {
      arm: "ceiling",
      stage: "cleanup",
      physicalCalls: 2,
      completedCalls: 1,
      ledgerRequests: 1,
      status: "passed",
    },
  ];
  expect(observed).toMatchObject({
    message: "case-exception",
    cause: { message: JSON.stringify(projected) },
  });
  expect(observed).not.toHaveProperty("stack");
  expect(observed).not.toHaveProperty("cause.stack");
});

describe("installed desktop release lab", () => {
  it("rejects a second boot alert even if the workspace also mounted", () => {
    const restored = { workspace: true, alert: false, theme: "dark", expectedTheme: "dark" };
    expect(() => {
      assertRestored(restored);
    }).not.toThrow();
    expect(() => {
      assertRestored({ ...restored, alert: true });
    }).toThrow("desktop-boot-not-restored");
    expect(() => {
      assertRestored({ ...restored, workspace: false });
    }).toThrow("desktop-boot-not-restored");
    expect(() => {
      assertRestored({ ...restored, theme: "light" });
    }).toThrow("desktop-theme");
  });

  it("refuses a stale worker chunk under a current shell with the right number of scripts", () => {
    const current = { html: "new", chunks: ["one", "two"] };
    expect(() => {
      assertShell(current, { ...current, controlled: true });
    }).not.toThrow();
    expect(() => {
      assertShell(current, { ...current, controlled: true, chunks: ["one", "old"] });
    }).toThrow("desktop-stale-chunk");
    expect(() => {
      assertShell(current, { ...current, controlled: false });
    }).toThrow("desktop-stale-html");
    expect(() => {
      assertShell(current, { ...current, controlled: true, html: "old" });
    }).toThrow("desktop-stale-html");
    expect(() => {
      assertShell({ ...current, chunks: [] }, { ...current, controlled: true, chunks: [] });
    }).toThrow("desktop-stale-chunk");
  });

  it("rejects foreign chat and repository references or shifted geometry under the same window ids", () => {
    const chat = { id: "chat", x: 14, cfg: { chatId: "A" } };
    const files = { id: "files", x: 42, cfg: { root: "A" } };
    const layout = [chat, files];
    expect(() => {
      assertScopedLayout(layout, layout);
    }).not.toThrow();
    for (const other of [
      [{ ...chat, cfg: { chatId: "B" } }, files],
      [chat, { ...files, cfg: { root: "B" } }],
      [chat, { ...files, x: 19 }],
      [],
    ])
      expect(() => {
        assertScopedLayout(layout, other);
      }).toThrow("desktop-layout-changed");
  });

  it("does not accept an unrelated analyzer failure or an empty projection", () => {
    const result = {
      status: 0,
      stdout: JSON.stringify({ analyzerVersion: "1.6.0", reportDigest: "digest" }),
    };
    expect(() => assertAnalyzer(result, "1.6.0", "digest")).toThrow("desktop-report-evidence");
    expect(() => assertAnalyzer({ ...result, status: 1 }, "1.6.0", "digest")).toThrow(
      "desktop-analyzer-unavailable",
    );
  });

  it("requires the earlier report to retain its producer and distinct registry during replay", () => {
    const old = {
      sourceArtifactDigest: "a".repeat(64),
      incident: {
        defectFingerprint: "causal-failure",
        build: {
          productVersion: "1.5.18",
          registryVersion: 1,
          schemaDigest: "b".repeat(64),
          catalogDigest: "c".repeat(64),
        },
      },
    };
    const current = structuredClone(old);
    current.incident.build.productVersion = "1.6.0";
    current.incident.build.catalogDigest = "d".repeat(64);
    expect(() => {
      assertHistoricalReplay(old, old, current, "1.5.18", "1.6.0");
    }).not.toThrow();
    expect(() => {
      assertHistoricalReplay(old, current, current, "1.5.18", "1.6.0");
    }).toThrow("desktop-historical-digest");
    current.incident.build.catalogDigest = old.incident.build.catalogDigest;
    expect(() => {
      assertHistoricalReplay(old, old, current, "1.5.18", "1.6.0");
    }).toThrow("desktop-historical-registry");
    expect(() => {
      assertHistoricalReplay(old, old, current, "1.6.0", "1.6.0");
    }).toThrow("desktop-historical-producer");
  });

  it("detects one replaced, moved or missing reservation even if all other slots survive", () => {
    const saved = ["first", "second", "spare"];
    expect(() => {
      assertOwners(saved, [...saved]);
    }).not.toThrow();
    for (const observed of [
      ["first", "second", "new"],
      ["first", "spare", "second"],
      ["first", undefined, "spare"],
      ["first", "second"],
    ])
      expect(() => {
        assertOwners(saved, observed);
      }).toThrow("desktop-reservation-lost");
    for (const invalid of [[], ["a", "a"], [""]])
      expect(() => {
        assertOwners(invalid, invalid);
      }).toThrow("desktop-reservation-lost");
  });

  it("rejects serial exports and terminals from a different report or attempt", () => {
    const attempt = { scope: "support.report", correlationId: "cli" };
    const selected = { supportId: "selected", digest: "report" };
    const start = {
      correlationId: "cli",
      op: "support.report.started",
      extra: { surface: "export" },
    };
    const terminal = {
      correlationId: "cli",
      op: "support.report.completed",
      extra: {
        surface: "export",
        selectedCorrelationId: "selected",
        reportDigest: "report",
        retentionDisposition: "transient",
      },
    };
    expect(() => {
      assertPendingExport([start], attempt);
    }).not.toThrow();
    expect(() => {
      assertPendingExport([], attempt);
    }).toThrow("desktop-export-start");
    expect(() => {
      assertPendingExport([{ ...start, extra: { surface: "analyze" } }], attempt);
    }).toThrow("desktop-export-start");
    const unknown = ACTIVITY_LOG_UNKNOWN_CORRELATION_ID;
    expect(() => {
      assertPendingExport([{ ...start, correlationId: unknown }], {
        ...attempt,
        correlationId: unknown,
      });
    }).toThrow("desktop-export-start");
    const completed = [start, terminal];
    expect(() => {
      assertPendingExport(completed, attempt);
    }).toThrow("desktop-serial-exports");
    expect(() => {
      assertTransientExport(completed, attempt, selected);
    }).not.toThrow();
    for (const wrong of [
      { ...terminal, correlationId: "other" },
      { ...terminal, op: "support.report.failed" },
      { ...terminal, extra: { ...terminal.extra, reportDigest: "other" } },
      { ...terminal, extra: { ...terminal.extra, selectedCorrelationId: "other" } },
      { ...terminal, extra: { ...terminal.extra, retentionDisposition: "stored" } },
    ])
      expect(() => {
        assertTransientExport([start, wrong], attempt, selected);
      }).toThrow("desktop-export-terminal");
  });

  it("requires a real held report worker and rejects an already exited thread", () => {
    expect(() => {
      assertHeldReportWorker(4, undefined);
    }).not.toThrow();
    for (const [held, exited] of [
      [undefined, undefined],
      [0, undefined],
      [4, 4],
    ] as const) {
      expect(() => {
        assertHeldReportWorker(held, exited);
      }).toThrow("desktop-report-worker-not-held");
    }
  });

  it("rejects duplicated pending turns and checkpoints bound to the wrong revision", () => {
    const saved = {
      revision: 1,
      checkpoint: { record: { conversationCoverage: { historyRevision: 1 } } },
      messages: ["one", "two"],
      pending: ["pending"],
    };
    expect(() => {
      assertHistory(saved, { ...saved });
    }).not.toThrow();
    for (const corrupted of [
      { ...saved, revision: 2 },
      { ...saved, pending: ["pending", "pending"] },
      { ...saved, pending: [] },
    ]) {
      expect(() => {
        assertHistory(saved, corrupted);
      }).toThrow("desktop-history-changed");
      expect(() => {
        assertHistory(corrupted, corrupted);
      }).toThrow("desktop-history-changed");
    }
  });

  it("requires the provider failure and the same report-local identity in the browser and CLI", () => {
    const lines = [
      { op: "server.diagnostic.failure", extra: { code: "GATEWAY_PROVIDER_ERROR" } },
      { op: "client.diagnostic", extra: { clientKind: "sse-error" } },
    ];
    const timeline = { correlationId: "id000001", lines };
    const source = {
      kind: "keiko.support.report-analysis",
      reportDigest: "expected",
      analyzerVersion: "1.6.0",
      incident: {
        op: "server.diagnostic.failure",
        frameCount: 1,
        correlation: { rootCorrelationId: "id000001", childCorrelationIds: [] },
      },
      analysis: {
        evidence: { supportedLineCount: 2, unsupportedLineCount: 0 },
        timelines: [timeline, { correlationId: ACTIVITY_LOG_UNKNOWN_CORRELATION_ID, lines: [] }],
      },
    };
    const read = (): unknown =>
      assertAnalyzer({ status: 0, stdout: JSON.stringify(source) }, "1.6.0", "expected");
    expect(read()).toEqual(source);
    for (const delta of [{ analyzerVersion: "1.5.9" }, { reportDigest: "other" }]) {
      const stdout = JSON.stringify({ ...source, ...delta });
      expect(() => assertAnalyzer({ status: 0, stdout }, "1.6.0", "expected")).toThrow(
        "desktop-wrong-analyzer",
      );
    }
    source.analysis.evidence.unsupportedLineCount = 1;
    expect(read).toThrow("desktop-report-evidence");
    source.analysis.evidence.unsupportedLineCount = 0;
    const [server] = lines.splice(0, 1);
    expect(read).toThrow("desktop-missing-server-failure");
    if (server) lines.unshift(server);
    timeline.correlationId = "local-id";
    expect(read).toThrow("desktop-report-ordinal");
    timeline.correlationId = "id000002";
    expect(read).toThrow("desktop-report-ordinal");
    timeline.correlationId = "id000001";
    lines.pop();
    expect(read).toThrow("desktop-missing-browser-failure");
  });

  it("builds a 10 MiB gzip transport preserving the complete original report", () => {
    const canonical = Buffer.from('{"schemaVersion":1}\n');
    const transport = sizedTransport(canonical, 10 * 1024 * 1024);
    expect(transport.byteLength).toBe(10 * 1024 * 1024);
    expect(gunzipSync(transport)).toEqual(canonical);
  });

  it("adds one byte without invalidating the gzip stream or the report", () => {
    const canonical = Buffer.from('{"schemaVersion":1}\n');
    const transport = sizedTransport(canonical, 10 * 1024 * 1024 + 1);
    expect(transport.byteLength).toBe(10 * 1024 * 1024 + 1);
    const refusal = { status: 1, stderr: "keiko support: report-budget-exceeded\n", stdout: "" };
    expect(() => {
      assertBudgetRefusal(refusal);
    }).not.toThrow();
    expect(() => {
      assertBudgetRefusal({ ...refusal, stderr: "keiko support: corrupt-report" });
    }).toThrow("desktop-report-budget");
    expect(() => {
      assertBudgetRefusal({ ...refusal, status: 0 });
    }).toThrow("desktop-report-budget");
    expect(gunzipSync(transport)).toEqual(canonical);
  });

  it("fails closed on a missed control and on unrelated failures", async () => {
    await expect(mustReject("expected", () => undefined)).rejects.toThrow(
      "desktop-control-undetected",
    );
    await expect(
      mustReject("expected", () => {
        throw new Error("deadline");
      }),
    ).rejects.toThrow("deadline");
    await expect(
      mustReject("expected", () => {
        throw new Error("expected");
      }),
    ).resolves.toBeUndefined();
  });
});
it("keeps actionable lifecycle failure classes and drops command output", async () => {
  const { lifecycleDisposition } =
    (await import("../../../../scripts/testing/release-lab/desktop/custody.mjs")) as unknown as {
      lifecycleDisposition: (result: { status: number; stderr: string; stdout?: string }) => {
        diagnostic: string;
        output?: string;
      };
    };
  const failed = { status: 1, stderr: "UI did not become healthy (process-exited) /private/area" };
  expect(lifecycleDisposition(failed)).toEqual({
    status: 1,
    signal: null,
    spawnError: null,
    diagnostic: "bff-before-health",
  });
  expect(
    lifecycleDisposition({ ...failed, stderr: "Error: desktop-lifecycle-process-query" })
      .diagnostic,
  ).toBe("process-query");
  expect(
    lifecycleDisposition({
      ...failed,
      stderr: "keiko: UI lifecycle operation failed (ERR_SQLITE_ERROR); tracking retained.",
    }).diagnostic,
  ).toBe("lifecycle-database");
  expect(lifecycleDisposition({ ...failed, stderr: "unclassified /private/area" }).diagnostic).toBe(
    "unclassified",
  );
  const identityRefusal = lifecycleDisposition({
    ...failed,
    stderr:
      "keiko start: health did not confirm the tracked launch identity; ownership is retained.",
    stdout: "Keiko UI already running on http://127.0.0.1:1983",
  });
  expect(identityRefusal).toEqual({
    status: 1,
    signal: null,
    spawnError: null,
    diagnostic: "tracked-identity-unconfirmed",
    output: "kept-tracked-ui",
  });
});

it("projects real-format Stop decisions only for one verified command and correlation", async () => {
  const { lifecycleFailureActivity } =
    (await import("../../../../scripts/testing/release-lab/desktop/custody.mjs")) as unknown as {
      lifecycleFailureActivity: (
        fixture: { state: string },
        verified: Map<string, { pid: number; kind: string }>,
        action: string,
        pid: number,
      ) => unknown;
    };
  const state = mkdtempSync(join(realpathSync(tmpdir()), "keiko-desktop-diagnostic-"));
  const pid = 4242;
  const instanceId = "0a1b2c3d";
  const verified = new Map([["fixture-command", { pid, kind: "stop" }]]);
  try {
    if (process.platform === "win32") {
      protectWindowsOwnerPrivateFile(state, {
        securityLogSink: nullSecurityLogSink(),
        inheritToChildren: true,
      });
    }
    const logs = join(state, ACTIVITY_LOG_DIRECTORY_NAME);
    mkdirSync(logs, { mode: 0o700 });
    const file = activityLogSegmentFileName(
      { startMs: 1800000000000, pid, instanceId, index: 1 },
      "sealed",
    );
    const base = {
      pid,
      instanceId,
      correlationId: "fixture-stop-correlation",
      private: "fixture-private-value",
    };
    const request = {
      ...base,
      op: "cli.lifecycle.stop-request-failed",
      errorKind: "unsafe-target",
      failureKind: "unverified-pid",
    };
    const escalation = {
      ...base,
      op: "cli.lifecycle.stop-escalation-failed",
      errorKind: "unavailable",
      failureKind: "EPERM",
    };
    const write = (...rows: object[]): void => {
      writeFileSync(join(logs, file), rows.map((row) => JSON.stringify(row)).join("\n") + "\n", {
        mode: 0o600,
      });
    };
    const observe = (): unknown => lifecycleFailureActivity({ state }, verified, "stop", pid);
    write(request, escalation);
    expect(observe()).toEqual({
      state: "correlated",
      decisions: [
        { op: request.op, errorKind: request.errorKind, failureKind: request.failureKind },
        { op: escalation.op, errorKind: escalation.errorKind, failureKind: escalation.failureKind },
      ],
    });
    expect(lifecycleFailureActivity({ state }, verified, "start", pid)).toEqual({
      state: "actor-unavailable",
    });
    write(request, { ...escalation, correlationId: "unrelated-fixture-correlation" });
    expect(observe()).toEqual({ state: "correlation-ambiguous" });
    write(request, { ...escalation, instanceId: "f1b2c3d4" });
    expect(observe()).toEqual({ state: "unreadable" });
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

it("admits launcher registration only under its exact owning kernel identity", async () => {
  const { assertLifecycleActorParent } =
    (await import("../../../../scripts/testing/release-lab/desktop/custody.mjs")) as unknown as {
      assertLifecycleActorParent: (
        kind: string,
        current: { parentUniqueId: string; zombie: boolean },
        supervisor: { uniqueId: string; zombie: boolean },
        recorded: readonly { kind: string; uniqueId: string }[],
      ) => void;
    };
  const supervisor = { uniqueId: "12", zombie: false };
  const launch = { parentUniqueId: "12", zombie: false };
  const start = { kind: "headless", uniqueId: "38" };
  assertLifecycleActorParent("headless", launch, supervisor, []);
  assertLifecycleActorParent("ui", { ...launch, parentUniqueId: "38" }, supervisor, [start]);
  expect(() => {
    assertLifecycleActorParent("ui", { ...launch, parentUniqueId: "39" }, supervisor, [start]);
  }).toThrow("desktop-lifecycle-registration-refused");
  expect(() => {
    assertLifecycleActorParent("stop", launch, { ...supervisor, zombie: true }, [start]);
  }).toThrow("desktop-lifecycle-registration-refused");
});

it("drains browser connections before signaling the server and still stops each resource on failure", async () => {
  const { closeDesktopResources } =
    (await import("../../../../scripts/testing/release-lab/desktop/installed-desktop.mjs")) as unknown as {
      closeDesktopResources: (
        browser: { close: () => Promise<void> },
        server: { stop: () => Promise<void> },
        model: { stop: () => Promise<void> },
      ) => Promise<void>;
    };
  let browserClosed = (): void => {
    throw new Error("browser close was never observed");
  };
  const browser = new Promise<void>((resolve) => {
    browserClosed = resolve;
  });
  const serverError = new Error("installed server stopped unexpectedly");
  const server = vi.fn(() => Promise.reject(serverError));
  const model = vi.fn(() => {
    expect(server).toHaveBeenCalledOnce();
    return Promise.resolve();
  });
  const disposal = closeDesktopResources(
    { close: () => browser },
    { stop: server },
    {
      stop: model,
    },
  );
  expect(server).not.toHaveBeenCalled();
  expect(model).not.toHaveBeenCalled();
  browserClosed();
  await expect(disposal).rejects.toMatchObject({ cause: { errors: [serverError] } });
  expect(model).toHaveBeenCalledOnce();
});

it("accepts only a complete kernel observation of the owned desktop before native spawn", async () => {
  const root = { pid: 41, parentUniqueId: "3800", uniqueId: "4100", zombie: false };
  const parent = { ...root, pid: 38, parentUniqueId: "1", uniqueId: "3800" };
  const child = { ...root, pid: 43, parentUniqueId: "4100", uniqueId: "4300" };
  const table = { records: [root, parent], unidentifiedCount: 0, lateCount: 0 };
  const { privateBeforeSpawnProcess } =
    (await import("../../../../scripts/testing/release-lab/desktop/installed-desktop.mjs")) as unknown as {
      privateBeforeSpawnProcess: (observed: typeof table, pid: number, parentPid: number) => string;
    };
  expect(privateBeforeSpawnProcess(table, 41, 38)).toBe(root.uniqueId);
  expect(() => privateBeforeSpawnProcess({ ...table, unidentifiedCount: 1 }, 41, 38)).toThrow(
    "workbench-recovery-process-observation",
  );
  expect(() =>
    privateBeforeSpawnProcess(
      { ...table, records: [{ ...root, parentUniqueId: "1000" }, parent] },
      41,
      38,
    ),
  ).toThrow("workbench-recovery-process-identity");
  expect(() =>
    privateBeforeSpawnProcess({ ...table, records: [...table.records, child] }, 41, 38),
  ).toThrow("workbench-recovery-runtime-descendants");
});

it("keeps terminal Voice readiness failures and excess retries out of the suspension proof", () => {
  const refused = { status: 400, code: "CONVERSATION_MODEL_NOT_READY", correlated: true };
  const suspended = {
    terminalNotice: false,
    refusalAttempts: 3,
    readinessRefusals: 3,
    retryOffered: true,
    discardOffered: true,
  };
  const { assertVoiceReadinessResponse, assertVoiceReadinessSuspension } = groundedEvidence as {
    assertVoiceReadinessResponse: (reply: typeof refused) => void;
    assertVoiceReadinessSuspension: (evidence: typeof suspended) => void;
  };
  assertVoiceReadinessResponse(refused);
  assertVoiceReadinessSuspension(suspended);
  expect(() => {
    assertVoiceReadinessResponse({ ...refused, status: 200 });
  }).toThrow("voice-readiness-refusal-http");
  expect(() => {
    assertVoiceReadinessResponse({ ...refused, correlated: false });
  }).toThrow("voice-readiness-refusal-http");
  expect(() => {
    assertVoiceReadinessSuspension({
      terminalNotice: true,
      refusalAttempts: 1,
      readinessRefusals: 1,
      retryOffered: false,
      discardOffered: false,
    });
  }).toThrow("voice-readiness-terminal-before-suspension");
  expect(() => {
    assertVoiceReadinessSuspension({ ...suspended, refusalAttempts: 4, readinessRefusals: 4 });
  }).toThrow("voice-readiness-attempt-bound");
  expect(() => {
    assertVoiceReadinessSuspension({ ...suspended, discardOffered: false });
  }).toThrow("voice-readiness-recovery-missing");
});

interface VoiceTestRequest {
  method(): string;
  url(): string;
  headers(): Record<string, string>;
  postDataJSON(): object;
  failure(): null;
}

interface VoiceTestRoute {
  request(): VoiceTestRequest;
  abort(): Promise<void>;
  continue(): Promise<void>;
  fallback(): Promise<void>;
}

interface VoiceTestReply {
  request(): VoiceTestRequest;
  status(): number;
  headers(): Record<string, string>;
}

const voiceTestOrigin = "http://127.0.0.1";
const voiceTestTarget = {
  content: "synthetic spoken content",
  chatId: "voice-fixture-chat",
  modelId: "voice-fixture-model",
  projectPath: "/synthetic/voice-fixture",
  expectedGroundingScopeIdentity: "gsi-v1:" + "a".repeat(64),
};

function voiceRouteHarness(): {
  page: {
    route: (
      _match: (url: URL) => boolean,
      accept: (route: VoiceTestRoute) => Promise<void>,
    ) => Promise<void>;
    unroute: () => Promise<void>;
    on: (event: "response", listener: (response: VoiceTestReply) => void) => void;
    off: () => void;
  };
  post: (name: string, fields?: object) => { request: VoiceTestRequest; settled: Promise<void> };
  refuse: (request: VoiceTestRequest) => void;
  forwarded: string[];
  aborted: string[];
} {
  let handler: ((route: VoiceTestRoute) => Promise<void>) | undefined;
  let receive: ((reply: VoiceTestReply) => void) | undefined;
  const forwarded: string[] = [];
  const aborted: string[] = [];
  const correlation = { "x-keiko-correlation-id": "same-voice-delivery" };
  return {
    page: {
      route(_match, accept): Promise<void> {
        handler = accept;
        return Promise.resolve();
      },
      unroute(): Promise<void> {
        handler = undefined;
        return Promise.resolve();
      },
      on(_event, listener): void {
        receive = listener;
      },
      off(): void {
        receive = undefined;
      },
    },
    post(name, fields = {}): { request: VoiceTestRequest; settled: Promise<void> } {
      if (!handler) throw new Error("Missing Voice POST handler");
      const request = {
        method: (): string => "POST",
        url: (): string => voiceTestOrigin + "/api/desktop/chat",
        headers: (): Record<string, string> => correlation,
        postDataJSON: (): object => ({
          ...voiceTestTarget,
          clientTurnId: "same-spoken-turn",
          ...fields,
        }),
        failure: (): null => null,
      };
      const settled = handler({
        request: () => request,
        abort(): Promise<void> {
          aborted.push(name);
          return Promise.resolve();
        },
        continue(): Promise<void> {
          forwarded.push(name);
          return Promise.resolve();
        },
        fallback(): Promise<void> {
          return Promise.reject(new Error("Unexpected fallthrough for a Voice POST"));
        },
      });
      return { request, settled };
    },
    refuse(request): void {
      receive?.({ request: () => request, status: () => 400, headers: () => correlation });
    },
    forwarded,
    aborted,
  };
}

async function observeVoiceRouteHarness(harness: ReturnType<typeof voiceRouteHarness>): Promise<{
  attempts(): number;
  foreignAttempts(): number;
  prematureAttempts(): number;
  release(deactivate: boolean): void;
  watchRecovery(witness: () => Promise<boolean>): void;
  close(): Promise<void>;
}> {
  const { observeBufferedVoice } = groundedEvidence as {
    observeBufferedVoice: (
      page: typeof harness.page,
      origin: string,
      expected: typeof voiceTestTarget,
    ) => ReturnType<typeof observeVoiceRouteHarness>;
  };
  return observeBufferedVoice(harness.page, voiceTestOrigin, voiceTestTarget);
}

it("keeps foreign and premature Voice POSTs away from the held original admission", async () => {
  const harness = voiceRouteHarness();
  const wire = await observeVoiceRouteHarness(harness);
  const initial = harness.post("original");
  const duplicate = harness.post("premature");
  const foreign = harness.post("foreign", { clientTurnId: "different-spoken-turn" });
  await Promise.all([duplicate.settled, foreign.settled]);

  expect(wire.attempts()).toBe(0);
  expect(wire.prematureAttempts()).toBe(1);
  expect(wire.foreignAttempts()).toBe(1);
  expect(() => {
    wire.release(true);
  }).toThrow("voice-readiness-foreign-attempt");
  await expect(wire.close()).rejects.toThrow("voice-readiness-foreign-attempt");
  await initial.settled;
  expect(harness.forwarded).toEqual([]);
  expect([...harness.aborted].sort()).toEqual(["foreign", "original", "premature"]);
});

type TestRetryClick = (event: { isTrusted: boolean; currentTarget: object }) => void;

function testRetryButton(): { button: object; click(trusted: boolean): void } {
  let onClick: TestRetryClick | undefined;
  const button = {
    addEventListener(_type: "click", listener: TestRetryClick, capture: boolean): void {
      expect(capture).toBe(true);
      onClick = listener;
    },
    removeEventListener(_type: "click", listener: TestRetryClick): void {
      expect(listener).toBe(onClick);
      onClick = undefined;
    },
  };
  return {
    button,
    click(trusted): void {
      if (!onClick) throw new Error("Missing Retry capture listener");
      onClick({ isTrusted: trusted, currentTarget: button });
    },
  };
}

it.each([
  { action: "rejects a fetch started before the trusted click", clickFirst: false, trusted: true },
  { action: "rejects a counterfeit click", clickFirst: true, trusted: false },
  { action: "admits a fetch started after the trusted click", clickFirst: true, trusted: true },
])("$action after three correlated Voice refusals", async ({ clickFirst, trusted }) => {
  const harness = voiceRouteHarness();
  const wire = await observeVoiceRouteHarness(harness);
  const browser = groundedEvidence as {
    observeVoiceRetryInBrowser: (options: { endpoint: string; refusedAttempts: number }) => void;
    watchVoiceRetryButton: (button: object) => boolean;
    voiceRetryFollowsTrustedClick: () => boolean;
    closeVoiceRetryObservation: () => void;
  };
  const retry = testRetryButton();
  const endpoint = voiceTestOrigin + "/api/desktop/chat";
  const nativeFetch = vi.fn().mockResolvedValue(new Response());
  vi.stubGlobal("location", { href: voiceTestOrigin });
  vi.stubGlobal("fetch", nativeFetch);
  browser.observeVoiceRetryInBrowser({ endpoint, refusedAttempts: 3 });
  const dispatch = (): Promise<Response> => globalThis.fetch(endpoint, { method: "POST" });
  try {
    for (const name of ["original", "second", "third"]) {
      await dispatch();
      const request = harness.post(name);
      if (name === "original") wire.release(true);
      await request.settled;
      harness.refuse(request.request);
    }
    expect(wire.attempts()).toBe(3);
    expect(browser.watchVoiceRetryButton(retry.button)).toBe(true);
    wire.watchRecovery(() => Promise.resolve(browser.voiceRetryFollowsTrustedClick()));
    if (clickFirst) retry.click(trusted);
    await dispatch();
    if (!clickFirst) retry.click(trusted);
    expect(nativeFetch).toHaveBeenLastCalledWith(endpoint, { method: "POST" });
    // Transport arrives last in every arm, including the fetch invoked before the click.
    await harness.post("follow-up").settled;
    const manual = clickFirst && trusted;
    if (manual) await wire.close();
    else await expect(wire.close()).rejects.toThrow("voice-readiness-premature-attempt");
    expect(wire.attempts()).toBe(manual ? 4 : 3);
    expect(harness.forwarded).toEqual(
      manual ? ["original", "second", "third", "follow-up"] : ["original", "second", "third"],
    );
    expect(harness.aborted).toEqual(manual ? [] : ["follow-up"]);
  } finally {
    browser.closeVoiceRetryObservation();
    const restored = globalThis.fetch;
    vi.unstubAllGlobals();
    expect(restored).toBe(nativeFetch);
  }
});

it("projects both Voice trial outcomes before retaining an error", () => {
  const { assertVoiceTrialOutcomes } = groundedEvidence as {
    assertVoiceTrialOutcomes: (
      trials: readonly {
        result: PromiseSettledResult<void>;
        evidence: Record<string, unknown>;
      }[],
    ) => void;
  };
  const untrusted = "spoken response at /private/voice-fixture";
  const reason = new Error(untrusted, { cause: new Error(untrusted) });
  let reported: unknown;
  try {
    assertVoiceTrialOutcomes([
      {
        result: { status: "rejected", reason },
        evidence: {
          arm: "refused",
          stage: "refusal",
          attempts: 1,
          transcript: untrusted,
          first: {
            status: 400,
            code: "CONVERSATION_MODEL_NOT_READY",
            correlated: true,
            payload: untrusted,
          },
        },
      },
      {
        result: { status: "fulfilled", value: undefined },
        evidence: { arm: "healthy", stage: "healthy-delivery", attempts: 1, assistant: untrusted },
      },
    ]);
  } catch (error) {
    reported = error;
  }
  if (!(reported instanceof Error) || !(reported.cause instanceof AggregateError)) {
    throw new Error("Missing projected Voice outcomes");
  }
  expect(reported.message).toBe("voice-readiness-observation");
  expect(reported.stack).toBeUndefined();
  expect(reported.cause.stack).toBeUndefined();
  const members: readonly unknown[] = reported.cause.errors;
  expect(members).toHaveLength(2);
  for (const member of members) {
    if (!(member instanceof Error)) throw new Error("Missing closed Voice outcome");
    expect(member.stack).toBeUndefined();
    expect(member.cause).toBeUndefined();
    expect(member.message).not.toContain(untrusted);
  }
  expect(members[0]).toHaveProperty("message", expect.stringContaining('"attempts":1'));
  expect(members[1]).toHaveProperty("message", expect.stringContaining('"status":"fulfilled"'));
});

it("keeps the clipboard context denied through the attempted copy and restores it on failure", async () => {
  const origin = "http://127.0.0.1:1983";
  const browserContextId = "clipboard-fixture";
  const cdp = {
    send: vi.fn().mockResolvedValue({ targetInfo: { browserContextId } }),
    detach: vi.fn().mockResolvedValue(undefined),
  };
  const context = {
    newCDPSession: vi.fn().mockResolvedValue(cdp),
    grantPermissions: vi.fn().mockResolvedValue(undefined),
  };
  const page = {
    context: (): typeof context => context,
    evaluate: vi.fn().mockResolvedValue(origin),
  };
  const { withClipboardWriteDenied } = groundedEvidence as {
    withClipboardWriteDenied: (
      target: typeof page,
      scope: string,
      action: () => Promise<never>,
    ) => Promise<never>;
  };
  const failure = new Error("clipboard exercise failed");
  const exercise = (): Promise<never> => {
    for (const allowWithoutSanitization of [false, true]) {
      expect(cdp.send).toHaveBeenCalledWith("Browser.setPermission", {
        browserContextId,
        origin,
        permission: { name: "clipboard-write", allowWithoutSanitization },
        setting: "denied",
      });
    }
    expect(cdp.send).not.toHaveBeenCalledWith("Browser.resetPermissions", { browserContextId });
    expect(cdp.detach).not.toHaveBeenCalled();
    expect(context.grantPermissions).not.toHaveBeenCalled();
    return Promise.reject(failure);
  };
  await expect(withClipboardWriteDenied(page, origin, exercise)).rejects.toBe(failure);
  expect(context.newCDPSession).toHaveBeenCalledExactlyOnceWith(page);
  expect(cdp.send).toHaveBeenLastCalledWith("Browser.resetPermissions", { browserContextId });
  expect(cdp.detach).toHaveBeenCalledExactlyOnceWith();
  expect(context.grantPermissions).toHaveBeenCalledExactlyOnceWith(
    ["clipboard-read", "clipboard-write"],
    { origin },
  );
  expect(cdp.send.mock.invocationCallOrder.at(-1)).toBeLessThan(
    cdp.detach.mock.invocationCallOrder[0] ?? 0,
  );
  expect(cdp.detach.mock.invocationCallOrder[0]).toBeLessThan(
    context.grantPermissions.mock.invocationCallOrder[0] ?? 0,
  );
});

it("runs the offline export only where the operating system can cut the network", async () => {
  const { requireOfflineExport } =
    (await import("../../../../scripts/testing/release-lab/desktop/custody.mjs")) as unknown as {
      requireOfflineExport: (platform: string) => void;
    };
  requireOfflineExport("darwin");
  requireOfflineExport("win32");
  expect(() => {
    requireOfflineExport("linux");
  }).toThrow("desktop-offline-export-host");
});

interface StoppableChild {
  exitCode: number | null;
  signalCode: string | null;
  kill: (signal: string) => void;
}

it("accepts only a clean stop of a server that was still running", async () => {
  const { stopChild } =
    (await import("../../../../scripts/testing/release-lab/desktop/installed-desktop.mjs")) as unknown as {
      stopChild: (child: StoppableChild, exited: Promise<boolean>) => Promise<void>;
    };
  const child = (exitCode: number | null, signalCode: string | null): StoppableChild => {
    const process: StoppableChild = {
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => {
        Object.assign(process, { exitCode, signalCode });
      }),
    };
    return process;
  };
  const exited = Promise.resolve(true);
  await expect(stopChild(child(0, null), exited)).resolves.toBeUndefined();
  await expect(stopChild(child(null, "SIGTERM"), exited)).resolves.toBeUndefined();
  await expect(stopChild(child(1, null), exited)).rejects.toThrow("desktop-unclean-stop");
  await expect(stopChild(child(null, "SIGKILL"), exited)).rejects.toThrow("desktop-forced-stop");
  await expect(stopChild(child(0, null), Promise.resolve(false))).rejects.toThrow(
    "desktop-stop-failed",
  );
  const ended = { ...child(0, null), exitCode: 0 };
  await expect(stopChild(ended, exited)).rejects.toThrow("desktop-ended-early");
  expect(ended.kill).not.toHaveBeenCalled();
});
