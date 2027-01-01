import { describe, it, expect, vi } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASSURED_COMMAND_RULES,
  assuredCommandEvidence,
  candidateFileText,
  candidateWritePath,
  copyIntoDisposableRoot,
  planGateCommands,
  relativizeCoverageSummary,
  targetSourceRelPath,
  writeCandidateInto,
} from "./assuredPreFilterRunner.js";
import type {
  EditorTestGenerationWirePatch,
  EditorTestGenerationWireTarget,
} from "@oscharko-dev/keiko-contracts";
import { isCommandAllowed } from "@oscharko-dev/keiko-tools";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";

describe("targetSourceRelPath", () => {
  it("returns the document path for a single-document target", () => {
    const target: EditorTestGenerationWireTarget = {
      kind: "file",
      document: { path: "src/widget.ts", languageId: "typescript", text: "" },
    };
    expect(targetSourceRelPath(target)).toBe("src/widget.ts");
  });

  it("returns the first document for a changed-file-set target", () => {
    const target: EditorTestGenerationWireTarget = {
      kind: "changed-file-set",
      documents: [
        { path: "src/a.ts", languageId: "typescript", text: "" },
        { path: "src/b.ts", languageId: "typescript", text: "" },
      ],
    };
    expect(targetSourceRelPath(target)).toBe("src/a.ts");
  });
});

describe("planGateCommands", () => {
  it("defaults to the vitest TS/JS toolchain gate commands writing reports under the assured dir", () => {
    const cmds = planGateCommands();
    expect(cmds.build).toEqual({ command: "npx", args: ["--no-install", "tsc", "--noEmit"] });
    expect(cmds.test).toEqual({ command: "npx", args: ["--no-install", "vitest", "run"] });
    expect(cmds.coverage.args).toContain("--coverage");
    expect(cmds.coverage.args.some((a) => a.includes(".keiko-assured/patched"))).toBe(true);
    expect(cmds.baseline.args.some((a) => a.includes(".keiko-assured/baseline"))).toBe(true);
    expect(cmds.mutation).toEqual({
      command: "npx",
      args: ["--no-install", "stryker", "run", ".keiko-assured/mutation/stryker.conf.json"],
    });
  });
});

describe("ASSURED_COMMAND_RULES", () => {
  it("allows only no-install npx invocations for the assured toolchain", () => {
    expect(isCommandAllowed(ASSURED_COMMAND_RULES, "npx", ["--no-install", "tsc"])).toMatchObject({
      allowed: true,
    });
    expect(
      isCommandAllowed(ASSURED_COMMAND_RULES, "npx", ["--no-install", "vitest", "run"]),
    ).toMatchObject({ allowed: true });
    expect(
      isCommandAllowed(ASSURED_COMMAND_RULES, "npx", [
        "--no-install",
        "stryker",
        "run",
        ".keiko-assured/mutation/stryker.conf.json",
      ]),
    ).toMatchObject({ allowed: true });
    expect(isCommandAllowed(ASSURED_COMMAND_RULES, "npx", ["eslint"])).toMatchObject({
      allowed: false,
    });
    expect(isCommandAllowed(ASSURED_COMMAND_RULES, "npx", ["--yes", "vitest"])).toMatchObject({
      allowed: false,
    });
    expect(isCommandAllowed(ASSURED_COMMAND_RULES, "npx", ["tsc", "--noEmit"])).toMatchObject({
      allowed: false,
    });
    expect(isCommandAllowed(ASSURED_COMMAND_RULES, "npx", ["vitest", "run"])).toMatchObject({
      allowed: false,
    });
    expect(isCommandAllowed(ASSURED_COMMAND_RULES, "npx", ["playwright", "test"])).toMatchObject({
      allowed: false,
    });
    expect(
      isCommandAllowed(ASSURED_COMMAND_RULES, "npx", ["playwright", "--no-install", "test"]),
    ).toMatchObject({ allowed: false });
  });

  it("returns the identical vitest command set when 'vitest' is passed explicitly", () => {
    expect(planGateCommands("vitest")).toEqual(planGateCommands());
  });

  it("builds hardened Playwright gate commands for a browser-smoke candidate (Issue #1203)", () => {
    const cmds = planGateCommands("playwright");
    // Same hardened, no-install toolchain as the vitest path.
    expect(cmds.build).toEqual({ command: "npx", args: ["--no-install", "tsc", "--noEmit"] });
    expect(cmds.test).toEqual({ command: "npx", args: ["--no-install", "playwright", "test"] });
    // No vitest coverage flags and no Stryker: an end-to-end smoke has no coverage/mutation oracle, so
    // those gates emit no report and the candidate stays unverified (never assured).
    expect(cmds.coverage.args).not.toContain("--coverage");
    expect(cmds.mutation).not.toEqual({ command: "npx", args: ["--no-install", "stryker", "run"] });
  });

  it("allows the hardened no-install playwright command through the assured command rules", () => {
    expect(
      isCommandAllowed(ASSURED_COMMAND_RULES, "npx", ["--no-install", "playwright", "test"]),
    ).toMatchObject({ allowed: true });
    // A bare playwright invocation that would auto-install is still denied by the install flag rule.
    expect(isCommandAllowed(ASSURED_COMMAND_RULES, "npx", ["--yes", "playwright"])).toMatchObject({
      allowed: false,
    });
  });
});

