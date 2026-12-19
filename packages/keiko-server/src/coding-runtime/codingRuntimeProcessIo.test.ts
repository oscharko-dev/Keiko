import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import {
  CODING_RUNTIME_MAX_LINE_BYTES,
  createCodingRuntimeLineParser,
  createCodingRuntimeStartupStderr,
  startupFailureCode,
  createCodingRuntimeStderrDrainer,
} from "./codingRuntimeProcessIo.js";

describe("coding runtime process I/O", () => {
  it("delivers newline-delimited stdout records", () => {
    const records: string[] = [];
    const parser = createCodingRuntimeLineParser({ onLine: (line) => records.push(line) });

    expect(parser.push(Buffer.from('{"ready":true}\n', "utf8"))).toEqual({ ok: true });
    expect(records).toEqual(['{"ready":true}']);
  });

  it("drains every complete record before rejecting an oversized remainder", () => {
    const records: string[] = [];
    const parser = createCodingRuntimeLineParser({ onLine: (line) => records.push(line) });
    const input = Buffer.concat([
      Buffer.from("first\nsecond\r\n", "utf8"),
      Buffer.alloc(CODING_RUNTIME_MAX_LINE_BYTES + 1, 0x61),
    ]);

    expect(parser.push(input)).toEqual({ ok: false, reason: "line-oversized" });
    expect(records).toEqual(["first", "second"]);
  });

  it("fails closed for malformed UTF-8, oversized complete records, and terminal partial records", () => {
    const malformed = createCodingRuntimeLineParser({ onLine: vi.fn() });
    const oversized = createCodingRuntimeLineParser({ onLine: vi.fn() });
    const terminal = createCodingRuntimeLineParser({ onLine: vi.fn() });
    const invalidTerminal = createCodingRuntimeLineParser({ onLine: vi.fn() });

    expect(malformed.push(Buffer.from([0xc3, 0x28, 0x0a]))).toEqual({
      ok: false,
      reason: "utf8-invalid",
    });
    expect(
      oversized.push(
        Buffer.concat([Buffer.alloc(CODING_RUNTIME_MAX_LINE_BYTES + 1, 0x61), Buffer.of(0x0a)]),
      ),
    ).toEqual({ ok: false, reason: "line-oversized" });
    expect(terminal.push(Buffer.from("tail", "utf8"))).toEqual({ ok: true });
    expect(terminal.finish()).toEqual({ ok: true });
    expect(invalidTerminal.push(Buffer.of(0xc3))).toEqual({ ok: true });
    expect(invalidTerminal.finish()).toEqual({ ok: false, reason: "utf8-invalid" });
  });

  it("preserves split UTF-8 code points, handles empty chunks, and flushes a terminal record", () => {
    const records: string[] = [];
    const parser = createCodingRuntimeLineParser({ onLine: (line) => records.push(line) });
    const emoji = Buffer.from("😀", "utf8");

    expect(parser.push(Buffer.alloc(0))).toEqual({ ok: true });
    expect(parser.push(emoji.subarray(0, 2))).toEqual({ ok: true });
    expect(
      parser.push(Buffer.concat([emoji.subarray(2), Buffer.from("\r\nlast", "utf8")])),
    ).toEqual({
      ok: true,
    });
    expect(parser.finish()).toEqual({ ok: true });
    expect(records).toEqual(["😀", "last"]);
  });

  it("KEIKO-0741: a stderr chunk exactly filling the remaining byte budget is NOT marked truncated", () => {
    // addCount's boundary was `<` -- a chunk exactly equal to the remaining budget fell through
    // to `this.truncated = true`. It must be `<=` so the exact-fit case fits without being marked
    // truncated or overflowed. saturatingCount's overflow check (`>`) is unchanged.
    const drainer = createCodingRuntimeStderrDrainer({ maxBytes: 64, maxLines: 4 });
    drainer.push(Buffer.alloc(64, "x"));
    const state = drainer.snapshot();
    expect(state.bytes).toBe(64);
    expect(state.truncated).toBe(false);
    expect(state.overflowed).toBe(false);
    // One-byte overflow past the budget still trips both flags.
    drainer.push(Buffer.from("y"));
    const overflowed = drainer.snapshot();
    expect(overflowed.bytes).toBe(64);
    expect(overflowed.truncated).toBe(true);
    expect(overflowed.overflowed).toBe(true);
  });

  it.each([
    ["SQLiteError: unable to open database file", "database-open-failed", undefined],
    ["Error: listen EADDRINUSE: address already in use", "listener-unavailable", undefined],
    ["Error: EACCES: permission denied, open", "filesystem-access-denied", "EACCES"],
    ["Error: EPERM: operation not permitted, open", "filesystem-access-denied", "EPERM"],
    ["Error: ENOENT: no such file or directory, stat", "filesystem-path-missing", "ENOENT"],
    ["Error: Cannot find module", "module-load-failed", undefined],
  ])("returns closed facts for the fatal line %s", (line, failure, errno) => {
    const startup = createCodingRuntimeStartupStderr();
    startup.push(Buffer.from(line.slice(0, 3)));
    startup.push(Buffer.from(line.slice(3) + " 'synthetic-private-path'"));
    expect(startup.finish()).toEqual({
      runtimeStartupFailure: failure,
      runtimeStartupErrno: errno,
    });
  });

  it.each([
    String.raw`c:\synthetic\run\state\private-data`,
    String.raw`\\?\c:\synthetic\run\state\private-data`,
  ])("reduces a split Bun filesystem error to the known run path role", (path) => {
    const startup = createCodingRuntimeStartupStderr({
      "run-state": String.raw`C:\synthetic\run\state`,
    });
    startup.push(Buffer.from("Error: EAC"));
    startup.push(Buffer.from(`CES: permission denied, realpath '${path}'\r\n`));
    const facts = startup.finish();
    expect(facts).toEqual({
      runtimeStartupFailure: "filesystem-access-denied",
      runtimeStartupErrno: "EACCES",
      runtimeStartupFsOperation: "realpath",
      runtimeStartupPathRole: "run-state",
    });
    expect(JSON.stringify(facts)).not.toContain("private-data");
  });

  it.each([
    [String.raw`C:\synthetic\run\state-unrelated`, "outside-known-roots"],
    [String.raw`\\?\C:\synthetic\run\state-unrelated`, "outside-known-roots"],
    [String.raw`C:\synthetic\run\state\..\unrelated`, "unsupported-form"],
    [String.raw`\\?\C:\synthetic\run\state\..\unrelated`, "unsupported-form"],
    [String.raw`\\untrusted\share\state\private-data`, "unsupported-form"],
    [String.raw`\\?\UNC\untrusted\share\state\private-data`, "unsupported-form"],
    [String.raw`\\?\GLOBALROOT\Device\HarddiskVolume1\private-data`, "unsupported-form"],
    [String.raw`\\.\C:\synthetic\run\state\private-data`, "unsupported-form"],
    [String.raw`\\?\C:\synthetic\run\state\private-data:stream`, "unsupported-form"],
    [String.raw`\\?\C:\synthetic\run\state\NUL.txt`, "unsupported-form"],
    [String.raw`C:\synthetic\run\state\CON .txt`, "unsupported-form"],
    [String.raw`C:synthetic\run\state\private-data`, "unsupported-form"],
    [String.raw`\\?\C:/synthetic/run/state/private-data`, "unsupported-form"],
  ])(
    "distinguishes an unmatched Windows path from an unsupported path form",
    (path, disposition) => {
      const startup = createCodingRuntimeStartupStderr({
        "run-state": String.raw`C:\synthetic\run\state`,
      });
      startup.push(`EPERM: operation not permitted, realpath '${path}'\n`);
      expect(startup.finish()).toEqual({
        runtimeStartupFailure: "filesystem-access-denied",
        runtimeStartupErrno: "EPERM",
        runtimeStartupFsOperation: "realpath",
        runtimeStartupPathDisposition: disposition,
      });
    },
  );

  it.each([
    ["EPERM: operation not permitted, realpath", true, "runtime-path-lookup-denied"],
    [
      String.raw`EPERM: operation not permitted, realpath 'C:\run\tmp'`,
      true,
      "runtime-path-lookup-denied",
    ],
    ["EACCES: permission denied, realpath", true, undefined],
    ["EPERM: operation not permitted, open", true, undefined],
    ["EPERM: operation not permitted, realpath", false, undefined],
    ["something else", true, undefined],
  ] as const)("names the start failure of %j (Windows launch: %s)", (line, windows, code) => {
    const startup = createCodingRuntimeStartupStderr(windows ? {} : undefined);
    startup.push(`${line}\n`);
    expect(startupFailureCode(startup.finish())).toBe(code);
  });

  it("records that Bun reported the syscall without a path", () => {
    const startup = createCodingRuntimeStartupStderr({
      "run-state": String.raw`C:\synthetic\run\state`,
    });
    startup.push("EACCES: permission denied, realpath\n");
    expect(startup.finish()).toEqual({
      runtimeStartupFailure: "filesystem-access-denied",
      runtimeStartupErrno: "EACCES",
      runtimeStartupFsOperation: "realpath",
      runtimeStartupPathDisposition: "omitted",
    });
  });

  it("withholds the role for a two-path error", () => {
    const startup = createCodingRuntimeStartupStderr({
      "run-state": String.raw`C:\synthetic\run\state`,
    });
    startup.push(
      String.raw`EACCES: permission denied, rename 'C:\synthetic\run\state\private' -> 'C:\other\private'`,
    );
    expect(startup.finish()).toEqual({
      runtimeStartupFailure: "filesystem-access-denied",
      runtimeStartupErrno: "EACCES",
      runtimeStartupFsOperation: "rename",
      runtimeStartupPathDisposition: "conflicting",
    });
  });

  it("withholds disagreeing path observations for the same syscall", () => {
    const startup = createCodingRuntimeStartupStderr({
      "run-state": String.raw`C:\synthetic\run\state`,
      "run-temp": String.raw`C:\synthetic\run\tmp`,
    });
    startup.push(
      String.raw`EACCES: permission denied, realpath 'C:\synthetic\run\state\one'` + "\n",
    );
    startup.push(String.raw`EACCES: permission denied, realpath 'C:\synthetic\run\tmp\two'`);
    expect(startup.finish()).toEqual({
      runtimeStartupFailure: "filesystem-access-denied",
      runtimeStartupErrno: "EACCES",
      runtimeStartupFsOperation: "realpath",
      runtimeStartupPathDisposition: "conflicting",
    });
  });

  it("omits conflicting details for repeated filesystem refusals", () => {
    const startup = createCodingRuntimeStartupStderr({
      "run-state": String.raw`C:\synthetic\run\state`,
      "run-temp": String.raw`C:\synthetic\run\tmp`,
    });
    startup.push(String.raw`EACCES: permission denied, mkdir 'C:\synthetic\run\state\one'` + "\n");
    startup.push(String.raw`EACCES: permission denied, open 'C:\synthetic\run\tmp\two'`);
    expect(startup.finish()).toEqual({
      runtimeStartupFailure: "filesystem-access-denied",
      runtimeStartupErrno: "EACCES",
    });
  });

  it("withholds a disagreeing errno without discarding the shared syscall and path role", () => {
    const startup = createCodingRuntimeStartupStderr({ "run-state": "C:\\synthetic" });
    startup.push("EACCES: permission denied, open 'C:\\synthetic\\one'\n");
    startup.push("EPERM: operation not permitted, open 'C:\\synthetic\\two'\n");
    startup.push("EACCES: permission denied, open 'C:\\synthetic\\three'\n");
    expect(startup.finish()).toEqual({
      runtimeStartupFailure: "filesystem-access-denied",
      runtimeStartupFsOperation: "open",
      runtimeStartupPathRole: "run-state",
    });
  });

  it("keeps incomplete, empty, ambiguous and unrelated output distinct", () => {
    const empty = createCodingRuntimeStartupStderr();
    expect(empty.finish().runtimeStartupFailure).toBe("no-startup-output");
    const unknown = createCodingRuntimeStartupStderr();
    unknown.push("trace=Error: EACCES: permission denied");
    expect(unknown.finish().runtimeStartupFailure).toBe("unclassified-startup-output");
    const ambiguous = createCodingRuntimeStartupStderr();
    ambiguous.push("Error: EACCES: permission denied, open\nError: listen EADDRINUSE\n");
    expect(ambiguous.finish().runtimeStartupFailure).toBe("multiple-startup-errors");
    const malformed = createCodingRuntimeStartupStderr();
    malformed.push(Buffer.of(0xc3));
    expect(malformed.finish().runtimeStartupFailure).toBe("startup-output-incomplete");
  });

  it("does not classify a truncated line or a fatal record beyond the startup byte budget", () => {
    const longLine = createCodingRuntimeStartupStderr();
    longLine.push("Error: EACCES: permission denied, open " + "x".repeat(4096));
    expect(longLine.finish().runtimeStartupFailure).toBe("startup-output-incomplete");
    const longPrefix = createCodingRuntimeStartupStderr();
    longPrefix.push("startup trace\n".repeat(2000));
    longPrefix.push("Error: EACCES: permission denied, open");
    expect(longPrefix.finish().runtimeStartupFailure).toBe("startup-output-incomplete");
  });

  it("drains a 1 MiB stderr producer without retaining producer content or buffering it", () => {
    const summaries: unknown[] = [];
    const drainer = createCodingRuntimeStderrDrainer({
      maxBytes: 64,
      maxLines: 4,
      summaryIntervalBytes: 16,
      onSummary: (summary) => summaries.push(summary),
    });
    const sentinel = "stderr-sentinel-process-io";
    const stderr = new PassThrough({ highWaterMark: 1024 });
    stderr.on("data", (chunk: Buffer) => {
      drainer.push(chunk);
    });
    const producerChunk = `${sentinel}\n`.padEnd(1024, "x");

    for (let index = 0; index < 1024; index += 1) stderr.write(producerChunk);
    const state = drainer.snapshot();

    expect(stderr.readableLength).toBe(0);
    expect(stderr.writableLength).toBe(0);
    expect(state).toMatchObject({ bytes: 64, lines: 4, truncated: true, overflowed: true });
    expect(summaries).not.toHaveLength(0);
    expect(JSON.stringify({ state, summaries })).not.toContain(sentinel);
  });
});
