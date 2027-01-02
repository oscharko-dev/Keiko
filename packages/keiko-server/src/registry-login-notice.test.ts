import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { claimRegistryLoginNotice, registryLoginObserver } from "./registry-login-notice.js";
import type { RouteContext } from "./routes.js";

const correlationId = "corr-registry-login";

async function put(
  deps: Parameters<typeof claimRegistryLoginNotice>[1],
  data: object = {},
): Promise<unknown> {
  const req = Readable.from([Buffer.from(JSON.stringify(data))]) as unknown as IncomingMessage;
  Object.assign(req, { method: "PUT", headers: { "content-type": "application/json" } });
  const result = await claimRegistryLoginNotice({ req, correlationId } as RouteContext, deps);
  return result.body;
}

async function displayed(
  deps: Parameters<typeof claimRegistryLoginNotice>[1],
  kind: string,
): Promise<void> {
  const answer = await put(deps);
  expect(answer).toMatchObject({ notice: { kind } });
  const { notice } = answer as { notice: { id: string } };
  expect(typeof notice.id).toBe("string");
  expect(await put(deps, { shown: notice.id })).toEqual({ notice: null });
}

it("offers the notice once per registry across windows and restarts, with empty markers and closed evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notice-"));
  try {
    const activityLog = createBufferedServerLogSink();
    const deps = { uiDbPath: join(dir, "app.db"), activityLog };
    const base = "http://fixture.example.test/packages/";

    const login = registryLoginObserver(deps, base, correlationId);
    login("internal-http");
    login("internal-http");
    await displayed(deps, "internal-http");
    expect(await put(deps)).toEqual({ notice: null });
    registryLoginObserver(deps, base, correlationId)("internal-http");
    expect(await put(deps)).toEqual({ notice: null });
    registryLoginObserver(deps, base + "other/")("internal-http");
    await displayed(deps, "internal-http");
    login("https-required");
    await displayed(deps, "https-required");
    const names = readdirSync(dir);
    expect(names).toHaveLength(2);
    for (const name of names) {
      expect(name).toMatch(/^registry-login-[a-f0-9]{64}\.seen$/u);
      expect(statSync(join(dir, name)).size).toBe(0);
    }
    vi.resetModules();
    const restarted = await import("./registry-login-notice.js");
    restarted.registryLoginObserver(deps, base)("internal-http");
    const fresh = Readable.from([Buffer.from("{}")]) as unknown as IncomingMessage;
    Object.assign(fresh, { method: "PUT", headers: { "content-type": "application/json" } });
    expect(
      (
        await restarted.claimRegistryLoginNotice(
          { req: fresh, correlationId } as RouteContext,
          deps,
        )
      ).body,
    ).toEqual({ notice: null });
    const first = activityLog.events[0];
    if (first === undefined) throw new Error("No login evidence");
    expect(first).toMatchObject({
      op: "workspace.registry-login",
      correlationId,
      extra: { kind: "internal-http" },
    });
    expectActivityLogProof("workspace.registry-login.line", formatActivityLogProofLine(first));
    expect(JSON.stringify(activityLog.events)).not.toContain("fixture");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps responding with a body-free decision when it cannot remember the notice", async () => {
  const activityLog = createBufferedServerLogSink();
  const deps = { uiDbPath: join(tmpdir(), randomUUID(), "app.db"), activityLog };
  registryLoginObserver(deps, "http://fixture.example.test/")("internal-http");
  await displayed(deps, "internal-http");
  registryLoginObserver(deps, "http://fixture.example.test/")("internal-http");
  expect(await put(deps)).toEqual({ notice: null });
  expect(activityLog.events.at(-1)).toMatchObject({
    op: "workspace.registry-login",
    errorKind: "internal",
    extra: { kind: "storage-unavailable" },
  });
  const failure = activityLog.events.at(-1);
  if (failure === undefined) throw new Error("Missing storage evidence");
  expect(JSON.stringify(failure)).not.toContain(dirname(deps.uiDbPath));
  expect(typeof failure.extra?.failureKind).toBe("string");
  expectActivityLogProof("workspace.registry-login.line", formatActivityLogProofLine(failure));
  expect(await put({})).toEqual({ notice: null });
});

it("recovers a lost offer without giving it to two windows, and refuses forged acknowledgements", async () => {
  const activityLog = createBufferedServerLogSink();
  const deps = { uiDbPath: ":memory:", activityLog };
  const source = registryLoginObserver(deps, "http://fixture.example.test/");
  source("internal-http");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(100);
    const first = await put(deps);
    expect(first).toMatchObject({ notice: { kind: "internal-http" } });
    expect(await put(deps)).toEqual({ notice: null });
    expect(await put(deps, { shown: "foreign" })).toEqual({ notice: null });
    expect(await put(deps, { shown: 123 })).toHaveProperty("error");
    expect(await put(deps, { padding: "x".repeat(300) })).toHaveProperty("error");
    vi.setSystemTime(60_100);
    await displayed(deps, "internal-http");
    source("internal-http");
    expect(await put(deps)).toEqual({ notice: null });
  } finally {
    vi.useRealTimers();
  }
});

it("prioritises required changes and leases no other information while an info card is open", async () => {
  const deps = { uiDbPath: ":memory:", activityLog: createBufferedServerLogSink() };
  const someone = registryLoginObserver(deps, "http://another.example.test/");
  someone("internal-http");
  someone("https-required");
  await displayed(deps, "https-required");
  expect(await put(deps, { refused: true })).toEqual({ notice: null });
  await displayed(deps, "internal-http");
});

it("continues offering a second registry when one window is already showing the refusal", async () => {
  const deps = { uiDbPath: ":memory:", activityLog: createBufferedServerLogSink() };
  const classify = registryLoginObserver(deps, "http://priority.example.test/");
  classify("internal-http");
  classify("https-required");
  expect(await put(deps)).toMatchObject({ notice: { kind: "https-required" } });
  await displayed(deps, "internal-http");
});
