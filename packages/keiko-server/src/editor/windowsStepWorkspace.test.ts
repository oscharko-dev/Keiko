import {
  existsSync,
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
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandCancelledError } from "@oscharko-dev/keiko-security";
import { isCredentialNamedSegment, type WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { closeFileServerLogSinks, createActivityLogSink } from "../observability/index.js";
import { defaultServerDiagnosticSink } from "../diagnostics-log.js";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { privateStepWorkspace } from "./windowsStepWorkspace.js";

const roots: string[] = [];

afterEach(() => {
  closeFileServerLogSinks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

function workspaceAt(root: string): WorkspaceInfo {
  return {
    root,
    selectedRoot: root,
    name: "step-copy",
    version: "1.0.0",
    testFramework: "vitest",
    sourceDirs: ["src"],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  } as unknown as WorkspaceInfo;
}

describe("privateStepWorkspace (#4496)", () => {
  it("copies the workspace once without credential-named entries and links, then removes it", async () => {
    const real = temporary("keiko-step-real-");
    const outside = temporary("keiko-step-outside-");
    mkdirSync(join(real, "src"));
    mkdirSync(join(real, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(real, ".ssh"));
    writeFileSync(join(real, "src", "index.ts"), "export {};\n");
    writeFileSync(join(real, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    writeFileSync(join(real, ".env"), "SECRET=1\n");
    writeFileSync(join(real, ".env.example"), "SECRET=\n");
    writeFileSync(join(real, "src", "server.PEM"), "key\n");
    writeFileSync(join(real, ".ssh", "id_rsa"), "key\n");
    writeFileSync(join(outside, "data.txt"), "outside\n");
    symlinkSync(outside, join(real, "linked"));
    const stateRoot = temporary("keiko-step-log-");

    const step = privateStepWorkspace(
      workspaceAt(real),
      createActivityLogSink(stateRoot),
      "step-copy-proof",
    );
    expect(() => step.workspace()).toThrow("not prepared");
    await step.prepare();
    const copy = step.workspace();
    await step.prepare();

    expect(step.workspace()).toBe(copy);
    expect(copy.root).not.toBe(real);
    expect(copy.selectedRoot).toBe(copy.root);
    expect(readFileSync(join(copy.root, "src", "index.ts"), "utf8")).toBe("export {};\n");
    expect(existsSync(join(copy.root, "node_modules", "pkg", "index.js"))).toBe(true);
    expect(existsSync(join(copy.root, ".env.example"))).toBe(true);
    expect(existsSync(join(copy.root, ".env"))).toBe(false);
    expect(existsSync(join(copy.root, "src", "server.PEM"))).toBe(false);
    expect(existsSync(join(copy.root, ".ssh"))).toBe(false);
    expect(existsSync(join(copy.root, "linked"))).toBe(false);
    // The workspace itself is untouched.
    expect(existsSync(join(real, ".env"))).toBe(true);

    closeFileServerLogSinks();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(stateRoot),
      "editor.verification.windows-step-copy",
    ).map((line) =>
      expectActivityLogProof("editor.verification.windows-step-copy.credentials-skipped", line),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      op: "editor.verification.windows-step-copy",
      correlationId: "step-copy-proof",
      outcome: "copied",
      skippedLinkCount: 1,
      skippedCredentialCount: 3,
      vanishedEntryCount: 0,
      durationMs: expect.any(Number) as number,
      completeness: "complete",
      loss: "none",
    });

    const cleanup = await step.dispose();
    expect(existsSync(copy.root)).toBe(false);
    expect(cleanup).toMatchObject({ retryCount: 0 });
    expect(await step.dispose()).toBeUndefined();
  });

  it("makes no copy for a run whose steps never asked for one", async () => {
    const real = temporary("keiko-step-real-");
    const stateRoot = temporary("keiko-step-log-");
    await privateStepWorkspace(
      workspaceAt(real),
      createActivityLogSink(stateRoot),
      undefined,
    ).dispose();
    closeFileServerLogSinks();
    expect(
      persistedActivityLogLines(
        readPersistedActivityLog(stateRoot),
        "editor.verification.windows-step-copy",
      ),
    ).toEqual([]);
  });

  // #4842 (FU-1218-04.1): the copy was one synchronous `cpSync` of the whole tree, `node_modules`
  // included, and nothing else in the server ran until it ended.
  it("lets the server work while the copy is made", async () => {
    const real = temporary("keiko-step-real-");
    for (let index = 0; index < 100; index += 1) {
      writeFileSync(join(real, `file-${String(index)}.ts`), "export {};\n");
    }
    const step = privateStepWorkspace(
      workspaceAt(real),
      createActivityLogSink(temporary("keiko-step-log-")),
      "step-copy-async",
    );
    let served = false;
    setImmediate(() => {
      served = true;
    });
    await step.prepare();
    expect(served).toBe(true);
    await step.dispose();
  });

  it("ends a cancelled copy, removes what it made and can say so", async () => {
    const real = temporary("keiko-step-real-");
    writeFileSync(join(real, "index.ts"), "export {};\n");
    const removed: string[] = [];
    const step = privateStepWorkspace(
      workspaceAt(real),
      createActivityLogSink(temporary("keiko-step-log-")),
      "step-copy-cancelled",
      {
        remove: async (path, options) => {
          removed.push(path);
          await rm(path, options);
        },
      },
    );
    await expect(step.prepare(AbortSignal.abort())).rejects.toBeInstanceOf(CommandCancelledError);
    expect(removed).toHaveLength(1);
    expect(existsSync(removed[0] ?? "")).toBe(false);
    expect(await step.dispose()).toBeUndefined();
  });

  it("makes one copy for two callers at once and removes a copy still under way", async () => {
    const real = temporary("keiko-step-real-");
    writeFileSync(join(real, "index.ts"), "export {};\n");
    const removed: string[] = [];
    const step = privateStepWorkspace(
      workspaceAt(real),
      createActivityLogSink(temporary("keiko-step-log-")),
      "step-copy-shared",
      {
        remove: async (path, options) => {
          removed.push(path);
          await rm(path, options);
        },
      },
    );
    const both = Promise.all([step.prepare(), step.prepare()]);
    await step.dispose();
    await both;
    expect(removed).toHaveLength(1);
    expect(existsSync(removed[0] ?? "")).toBe(false);
  });

  it("records why a copy could not be made, and nothing for a cancelled one", async () => {
    const record = vi.spyOn(defaultServerDiagnosticSink, "record").mockReturnValue(undefined);
    try {
      const gone = workspaceAt(join(temporary("keiko-step-real-"), "gone"));
      const step = (): ReturnType<typeof privateStepWorkspace> =>
        privateStepWorkspace(
          gone,
          createActivityLogSink(temporary("keiko-step-log-")),
          "step-copy-failed",
        );
      const existing = workspaceAt(temporary("keiko-step-real-"));
      const cancelled = privateStepWorkspace(
        existing,
        createActivityLogSink(temporary("keiko-step-log-")),
        "step-copy-cancelled",
      );
      await expect(cancelled.prepare(AbortSignal.abort())).rejects.toBeInstanceOf(
        CommandCancelledError,
      );
      expect(record).not.toHaveBeenCalled();
      await expect(step().prepare()).rejects.toMatchObject({ code: "ENOENT" });
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0]?.[0]).toMatchObject({
        correlationId: "step-copy-failed",
        operation: "editor.verification.windows-step-copy.failed",
      });
      const noFolder = step();
      vi.stubEnv("TMPDIR", gone.root);
      record.mockClear();
      await expect(noFolder.prepare()).rejects.toMatchObject({ code: "ENOENT" });
      expect(record).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(record.mock.calls)).not.toContain(gone.root);
    } finally {
      vi.unstubAllEnvs();
      record.mockRestore();
    }
  });

  describe("removing the copy", () => {
    async function copiedStep(
      host: Parameters<typeof privateStepWorkspace>[3],
      correlationId = "step-cleanup",
    ): Promise<{ readonly step: ReturnType<typeof privateStepWorkspace>; readonly root: string }> {
      const real = temporary("keiko-step-real-");
      writeFileSync(join(real, "index.ts"), "export {};\n");
      const step = privateStepWorkspace(
        workspaceAt(real),
        createActivityLogSink(temporary("keiko-step-log-")),
        correlationId,
        host,
      );
      await step.prepare();
      return { step, root: step.workspace().root };
    }

    it("settles only once the copy is gone, so the next copy is never made beside it", async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { step, root } = await copiedStep({
        remove: async (path, options) => {
          await gate;
          await rm(path, options);
        },
      });

      let settled = false;
      const disposal = step.dispose().then((cleanup) => {
        settled = true;
        return cleanup;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(existsSync(root)).toBe(true);

      release();
      const cleanup = await disposal;
      expect(existsSync(root)).toBe(false);
      expect(cleanup).toMatchObject({ retryCount: 0 });
    });

    it("retries a transient removal failure with a growing delay and reports the retry count", async () => {
      const delays: number[] = [];
      let failures = 2;
      const clock = [0, 0, 100, 160];
      const { step, root } = await copiedStep({
        remove: async (path, options) => {
          if (failures > 0) {
            failures -= 1;
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
          }
          await rm(path, options);
        },
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
        now: () => clock.shift() ?? 160,
      });

      expect(await step.dispose()).toEqual({ durationMs: 60, retryCount: 2 });
      expect(delays).toEqual([100, 200]);
      expect(existsSync(root)).toBe(false);
    });

    it("gives up after five retries, records the failure and still settles", async () => {
      let attempts = 0;
      const { step } = await copiedStep({
        remove: () => {
          attempts += 1;
          return Promise.reject(Object.assign(new Error("locked"), { code: "EPERM" }));
        },
        sleep: () => Promise.resolve(),
      });

      expect(await step.dispose()).toMatchObject({ retryCount: 5 });
      expect(attempts).toBe(6);
    });

    it("does not retry an error that is not transient", async () => {
      let attempts = 0;
      const { step } = await copiedStep({
        remove: () => {
          attempts += 1;
          return Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }));
        },
        sleep: () => Promise.reject(new Error("must not wait")),
      });

      expect(await step.dispose()).toMatchObject({ retryCount: 0 });
      expect(attempts).toBe(1);
    });
  });

  it("names the credential files the Windows step canary places beside the private copy", () => {
    // scripts/testing/test-windows-step-confinement.mjs relies on these two names being left out.
    expect(isCredentialNamedSegment(".env")).toBe(true);
    expect(isCredentialNamedSegment("id_rsa")).toBe(true);
    expect(isCredentialNamedSegment("index.ts")).toBe(false);
  });
});
