import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  addInstalledPackages,
  earlyStopDefect,
  largeTaskDefect,
} from "../testing/release-lab/customer-large-project.mjs";

describe("the first tasks in a very large project", () => {
  it("writes the requested number of files, outside of what Git reads", () => {
    const root = mkdtempSync(join(tmpdir(), "large-project-"));
    try {
      mkdirSync(join(root, ".git", "info"), { recursive: true });
      addInstalledPackages(root, 120);
      const entries = readdirSync(join(root, "node_modules"), { recursive: true });
      expect(entries.filter((name) => name.endsWith(".js"))).toHaveLength(120);
      expect(existsSync(join(root, "node_modules", "package-2", "file-19.js"))).toBe(true);
      expect(existsSync(join(root, ".git", "info", "exclude"))).toBe(true);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("accepts only a finished task whose guard was there and whose tests ran", () => {
    const good = { state: "succeeded", guarded: true, guardToRuntimeMs: 900 };
    expect(largeTaskDefect(good)).toBeUndefined();
    expect(largeTaskDefect({ ...good, state: undefined })).toBe("task-without-an-end");
    expect(largeTaskDefect({ ...good, state: "failed" })).toBe("task-failed");
    expect(largeTaskDefect({ ...good, guarded: false })).toBe("without-the-process-guard");
    expect(largeTaskDefect({ ...good, check: "reported-as-failed" })).toBe(
      "check-reported-as-failed",
    );
    expect(largeTaskDefect({ ...good, guardToRuntimeMs: undefined })).toBe(
      "guard-time-not-measured",
    );
  });

  it("measures a stop only while the guard ran and the runtime did not", () => {
    const good = { guardSeen: true, runtimeSeen: false, status: 200, state: "cancelled" };
    expect(earlyStopDefect(good)).toBeUndefined();
    expect(earlyStopDefect({ ...good, guardSeen: false })).toBe("stop-not-measured");
    expect(earlyStopDefect({ ...good, runtimeSeen: true })).toBe("stop-not-measured");
    expect(earlyStopDefect({ ...good, status: undefined })).toBe("stop-not-measured");
    expect(earlyStopDefect({ ...good, status: 409 })).toBe("stop-refused");
    expect(earlyStopDefect({ ...good, state: undefined })).toBe("stop-ended-never");
    for (const state of ["succeeded", "failed", "recovery-required"])
      expect(earlyStopDefect({ ...good, state })).toBe(`stop-ended-${state}`);
    expect(earlyStopDefect({ ...good, runtimeStarted: true })).toBe(
      "runtime-started-after-the-stop",
    );
  });
});