describe("relativizeCoverageSummary", () => {
  it("strips the disposable root prefix from absolute coverage keys", () => {
    const summary = {
      "/tmp/keiko-assured-x/src/widget.ts": { lines: { covered: 9 } },
      total: { lines: { covered: 9 } },
    };
    expect(relativizeCoverageSummary(summary, "/tmp/keiko-assured-x")).toEqual({
      "src/widget.ts": { lines: { covered: 9 } },
      total: { lines: { covered: 9 } },
    });
  });

  it("passes through a non-object summary unchanged", () => {
    expect(relativizeCoverageSummary(undefined, "/tmp/x")).toBeUndefined();
  });
});

describe("candidateFileText", () => {
  it("concatenates the edit newText fragments", () => {
    expect(candidateFileText([{ newText: "a" }, { newText: "b\n" }])).toBe("ab\n");
  });
});

describe("isolationProven", () => {
  // assuredIsolationProof is process-lifetime module state; vi.resetModules() + a dynamic import
  // gives each test its own fresh instance instead of leaking a prior test's cached result.
  async function freshModule(): Promise<typeof import("./assuredPreFilterRunner.js")> {
    vi.resetModules();
    return import("./assuredPreFilterRunner.js");
  }

  it("does not permanently cache a negative probe (KEIKO-0124)", async () => {
    const mod = await freshModule();
    let calls = 0;
    const prove = vi.fn((): Promise<boolean> => {
      calls += 1;
      // Fails on the first probe (e.g. a caller's request disconnected mid-probe), then a later,
      // independent call finds the host genuinely enforces the sandbox.
      return Promise.resolve(calls > 1);
    });

    const first = await mod.isolationProven("/disposable/root", prove, "seatbelt");
    const second = await mod.isolationProven("/disposable/root", prove, "seatbelt");

    expect(first).toBe(false);
    expect(second).toBe(true);
    expect(calls).toBe(2);
  });

  it("memoizes a confirmed pass and never re-probes afterward", async () => {
    const mod = await freshModule();
    const prove = vi.fn((): Promise<boolean> => Promise.resolve(true));

    const first = await mod.isolationProven("/disposable/root", prove, "seatbelt");
    const second = await mod.isolationProven("/disposable/root", prove, "seatbelt");
    const third = await mod.isolationProven("/disposable/root", prove, "seatbelt");

    expect([first, second, third]).toStrictEqual([true, true, true]);
    expect(prove).toHaveBeenCalledTimes(1);
  });

  it("proves the next backend on its own when the host's backend changed (#4947)", async () => {
    const mod = await freshModule();
    const prove = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);

    expect(await mod.isolationProven("/disposable/root", prove, "container-docker")).toBe(true);
    expect(await mod.isolationProven("/disposable/root", prove, "seatbelt")).toBe(false);
    expect(prove).toHaveBeenCalledTimes(2);
  });

  it("shares one in-flight probe across concurrent callers instead of starting a duplicate", async () => {
    const mod = await freshModule();
    let resolveProbe: ((value: boolean) => void) | undefined;
    const prove = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveProbe = resolve;
        }),
    );

    const first = mod.isolationProven("/disposable/root", prove, "seatbelt");
    const second = mod.isolationProven("/disposable/root", prove, "seatbelt");
    expect(prove).toHaveBeenCalledTimes(1);
    resolveProbe?.(true);

    expect(await first).toBe(true);
    expect(await second).toBe(true);
  });
});

