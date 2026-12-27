import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { activityLogSegmentFileName } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { spawn } from "node:child_process";
import {
  logHasGracefulProcessExit,
  stopTimeline,
  stopChild,
  trackChildClose,
} from "../installable-package-smoke.mjs";
import { activityLogSnapshot, readActivityLogSince } from "../lib/activity-log-files.mjs";

function line(event) {
  return `${JSON.stringify(event)}\n`;
}

describe("logHasGracefulProcessExit", () => {
  it("accepts process.exiting with shutdown-request on the same record", () => {
    expect(
      logHasGracefulProcessExit(
        line({ op: "process.exiting", extra: { reason: "shutdown-request" } }),
      ),
    ).toBe(true);
  });

  it("accepts process.exiting with extra.reason sigterm", () => {
    expect(
      logHasGracefulProcessExit(line({ op: "process.exiting", extra: { reason: "sigterm" } })),
    ).toBe(true);
  });

  it("accepts the on-disk v2 envelope with flattened reason", () => {
    expect(
      logHasGracefulProcessExit(line({ op: "process.exiting", reason: "sigterm", uptimeMs: 12 })),
    ).toBe(true);
  });

  it("ignores a prior restart event when only the suffix is inspected", () => {
    const prior = line({ op: "process.exiting", reason: "sigterm" });
    const suffix = line({ op: "process.heartbeat", extra: { rssBytes: 1 } });
    expect(logHasGracefulProcessExit(prior + suffix)).toBe(true);
    expect(logHasGracefulProcessExit(suffix)).toBe(false);
  });

  it("rejects split records that only together mention both fields", () => {
    const split =
      line({ op: "process.exiting", extra: { reason: "sigint" } }) +
      line({ op: "cli.lifecycle.stop-requested", extra: { channel: "shutdown-request" } });
    expect(logHasGracefulProcessExit(split)).toBe(false);
  });

  it("rejects a forced drain reason", () => {
    expect(
      logHasGracefulProcessExit(line({ op: "process.exiting", extra: { reason: "forced" } })),
    ).toBe(false);
  });

  it("rejects null, empty, malformed, and near-miss records", () => {
    expect(logHasGracefulProcessExit("null\n")).toBe(false);
    expect(logHasGracefulProcessExit("\n")).toBe(false);
    expect(logHasGracefulProcessExit("{not-json}\n")).toBe(false);
    expect(logHasGracefulProcessExit(line({ op: "process.heartbeat", reason: "sigterm" }))).toBe(
      false,
    );
  });

  // #3530: the stop proof reads only what the stop appended to the segmented Activity Log, by
  // bytes and by stable segment id, so an earlier restart's exit cannot satisfy it, a multibyte
  // prefix cannot hide the new exit, and a seal between the snapshot and the read is not re-read.
  it("inspects only what the stop appended, across a seal and a new segment", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-smoke-log-"));
    const identity = {
      startMs: Date.parse("2026-09-18T10:00:00.000Z"),
      pid: 4242,
      instanceId: "a1b2c3d4",
      index: 1,
    };
    const active = join(dir, activityLogSegmentFileName(identity, "active"));
    try {
      writeFileSync(
        active,
        `{"message":"é"}\n${line({ op: "process.exiting", reason: "sigterm" })}`,
      );
      const snapshot = activityLogSnapshot(dir);
      expect(logHasGracefulProcessExit(readActivityLogSince(dir, snapshot))).toBe(false);

      appendFileSync(active, line({ op: "process.heartbeat", extra: { rssBytes: 1 } }));
      renameSync(active, join(dir, activityLogSegmentFileName(identity, "sealed")));
      expect(logHasGracefulProcessExit(readActivityLogSince(dir, snapshot))).toBe(false);
      writeFileSync(
        join(dir, activityLogSegmentFileName({ ...identity, index: 2 }, "active")),
        line({ op: "process.exiting", reason: "sigterm" }),
      );
      expect(logHasGracefulProcessExit(readActivityLogSince(dir, snapshot))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stopChild", () => {
  it("resolves only after a SIGTERM-ignoring child was killed and its stdio closed", async () => {
    const child = spawn(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdoutClosed = false;
    child.stdout.on("close", () => {
      stdoutClosed = true;
    });
    await new Promise((ready) => child.stdout.once("data", ready));
    await stopChild(child);
    expect(child.signalCode).toBe("SIGKILL");
    expect(stdoutClosed).toBe(true);
  }, 20_000);

  // #4673: a child that already exited while a descendant still holds its output is awaited until
  // that output closes.
  it("waits for the output of an already-exited child to close", async () => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 800)'], { stdio: ['ignore', 'inherit', 'inherit'] }); process.exit(0);",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    trackChildClose(child);
    let stdoutClosed = false;
    child.stdout.on("close", () => {
      stdoutClosed = true;
    });
    child.stdout.resume();
    await new Promise((exited) => child.once("exit", exited));
    expect(stdoutClosed).toBe(false);
    await stopChild(child);
    expect(stdoutClosed).toBe(true);
  }, 20_000);
});

describe("stopTimeline", () => {
  const at = (ms) => new Date(ms).toISOString();

  it("orders the lines in time and keeps only operation and error class", () => {
    const text = [
      JSON.stringify({ ts: at(1300), op: "server.runtime.shutdown", errorKind: "timeout" }),
      JSON.stringify({ ts: at(1100), op: "process.exiting", path: "C:/private" }),
      '{"ts":"cut off',
    ].join("\n");
    expect(stopTimeline(text, 1000)).toBe(
      "+100ms process.exiting\n+300ms server.runtime.shutdown timeout",
    );
  });

  it("is empty when nothing was logged", () => {
    expect(stopTimeline("", 0)).toBe("");
  });
});
