import type { ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import { runLifecycleCli, type LifecycleCliDeps } from "./lifecycle.js";
import type { CliIo } from "./runner.js";
import { UI_LAUNCH_ID_FLAG, readPidRecord, writeExclusivePidFile } from "./state-paths.js";

const PID = 24_690;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-cold-start-")));
  roots.push(root);
  return root;
}

function concurrentLaunch(): {
  readonly deps: LifecycleCliDeps;
  readonly io: CliIo;
  readonly spawnFn: NonNullable<LifecycleCliDeps["spawnFn"]>;
  readonly out: string[];
  readonly alive: () => boolean;
  readonly listen: () => void;
} {
  const root = makeRoot();
  const out: string[] = [];
  const io = {
    out: (text: string): void => {
      out.push(text);
    },
    err: vi.fn(),
  };
  let ready = false;
  let alive = true;
  const child = { pid: PID, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
  const spawnFn = vi.fn(() => child);
  const deps: LifecycleCliDeps = {
    cwd: root,
    homedir: () => root,
    spawnFn,
    platform: () => "linux",
    isProcessAlive: () => alive,
    isPortAvailable: () => Promise.resolve(true),
    verifyLaunchIdentity: () => true,
    readCommandLine: () => {
      const id = readPidRecord(join(root, ".keiko", "ui.pid"))?.launchId;
      return `node keiko ui --host 127.0.0.1 --port 4391 ${UI_LAUNCH_ID_FLAG} ${String(id)}`;
    },
    securityLogSink: { write: vi.fn() },
    killProcess: () => {
      alive = false;
    },
    sleep: () => Promise.resolve(),
    fetchImpl: () => {
      if (!ready) return Promise.reject(new Error("loading"));
      return Promise.resolve(
        Response.json({
          version: KEIKO_PRODUCT_VERSION,
          launchId: readPidRecord(join(root, ".keiko", "ui.pid"))?.launchId,
        }),
      );
    },
  };
  return {
    deps,
    io,
    spawnFn,
    out,
    alive: () => alive,
    listen: (): void => {
      ready = true;
    },
  };
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return {
    promise,
    resolve: (): void => {
      resolve();
    },
  };
}

describe("lifecycle commands during a cold start", () => {
  it.each(["start", "stop", "replaced"] as const)(
    "shows progress and serializes %s",
    async (command) => {
      const { io, deps, spawnFn, out, alive, listen } = concurrentLaunch();
      const action = command === "start" ? "start" : "stop";
      // Pause the first command after PID publication until the second command has observed it.
      const entered = deferred();
      const resume = deferred();
      const first = runLifecycleCli(
        "start",
        ["--no-open"],
        io,
        {},
        {
          ...deps,
          sleep: () => {
            entered.resolve();
            return resume.promise;
          },
        },
      );
      try {
        await Promise.race([entered.promise, first]);
        expect(await runLifecycleCli("status", [], io, {}, deps)).toBe(0);
        expect(out.join("")).toContain("Readiness is unconfirmed");
        expect(out.join("")).not.toContain("Keiko UI running");
        expect(out.join("")).not.toContain("Keiko UI is running");
        const queued = runLifecycleCli(
          action,
          action === "stop" ? [] : ["--no-open"],
          io,
          {},
          {
            ...deps,
            sleep: async () => {
              listen();
              resume.resolve();
              await first;
              if (command === "replaced") {
                const path = join(deps.cwd ?? "", ".keiko", "ui.pid");
                rmSync(path);
                writeExclusivePidFile(path, PID, "de".repeat(16));
              }
            },
          },
        );
        expect(await queued).toBe(command === "replaced" ? 1 : 0);
        expect(out.join("")).toContain("Waiting for the current Keiko command");
        expect(alive()).toBe(command !== "stop");
        expect(spawnFn).toHaveBeenCalledOnce();
        if (command === "replaced")
          expect(io.err).toHaveBeenCalledWith(expect.stringContaining("changed while waiting"));
        else expect(io.err).not.toHaveBeenCalled();
      } finally {
        listen();
        resume.resolve();
        await first;
      }
    },
  );

  it("says that a stop waits for the upgrade of the saved data", async () => {
    const { io, deps, out, alive, listen } = concurrentLaunch();
    const entered = deferred();
    const resume = deferred();
    const paused = {
      ...deps,
      sleep: (): Promise<void> => {
        entered.resolve();
        return resume.promise;
      },
    };
    const first = runLifecycleCli("start", ["--no-open"], io, {}, paused);
    try {
      await Promise.race([entered.promise, first]);
      const state = join(deps.cwd ?? "", ".keiko");
      const launchId = readPidRecord(join(state, "ui.pid"))?.launchId ?? "";
      // The record of a UI process whose upgrade is at work.
      writeFileSync(join(state, "ui.starting"), `${launchId} ${"1".padStart(16, "0")} 0120000u\n`);
      const sleep = async (): Promise<void> => {
        listen();
        resume.resolve();
        await first;
      };
      expect(await runLifecycleCli("stop", [], io, {}, { ...deps, sleep })).toBe(0);
      expect(out.join("")).toContain("Your command continues when it is done.");
      expect(alive()).toBe(false);
    } finally {
      listen();
      resume.resolve();
      await first;
    }
  });
});
