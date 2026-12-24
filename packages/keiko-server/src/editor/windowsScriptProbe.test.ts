import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeFileServerLogSinks, createActivityLogSink } from "../observability/index.js";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { windowsScriptProbeRecorder } from "./windowsScriptProbe.js";

const roots: string[] = [];
afterEach(() => {
  closeFileServerLogSinks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the log line of the Windows script question (ADR-0043 D21)", () => {
  it("holds the answer and its duration on the run's correlation, and warns on a refusal", () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "keiko-script-probe-"));
    roots.push(stateRoot);
    const record = windowsScriptProbeRecorder(createActivityLogSink(stateRoot), "run-scripts");
    record("refused", 1_840);
    record("ran", 900);
    closeFileServerLogSinks();
    const op = "editor.verification.windows-script-probe";
    const lines = persistedActivityLogLines(readPersistedActivityLog(stateRoot), op).map((line) =>
      expectActivityLogProof("editor.verification.windows-script-probe.emitted-line", line),
    );
    expect(lines).toMatchObject([
      {
        op,
        correlationId: "run-scripts",
        level: "warn",
        errorKind: "unavailable",
        outcome: "refused",
        durationMs: 1_840,
      },
      { op, correlationId: "run-scripts", outcome: "ran", durationMs: 900 },
    ]);
    expect(lines[1]).not.toHaveProperty("errorKind");
  });
});
