import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchDataUpgrade } from "./data-upgrade-watch.js";

let folder: string;
let path: string;
let fd: number;
let counter: Int32Array<SharedArrayBuffer>;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "keiko-upgrade-watch-"));
  path = join(folder, "sign");
  fd = openSync(path, "w+");
  counter = new Int32Array(new SharedArrayBuffer(4));
});

afterEach(() => {
  closeSync(fd);
  rmSync(folder, { recursive: true, force: true });
});

const watch = (failed = vi.fn(), intervalMs = 100): (() => void) =>
  watchDataUpgrade({ fd, counter, before: "a ", after: " z", counterWidth: 4, intervalMs }, failed);

// Blocks this thread without work, as a wait for a lock that is never released does.
const stall = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const work = (done: () => boolean): void => {
  const until = performance.now() + 10_000;
  while (!done() && performance.now() < until) Math.sqrt(performance.now());
};

describe("the watch over an upgrade that blocks its process", () => {
  it("signs while the process works and is silent while it only waits", () => {
    const end = watch();
    work(() => Atomics.load(counter, 0) >= 2);
    expect(readFileSync(path, "ascii")).toMatch(/^a \d{4} z$/u);
    // The look under way may still see the work that just ended.
    stall(300);
    const settled = Atomics.load(counter, 0);
    stall(500);
    expect(Atomics.load(counter, 0)).toBe(settled);
    work(() => Atomics.load(counter, 0) > settled);
    expect(Atomics.load(counter, 0)).toBeGreaterThan(settled);
    end();
  });

  it("writes nothing after its end", () => {
    const end = watch();
    work(() => Atomics.load(counter, 0) >= 1);
    end();
    const last = readFileSync(path, "ascii");
    const until = performance.now() + 300;
    work(() => performance.now() > until);
    expect(readFileSync(path, "ascii")).toBe(last);
  });

  it("hands a failed write to its owner", async () => {
    const failed = vi.fn();
    const end = watchDataUpgrade(
      { fd: -1, counter, before: "", after: "", counterWidth: 4, intervalMs: 50 },
      failed,
    );
    work(() => Atomics.load(counter, 0) >= 1);
    await vi.waitFor(() => {
      expect(failed).toHaveBeenCalledOnce();
    });
    end();
  });
});
