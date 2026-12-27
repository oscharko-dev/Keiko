import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import type { SecurityLogEvent } from "@oscharko-dev/keiko-security";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { runLifecycleCli } from "./lifecycle.js";
import { UI_LAUNCH_ID_FLAG, writeExclusivePidFile } from "./state-paths.js";

const LAUNCH_ID = "ab".repeat(16);
const OWN_PORT = "23461";
const PROBE_ADDRESS = `http://localhost:${OWN_PORT}`;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

type HealthFetch = (url: string, init?: RequestInit) => Promise<Response>;

interface FixtureOptions {
  readonly commandLine?: string;
  readonly fetchImpl?: HealthFetch;
  readonly isProcessAlive?: () => boolean;
}

function statusFixture(options: FixtureOptions = {}): {
  readonly run: (
    command: "start" | "status",
    args: readonly string[],
  ) => ReturnType<typeof runLifecycleCli>;
  readonly output: string[];
  readonly errors: string[];
  readonly fetchImpl: ReturnType<typeof vi.fn<HealthFetch>>;
  readonly activity: SecurityLogEvent[];
  readonly root: string;
} {
  const root = mkdtempSync(join(tmpdir(), "keiko-status-endpoint-"));
  roots.push(root);
  const stateDir = join(root, ".keiko");
  mkdirSync(stateDir);
  writeExclusivePidFile(join(stateDir, "ui.pid"), 12345, LAUNCH_ID, true);
  const output: string[] = [];
  const errors: string[] = [];
  const activity: SecurityLogEvent[] = [];
  const fetchImpl = vi.fn<HealthFetch>(options.fetchImpl ?? ownHealth);
  return {
    output,
    errors,
    fetchImpl,
    activity,
    root,
    run: (command, args) =>
      runLifecycleCli(
        command,
        args,
        { out: (line) => output.push(line), err: (line) => errors.push(line) },
        { KEIKO_STATE_DIR: stateDir },
        {
          cwd: root,
          homedir: () => root,
          isProcessAlive: options.isProcessAlive ?? ((): boolean => true),
          verifyLaunchIdentity: () => true,
          readCommandLine: () => options.commandLine,
          fetchImpl,
          securityLogSink: { write: (event) => activity.push(event) },
        },
      ),
  };
}

function ownHealth(url: string): Promise<Response> {
  if (url !== `${PROBE_ADDRESS}/api/health`) return Promise.reject(new Error("not listening"));
  return Promise.resolve(healthResponse(LAUNCH_ID));
}

function healthResponse(launchId: string): Response {
  return Response.json({
    status: "ok",
    version: KEIKO_PRODUCT_VERSION,
    launchId,
    diagnostics: {
      readiness: "degraded",
      reasons: ["level-silent"],
      writer: "production-file",
      lostEvents: 2,
    },
  });
}