describe("writeCandidateInto", () => {
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };

  function patch(path: string): EditorTestGenerationWirePatch {
    return {
      patchId: "p",
      files: [{ path, changeKind: "added", edits: [{ range, newText: "test('x', () => {});\n" }] }],
    };
  }

  it("writes safe candidate files inside the disposable root", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-candidate-"));
    try {
      writeCandidateInto(root, patch("tests/generated.test.ts"));
      expect(readFileSync(join(root, "tests/generated.test.ts"), "utf8")).toContain("test(");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects absolute, traversal, denied, and NUL-containing paths", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-candidate-"));
    try {
      for (const unsafe of [
        "/tmp/generated.test.ts",
        "../generated.test.ts",
        ".env",
        `tests/bad\u0000name.test.ts`,
      ]) {
        expect(() => candidateWritePath(root, unsafe)).toThrow();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects writes through a symlinked parent that escapes the disposable root", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-candidate-"));
    const outside = mkdtempSync(join(tmpdir(), "keiko-candidate-outside-"));
    try {
      mkdirSync(join(root, "tests"));
      symlinkSync(outside, join(root, "tests", "escape"));
      expect(() => candidateWritePath(root, "tests/escape/generated.test.ts")).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

// #4429: a directory JUNCTION is the link any Windows user can create without the symbolic-link
// privilege; elsewhere the same fixture is a directory symlink.
const DIRECTORY_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

describe("copyIntoDisposableRoot", () => {
  // #4429: the disposable mutation-testing copy must never hold a link out of itself, nor the files
  // behind one. Before the fix Node's `cpSync` re-created a nested junction as a symbolic link to the
  // outside target (EPERM without the privilege, so the run failed; with it, or on Linux, a link out
  // of the sandbox root), and its native path copies a junction's target files in as ordinary ones.
  it("ends a cancelled copy", async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "keiko-assured-workspace-")));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-assured-root-")));
    try {
      await expect(
        copyIntoDisposableRoot(workspace, root, "assured-copy-000002", AbortSignal.abort()),
      ).rejects.toMatchObject({ name: "CommandCancelledError" });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("skips a nested directory link so no outside content reaches the disposable root", async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "keiko-assured-workspace-")));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-assured-outside-")));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-assured-root-")));
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      writeFileSync(join(outside, "secret.txt"), "outside content\n");
      mkdirSync(join(workspace, "src", "nested"), { recursive: true });
      writeFileSync(join(workspace, "src", "index.ts"), "export const x = 1;\n");
      symlinkSync(outside, join(workspace, "src", "nested", "outside-link"), DIRECTORY_LINK_TYPE);

      // The workspace root, src, src/index.ts and src/nested are copied; the link is skipped.
      expect(await copyIntoDisposableRoot(workspace, root, "assured-copy-000001")).toEqual({
        copiedEntryCount: 4,
        skippedLinkCount: 1,
        vanishedEntryCount: 0,
      });

      expect(readFileSync(join(root, "src", "index.ts"), "utf8")).toBe("export const x = 1;\n");
      expect(lstatSync(join(root, "src", "nested")).isDirectory()).toBe(true);
      expect(existsSync(join(root, "src", "nested", "outside-link"))).toBe(false);
      expect(() => lstatSync(join(root, "src", "nested", "outside-link"))).toThrow();
      expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("outside content\n");

      const lines = sink.events
        .filter((event) => event.op === "editor.assured-copy.completed")
        .map(formatActivityLogProofLine);
      expect(lines).toHaveLength(1);
      expectActivityLogProof("editor.assured-copy.completed.links-skipped", lines[0] ?? "");
      expect(JSON.parse(lines[0] ?? "")).toMatchObject({
        level: "info",
        correlationId: "assured-copy-000001",
        outcome: "copied",
        copiedEntryCount: 4,
        skippedLinkCount: 1,
        vanishedEntryCount: 0,
      });
      expect(lines[0]).not.toContain("outside-link");
      expect(lines[0]).not.toContain("keiko-assured");
    } finally {
      resetServerLogger();
      rmSync(root, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("assured process evidence", () => {
  it.each([
    ["pre-filter-00001", "pre-filter-00001"],
    [undefined, "unknown-correlation-id"],
    ["private/input.txt", "unknown-correlation-id"],
  ] as const)("correlates termination and sweep for %s", (source, correlationId) => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const evidence = assuredCommandEvidence(source);
      evidence.onTerminated({
        reason: "timeout",
        childPid: 4242,
        windowsTreeKill: "not-attempted",
      });
      evidence.onDescendantsSwept(
        { outcome: "clean", roundCount: 0, checkCount: 1, identityProofCount: 0, memberCount: 0 },
        5,
      );
      expect(sink.events).toMatchObject([
        { op: "command.terminated", correlationId, extra: { reason: "timeout" } },
        { op: "coding-runtime.descendants.swept", correlationId, extra: { outcome: "clean" } },
      ]);
      expect(JSON.stringify(sink.events)).not.toContain("private/input.txt");
    } finally {
      resetServerLogger();
    }
  });
});
