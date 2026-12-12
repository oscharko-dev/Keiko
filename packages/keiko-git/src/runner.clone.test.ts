// The connector clone runner and the silence bound: a run with `stallTimeoutMs` is ended only by
// its own quiet, never by a total timer, and every chunk it writes reaches `onOutput`.

import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitConnectorCloneRunner } from "./runner.js";

interface FakeChild {
  readonly child: ChildProcess;
  readonly stderr: EventEmitter;
  readonly killed: string[];
  readonly finish: (exitCode: number) => void;
}

function fakeChild(): FakeChild {
  const emitter = new EventEmitter();
  const stderr = new EventEmitter();
  const killed: string[] = [];
  const child = Object.assign(emitter, {
    stdout: new EventEmitter(),
    stderr,
    kill: (signal: string): boolean => {
      killed.push(signal);
      // A killed process closes; the runner settles on close.
      queueMicrotask(() => emitter.emit("close", null, signal));
      return true;
    },
  }) as unknown as ChildProcess;
  return {
    child,
    stderr,
    killed,
    finish: (exitCode) => emitter.emit("close", exitCode, null),
  };
}

const CLONE = ["clone", "--progress", "--", "https://example.test/o/r.git", "/tmp/dest"];

describe("connector clone runner", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses every command other than clone before spawning", async () => {
    let spawned = 0;
    const run = createGitConnectorCloneRunner([], () => {
      spawned += 1;
      return fakeChild().child;
    });
    const result = await run(["push", "origin", "HEAD"], {
      cwd: process.cwd(),
      maxBytes: 1024,
      timeoutMs: 1000,
    });
    expect(result).toMatchObject({ exitCode: 128, refusal: "config-override" });
    expect(spawned).toBe(0);
  });

  it("hands every chunk to onOutput and is not ended by the total timeout", async () => {
    vi.useFakeTimers();
    const fake = fakeChild();
    const seen: string[] = [];
    const run = createGitConnectorCloneRunner([], () => fake.child);
    const pending = run(CLONE, {
      cwd: process.cwd(),
      maxBytes: 4096,
      timeoutMs: 1,
      stallTimeoutMs: 60_000,
      onOutput: (text) => seen.push(text),
    });
    // The 1 ms total timeout would already have fired if it applied.
    await vi.advanceTimersByTimeAsync(25);
    fake.stderr.emit("data", Buffer.from("Receiving objects:  50% (1/2)\r"));
    fake.finish(0);
    const result = await pending;
    expect(seen).toEqual(["Receiving objects:  50% (1/2)\r"]);
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
  });

  it("ends a run that stays silent for the stall bound", async () => {
    vi.useFakeTimers();
    const fake = fakeChild();
    const run = createGitConnectorCloneRunner([], () => fake.child);
    const pending = run(CLONE, {
      cwd: process.cwd(),
      maxBytes: 4096,
      timeoutMs: 60_000,
      stallTimeoutMs: 30,
    });
    await vi.advanceTimersByTimeAsync(31);
    const result = await pending;
    expect(result).toMatchObject({ timedOut: true, truncated: true });
    expect(fake.killed[0]).toBe("SIGTERM");
  });

  it("re-arms the stall bound with every chunk of output", async () => {
    vi.useFakeTimers();
    const fake = fakeChild();
    const run = createGitConnectorCloneRunner([], () => fake.child);
    const pending = run(CLONE, {
      cwd: process.cwd(),
      maxBytes: 4096,
      timeoutMs: 60_000,
      stallTimeoutMs: 80,
    });
    for (let index = 0; index < 4; index += 1) {
      await vi.advanceTimersByTimeAsync(40);
      fake.stderr.emit("data", Buffer.from("Receiving objects: 1% (1/9)\r"));
    }
    fake.finish(0);
    const result = await pending;
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(fake.killed).toEqual([]);
  });
});