describe("the running Keiko's lifecycle address", () => {
  it.each([{ args: [] }, { args: ["--port", "23462"] }])(
    "uses the tracked address for status ($args)",
    async ({ args }) => {
      const { run, output, errors, fetchImpl, activity } = statusFixture({
        commandLine: `Keiko app.js ui --port ${OWN_PORT} --host localhost ${UI_LAUNCH_ID_FLAG} ${LAUNCH_ID}`,
      });
      expect(await run("status", args)).toBe(0);
      expect(errors).toEqual([]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls[0]?.[0]).toBe(`${PROBE_ADDRESS}/api/health`);
      expect(fetchImpl.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
      expect(output.join("")).toContain(`Keiko UI is running on ${PROBE_ADDRESS}`);
      expect(output.join("")).toContain(
        "Diagnostic evidence: degraded (level-silent); lost events: 2.",
      );
      const event = activity.find(({ op }) => op === "cli.lifecycle.status-projected");
      if (event === undefined) throw new Error("Missing lifecycle status evidence");
      const persisted = expectActivityLogProof(
        "cli.lifecycle.status-projected.endpoint",
        formatActivityLogProofLine(event),
      );
      expect(typeof persisted.correlationId).toBe("string");
      expect(persisted).toMatchObject({
        outcome: "reported",
        endpointSource: "tracked-process",
      });
      expect(JSON.stringify(persisted)).not.toContain(PROBE_ADDRESS);
    },
  );

  it("uses the same address for a second start", async () => {
    const { run, output, errors, fetchImpl } = statusFixture({
      commandLine: `Keiko app.js ui --port ${OWN_PORT} --host localhost ${UI_LAUNCH_ID_FLAG} ${LAUNCH_ID}`,
    });
    expect(await run("start", ["--port", "23462", "--no-open"])).toBe(0);
    expect(errors).toEqual([]);
    expect(output.join("")).toContain(`Keiko UI already running on ${PROBE_ADDRESS}`);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("withholds the address and diagnostic evidence of a different launch", async () => {
    const { run, output, activity } = statusFixture({
      fetchImpl: () => Promise.resolve(healthResponse("cd".repeat(16))),
    });
    expect(await run("status", ["--port", "23462"])).toBe(0);
    expect(output.join("")).toContain("Keiko UI address could not be confirmed");
    expect(output.join("")).toContain("the health answer did not come from the tracked Keiko");
    const event = activity.find(({ op }) => op === "cli.lifecycle.status-projected");
    expect(typeof event?.correlationId).toBe("string");
    expect(event?.errorKind).toBe("conflict");
    expect(event?.extra).toMatchObject({ outcome: "identity-unverified" });
  });

  it("reports no address when another launch answers on the tracked one", async () => {
    const { run, output } = statusFixture({
      commandLine: `Keiko app.js ui --port ${OWN_PORT} --host localhost ${UI_LAUNCH_ID_FLAG} ${LAUNCH_ID}`,
      fetchImpl: () => Promise.resolve(healthResponse("cd".repeat(16))),
    });
    expect(await run("status", [])).toBe(0);
    expect(output.join("")).toContain("Keiko UI address could not be confirmed");
    expect(output.join("")).not.toContain("Diagnostic evidence: degraded");
  });

  it.each([
    {
      health: "answers",
      answer: (): Promise<Response> => Promise.resolve(healthResponse(LAUNCH_ID)),
      line: "Diagnostic evidence: unknown (the health answer did not come from the tracked Keiko).",
      commandLine: undefined,
    },
    {
      health: "is unreachable",
      answer: (): Promise<Response> => Promise.reject(new Error("not listening")),
      line: "Diagnostic evidence: unknown (health check unavailable).",
      // A tracked address is otherwise reported even while its health is unreachable.
      commandLine: `Keiko app.js ui --port ${OWN_PORT} --host localhost ${UI_LAUNCH_ID_FLAG} ${LAUNCH_ID}`,
    },
  ])(
    "reports no address when the launch is replaced while its health $health",
    async ({ answer, line, commandLine }) => {
      let pidFile = "";
      const fixture = statusFixture({
        ...(commandLine === undefined ? {} : { commandLine }),
        fetchImpl: () => {
          rmSync(pidFile);
          writeExclusivePidFile(pidFile, 12346, "cd".repeat(16), true);
          return answer();
        },
      });
      pidFile = join(fixture.root, ".keiko", "ui.pid");
      expect(await fixture.run("status", ["--port", OWN_PORT])).toBe(0);
      expect(fixture.output.join("")).toContain("Keiko UI address could not be confirmed");
      expect(fixture.output.join("")).toContain(line);
    },
  );

  it.each([
    { answerer: "an equally old Keiko", launchId: undefined, line: "Keiko UI is running on" },
    { answerer: "a newer launch", launchId: LAUNCH_ID, line: "address could not be confirmed" },
  ])("matches a record without a launch id against $answerer", async ({ launchId, line }) => {
    const fixture = statusFixture({
      fetchImpl: () =>
        Promise.resolve(Response.json({ status: "ok", version: KEIKO_PRODUCT_VERSION, launchId })),
    });
    const pidFile = join(fixture.root, ".keiko", "ui.pid");
    rmSync(pidFile);
    writeExclusivePidFile(pidFile, 12345);
    expect(await fixture.run("status", ["--port", OWN_PORT])).toBe(0);
    expect(fixture.output.join("")).toContain(line);
  });

  it("reports no address when a native app exits while its health is read", async () => {
    let alive = true;
    const fixture = statusFixture({
      isProcessAlive: () => alive,
      fetchImpl: () => {
        alive = false;
        return Promise.resolve(healthResponse(LAUNCH_ID));
      },
    });
    const pidFile = join(fixture.root, ".keiko", "ui.pid");
    rmSync(pidFile);
    writeExclusivePidFile(pidFile, 12345, LAUNCH_ID, true, true);
    expect(await fixture.run("status", ["--port", OWN_PORT])).toBe(0);
    expect(fixture.output.join("")).toContain("Keiko UI address could not be confirmed");
  });

  it("keeps the tracked address when its health endpoint is temporarily unavailable", async () => {
    const { run, output, activity } = statusFixture({
      commandLine: `Keiko app.js ui --port ${OWN_PORT} --host localhost ${UI_LAUNCH_ID_FLAG} ${LAUNCH_ID}`,
      fetchImpl: () => Promise.reject(new Error("not listening")),
    });
    expect(await run("status", [])).toBe(0);
    expect(output.join("")).toContain(`Keiko UI is running on ${PROBE_ADDRESS}`);
    expect(output.join("")).toContain("Diagnostic evidence: unknown");
    const event = activity.find(({ op }) => op === "cli.lifecycle.status-projected");
    expect(event?.errorKind).toBe("unavailable");
    expect(event?.extra).toMatchObject({ outcome: "health-unavailable" });
  });

  it("reports a stopped process when it exits during the health read", async () => {
    let alive = true;
    const { run, output } = statusFixture({
      commandLine: `Keiko app.js ui --port ${OWN_PORT} --host localhost ${UI_LAUNCH_ID_FLAG} ${LAUNCH_ID}`,
      isProcessAlive: () => alive,
      fetchImpl: () => {
        alive = false;
        return Promise.reject(new Error("not listening"));
      },
    });
    expect(await run("status", [])).toBe(0);
    expect(output.join("")).toBe("Keiko UI is not running.\n");
  });

  it("can confirm a requested endpoint when the process command line is unavailable", async () => {
    const { run, output } = statusFixture({ fetchImpl: ownHealth });
    expect(await run("status", ["--host", "localhost", "--port", OWN_PORT])).toBe(0);
    expect(output.join("")).toContain(`Keiko UI is running on ${PROBE_ADDRESS}`);
  });
});
