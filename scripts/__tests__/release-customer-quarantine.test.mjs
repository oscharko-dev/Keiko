import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  quarantinedVerdict,
  startQuarantine,
  takeCopies,
} from "../testing/release-lab/customer-quarantine.mjs";

describe("a machine that takes programs away", () => {
  let folder;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "quarantine-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  function copyInto(name, file) {
    mkdirSync(join(folder, name), { recursive: true });
    writeFileSync(join(folder, name, file), "");
    return join(folder, name, file);
  }

  it("takes the copies of the supervisor, and nothing of the installed package", () => {
    const kept = [
      copyInto("keiko-native-runtime-abc", "notes.txt"),
      copyInto("keiko-customer-lab-abc", "keiko-runtime-supervisor.exe"),
    ];
    copyInto("keiko-native-runtime-abc", "keiko-runtime-supervisor.exe");
    expect(takeCopies(folder)).toEqual(["keiko-runtime-supervisor.exe"]);
    expect(kept.every((file) => existsSync(file))).toBe(true);
    expect(takeCopies(folder)).toEqual([]);
    expect(takeCopies(join(folder, "missing"))).toEqual([]);
  });

  it("watches where Keiko puts them", () => {
    const source = (file) =>
      readFileSync(`packages/keiko-server/src/coding-runtime/${file}`, "utf8");
    expect(source("nativeRuntimeProcessBackend.ts")).toContain(
      'mkdtempSync(join(root, "keiko-native-runtime-"))',
    );
    expect(source("windowsHelperCopyCustody.ts")).toContain("userInfo().homedir");
  });

  it("works beside the case, counts what it took and says when it ended", async () => {
    const quarantine = startQuarantine(join(folder, "notes.log"), folder);
    try {
      const copy = copyInto("keiko-native-runtime-abc", "keiko-runtime-supervisor.exe");
      await vi.waitFor(() => expect(quarantine.facts().removed).toBe(1), { timeout: 10_000 });
      expect(existsSync(copy)).toBe(false);
      expect(quarantine.facts().alive).toBe(true);
    } finally {
      quarantine.stop();
    }
    await vi.waitFor(() => expect(quarantine.facts().alive).toBe(false), { timeout: 10_000 });
  });

  it("keeps a failure and accepts a success only when no copy ran", () => {
    const watched = { alive: true, removed: 2 };
    const judge = (facts, lines = [], verdict = "passed") =>
      quarantinedVerdict(verdict, "passed", { ...watched, ...facts }, lines);
    const ran = [{ op: "runtime.confinement.spawned" }];
    expect(judge({})).toBe("passed");
    expect(judge({ removed: 0 })).toBe("nothing-quarantined");
    expect(judge({ alive: false })).toBe("quarantine-ended-early");
    expect(judge({}, ran)).toBe("started-despite-quarantine");
    expect(judge({ alive: false, removed: 0 }, ran, "first-task-failed")).toBe("first-task-failed");
  });
});
