import { ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runLifecycleCli, type LifecycleCliDeps } from "./lifecycle.js";
import type { UiStartupSign } from "./ui-startup-progress.js";

const ROOT_PID = 424_242;
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function answer(kind: 4 | 5, launchId: string): Buffer {
  const pid = Buffer.alloc(kind === 4 ? 4 : 0);
  if (kind === 4) pid.writeUInt32LE(ROOT_PID);
  const header = Buffer.alloc(12);
  header.write("KRS1");
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(kind, 6);
  header.writeUInt32LE(pid.length + launchId.length, 8);
  return Buffer.concat([header, pid, Buffer.from(launchId)]);
}

interface Owner {
  readonly spawnFn: NonNullable<LifecycleCliDeps["spawnFn"]>;
  readonly launchId: () => string;
  readonly grantSeconds: () => string | undefined;
  readonly ended: () => boolean;
}

/** The native owner of an installed app: it admits the UI process, and ends it with its channel. */
function nativeOwner(): Owner {
  const child = new ChildProcess();
  const control = new PassThrough();
  const response = new PassThrough();
  let env: NodeJS.ProcessEnv = {};
  let ended = false;
  let committed = false;
  Object.defineProperty(child, "pid", { value: 777_777 });
  Object.assign(child, { stdio: [null, null, null, control, response], unref: vi.fn() });
  const launchId = (): string => env.KEIKO_UI_LAUNCH_ID ?? "";
  control.on("data", (packet: Buffer) => {
    const admission = packet.subarray(0, 4).toString() === "KRP1";
    committed ||= !admission;
    response.write(answer(admission ? 4 : 5, launchId()));
  });
  control.once("finish", () => {
    ended = !committed;
    Object.assign(child, { exitCode: 0 });
    child.emit("exit", 0, null);
  });
  return {
    spawnFn: (_command, _args, options): ChildProcess => {
      env = options.env ?? {};
      return child;
    },
    launchId,
    grantSeconds: () => env.KEIKO_START_TIMEOUT_SECS,
    ended: () => ended,
  };
}

async function startApp(
  sign: (seconds: number) => UiStartupSign | undefined,
  healthyFromSeconds: number,
  args: readonly string[] = [],
): Promise<{ code: number; out: string; seconds: number; owner: Owner }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-owned-start-")));
  roots.push(root);
  const owner = nativeOwner();
  let now = 0;
  let out = "";
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const deps: LifecycleCliDeps = {
    cwd: root,
    platform: () => "darwin",
    nativeUiRuntime: {
      launcherPath: "/fixture/Keiko",
      supervisorPath: "/fixture/supervisor",
      supervisorSha256: "c".repeat(64),
      nodePath: "/fixture/node",
      cliBinPath: "/fixture/cli.js",
      staticRoot: "/fixture/static",
    },
    spawnFn: owner.spawnFn,
    isPortAvailable: () => Promise.resolve(true),
    isProcessAlive: () => !owner.ended(),
    killProcess: vi.fn(),
    verifyLaunchIdentity: () => true,
    readStartupSign: () => sign(now / 1_000),
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    fetchImpl: () =>
      now >= healthyFromSeconds * 1_000
        ? Promise.resolve(
            Response.json({ version: KEIKO_PRODUCT_VERSION, launchId: owner.launchId() }),
          )
        : Promise.reject(new Error("connection refused")),
  };
  const io = { out: (text: string): void => void (out += text), err: vi.fn() };
  const code = await runLifecycleCli("start", ["--no-open", ...args], io, {}, deps);
  return { code, out, seconds: now / 1_000, owner };
}

const upgradeUntil =
  (end: number) =>
  (seconds: number): UiStartupSign => ({
    token: String(Math.floor(Math.min(seconds, end))),
    horizonMs: 120_000,
    upgrading: true,
  });

describe("the start of an installed app that its native owner holds", () => {
  it("lets an upgrade of the saved data finish and then takes the UI process over", async () => {
    const started = await startApp(upgradeUntil(Infinity), 400);
    expect(started.code).toBe(0);
    expect(started.owner.ended()).toBe(false);
    expect(started.owner.grantSeconds()).toBe("900");
    expect(started.out).toContain("bringing your saved data up to date");
  });

  it("ends an upgrade that stopped working", async () => {
    const started = await startApp(upgradeUntil(60), Infinity);
    expect(started.code).toBe(1);
    expect(started.owner.ended()).toBe(true);
    expect(started.seconds).toBeGreaterThanOrEqual(180);
    expect(started.seconds).toBeLessThan(190);
  });

  it("keeps a shorter limit that the person chose", async () => {
    const started = await startApp(() => undefined, Infinity, ["--start-timeout", "5"]);
    expect(started.code).toBe(1);
    expect(started.owner.ended()).toBe(true);
    expect(started.owner.grantSeconds()).toBe("5");
    expect(started.seconds).toBeLessThan(10);
  });
});
