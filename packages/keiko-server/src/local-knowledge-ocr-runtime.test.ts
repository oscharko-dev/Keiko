import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { runLocalTesseractCommand } from "./local-knowledge-ocr-runtime.js";

// The real `spawn` still runs every command; the wrapper only records the start options.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const NODE_TIMEOUT_SCRIPT = "setTimeout(() => {}, 10_000);";
const CHILD_PROCESS_TIMEOUT_MS = 5_000;

describe("runLocalTesseractCommand", () => {
  it("returns stdout for successful commands and unsupported-input for non-zero exits", async () => {
    const success = await runLocalTesseractCommand({
      command: process.execPath,
      args: ["-e", "process.stdin.pipe(process.stdout);"],
      stdin: new TextEncoder().encode("ocr text"),
      timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
    });

    expect(success.ok).toBe(true);
    if (success.ok) {
      expect(Buffer.from(success.stdout).toString("utf8")).toBe("ocr text");
    }

    await expect(
      runLocalTesseractCommand({
        command: process.execPath,
        args: ["-e", "process.stderr.write('bad image'); process.exit(2);"],
        stdin: new Uint8Array(),
        timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
      }),
    ).resolves.toEqual({ ok: false, reason: "unsupported-input" });
  });

  // #4621: the Keiko server owns no console on Windows, so an OCR engine started without
  // `windowsHide` gets a console window of its own for every recognized image.
  it("starts the OCR engine without a console window", async () => {
    await runLocalTesseractCommand({
      command: process.execPath,
      args: ["-e", ""],
      stdin: new Uint8Array(),
      timeoutMs: CHILD_PROCESS_TIMEOUT_MS,
    });
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[2]).toMatchObject({ windowsHide: true });
  });

  it("maps aborted, timed out, and spawn-error runs to stable failure reasons", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      runLocalTesseractCommand({
        command: process.execPath,
        args: ["-e", NODE_TIMEOUT_SCRIPT],
        stdin: new Uint8Array(),
        timeoutMs: 1_000,
        signal: preAborted.signal,
      }),
    ).resolves.toEqual({ ok: false, reason: "timeout" });

    const timeout = await runLocalTesseractCommand({
      command: process.execPath,
      args: ["-e", NODE_TIMEOUT_SCRIPT],
      stdin: new Uint8Array(),
      timeoutMs: 10,
    });
    expect(timeout).toEqual({ ok: false, reason: "timeout" });

    const controller = new AbortController();
    const aborted = runLocalTesseractCommand({
      command: process.execPath,
      args: ["-e", NODE_TIMEOUT_SCRIPT],
      stdin: new Uint8Array(),
      timeoutMs: 1_000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(aborted).resolves.toEqual({ ok: false, reason: "timeout" });

    await expect(
      runLocalTesseractCommand({
        command: "__keiko_missing_tesseract_command__",
        args: [],
        stdin: new Uint8Array(),
        timeoutMs: 1_000,
      }),
    ).resolves.toEqual({ ok: false, reason: "engine-error" });
  });
});
