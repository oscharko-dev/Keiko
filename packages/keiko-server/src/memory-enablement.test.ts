// #4214: the operator's central memory switch, the person's own switch and the Chat's opt-out.
// Each can only narrow; the effective state is their conjunction and the API names who decided.

import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEnablementWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { isMemoryEnablementHealth } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import {
  handleGetMemoryEnablement,
  handlePutMemoryEnablement,
} from "./memory-enablement-handlers.js";
import {
  memoryEffectivelyEnabled,
  memoryEnablement,
  memoryEnablementHealth,
  memoryTurnEnabled,
  resolveAndLogMemoryOperatorSwitch,
  resolveMemoryOperatorSwitch,
} from "./memory-enablement.js";
import { API_ROUTES, STREAMING, type RouteContext } from "./routes.js";
import { createInMemoryUiStore } from "./store/index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";

afterEach(() => {
  resetServerLogger();
});

function deps(extra: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    ...extra,
  };
}

function context(body = "", query = ""): RouteContext {
  return {
    correlationId: "corr-memory-enablement",
    req: Readable.from([Buffer.from(body)]) as RouteContext["req"],
    res: {} as RouteContext["res"],
    params: {},
    url: new URL(`http://127.0.0.1/api/memory/enablement${query}`),
  };
}

describe("resolveMemoryOperatorSwitch", () => {
  it("is on when absent and reads on and off in any case", () => {
    expect(resolveMemoryOperatorSwitch(undefined)).toBe("on");
    expect(resolveMemoryOperatorSwitch("on")).toBe("on");
    expect(resolveMemoryOperatorSwitch(" ON ")).toBe("on");
    expect(resolveMemoryOperatorSwitch("off")).toBe("off");
    expect(resolveMemoryOperatorSwitch("Off")).toBe("off");
  });

  it("fails closed on every other value, an empty one included", () => {
    for (const raw of ["", "  ", "0", "1", "false", "true", "disabled", "of", "off on"]) {
      expect(resolveMemoryOperatorSwitch(raw)).toBe("invalid");
    }
  });
});

describe("memoryEnablement", () => {
  it("is on only when the operator, the person and the Chat all allow it", () => {
    const handlerDeps = deps({ memoryOperatorSwitch: "on" });
    expect(memoryEnablement(handlerDeps)).toEqual({
      operator: "on",
      person: true,
      effective: true,
      decidedBy: "none",
    });
    expect(memoryEnablement(handlerDeps, true)).toMatchObject({ chat: true, effective: true });
    expect(memoryEnablement(handlerDeps, false)).toMatchObject({
      chat: false,
      effective: false,
      decidedBy: "chat",
    });
  });

  it("treats a deployment that never set the switch as on", () => {
    expect(memoryEffectivelyEnabled(deps())).toBe(true);
    expect(memoryEnablement(deps())).toMatchObject({ operator: "on", effective: true });
  });

  it("is off whenever the operator switch is off or invalid, whatever the person chose", () => {
    for (const operator of ["off", "invalid"] as const) {
      const handlerDeps = deps({ memoryOperatorSwitch: operator });
      handlerDeps.store.writeMemoryPersonSetting(true);
      expect(memoryEnablement(handlerDeps, true)).toEqual({
        operator,
        person: true,
        chat: true,
        effective: false,
        decidedBy: "operator",
      });
      expect(memoryEffectivelyEnabled(handlerDeps)).toBe(false);
    }
  });

  it("is off when the person switched it off, and says so before the Chat", () => {
    const handlerDeps = deps({ memoryOperatorSwitch: "on" });
    handlerDeps.store.writeMemoryPersonSetting(false);
    expect(memoryEnablement(handlerDeps, false)).toEqual({
      operator: "on",
      person: false,
      chat: false,
      effective: false,
      decidedBy: "person",
    });
    expect(memoryEffectivelyEnabled(handlerDeps)).toBe(false);
  });

  it("names the operator before the person when both are off", () => {
    const handlerDeps = deps({ memoryOperatorSwitch: "off" });
    handlerDeps.store.writeMemoryPersonSetting(false);
    expect(memoryEnablement(handlerDeps).decidedBy).toBe("operator");
  });

  it("lets a turn use memory only when its own request and both switches allow it", () => {
    const handlerDeps = deps({ memoryOperatorSwitch: "on" });
    expect(memoryTurnEnabled(handlerDeps, undefined)).toBe(false);
    expect(memoryTurnEnabled(handlerDeps, { enabled: false })).toBe(false);
    expect(memoryTurnEnabled(handlerDeps, { enabled: true })).toBe(true);
    handlerDeps.store.writeMemoryPersonSetting(false);
    expect(memoryTurnEnabled(handlerDeps, { enabled: true })).toBe(false);
    expect(memoryTurnEnabled(deps({ memoryOperatorSwitch: "off" }), { enabled: true })).toBe(false);
  });

  it("projects closed health values the contract guard accepts", () => {
    const handlerDeps = deps({ memoryOperatorSwitch: "invalid" });
    const health = memoryEnablementHealth(handlerDeps);
    expect(health).toEqual({
      operator: "invalid",
      person: "on",
      effective: "off",
      decidedBy: "operator",
    });
    expect(isMemoryEnablementHealth(health)).toBe(true);
    expect(isMemoryEnablementHealth(memoryEnablementHealth(deps()))).toBe(true);
    expect(isMemoryEnablementHealth({ ...health, effective: "on" })).toBe(false);
    expect(isMemoryEnablementHealth({ ...health, extra: 1 })).toBe(false);
  });
});

describe("GET /api/health", () => {
  it("reports the effective memory state and its source with closed values", async () => {
    const health = API_ROUTES.find((route) => route.pattern === "/api/health");
    for (const [extra, expected] of [
      [{}, { operator: "on", person: "on", effective: "on", decidedBy: "none" }],
      [
        { memoryOperatorSwitch: "off" as const },
        { operator: "off", person: "on", effective: "off", decidedBy: "operator" },
      ],
      [
        { memoryOperatorSwitch: "invalid" as const },
        { operator: "invalid", person: "on", effective: "off", decidedBy: "operator" },
      ],
    ] as const) {
      const result = await health?.handler(context(), deps(extra));
      if (result === undefined || result === STREAMING) throw new TypeError("health response");
      expect((result.body as { memoryEnablement?: unknown }).memoryEnablement).toEqual(expected);
    }
    const personOff = deps();
    personOff.store.writeMemoryPersonSetting(false);
    const result = await health?.handler(context(), personOff);
    if (result === undefined || result === STREAMING) throw new TypeError("health response");
    expect((result.body as { memoryEnablement?: unknown }).memoryEnablement).toEqual({
      operator: "on",
      person: "off",
      effective: "off",
      decidedBy: "person",
    });
  });
});

describe("operator switch evidence", () => {
  it("records the resolved state once, an invalid value as a warning", () => {
    const sink = createBufferedServerLogSink();
    const resolve = (env: Record<string, string>): string =>
      resolveAndLogMemoryOperatorSwitch(env, "corr-start", sink);
    expect(resolve({ KEIKO_MEMORY: "off" })).toBe("off");
    expect(resolve({ KEIKO_MEMORY: "perhaps" })).toBe("invalid");
    expect(resolve({})).toBe("on");
    const lines = sink.events.filter(({ op }) => op === "memory.switch.operator.resolved");
    expect(lines.map((line) => line.level)).toEqual(["info", "warn", "info"]);
    const persisted = lines.map((line) =>
      expectActivityLogProof(
        "memory.switch.operator.resolved.line",
        formatActivityLogProofLine(line),
      ),
    );
    expect(persisted).toMatchObject([
      { state: "off", correlationId: "corr-start" },
      { state: "invalid", correlationId: "corr-start" },
      { state: "on", correlationId: "corr-start" },
    ]);
  });
});

describe("memory enablement routes", () => {
  it("reads the three inputs, the result and who decided", () => {
    const handlerDeps = deps({ memoryOperatorSwitch: "on" });
    expect(handleGetMemoryEnablement(context(), handlerDeps)).toEqual({
      status: 200,
      body: { operator: "on", person: true, effective: true, decidedBy: "none" },
    });
    expect(handleGetMemoryEnablement(context("", "?chat=off"), handlerDeps).body).toEqual({
      operator: "on",
      person: true,
      chat: false,
      effective: false,
      decidedBy: "chat",
    });
    expect(handleGetMemoryEnablement(context("", "?chat=on"), handlerDeps).body).toMatchObject({
      chat: true,
      effective: true,
    });
  });

  it("refuses an unknown chat value instead of guessing", () => {
    const result = handleGetMemoryEnablement(context("", "?chat=maybe"), deps());
    expect(result.status).toBe(400);
  });

  it("stores the person's decision and takes effect at once", async () => {
    const handlerDeps = deps({ memoryOperatorSwitch: "on" });
    const off = await handlePutMemoryEnablement(
      context(JSON.stringify({ enabled: false })),
      handlerDeps,
    );
    expect(off).toEqual({
      status: 200,
      body: { operator: "on", person: false, effective: false, decidedBy: "person" },
    });
    expect(handlerDeps.store.readMemoryPersonSetting()).toEqual({ enabled: false });
    expect(memoryEffectivelyEnabled(handlerDeps)).toBe(false);
    const on = await handlePutMemoryEnablement(
      context(JSON.stringify({ enabled: true })),
      handlerDeps,
    );
    expect((on.body as MemoryEnablementWire).effective).toBe(true);
  });

  it("keeps the person's decision while the operator switch overrules it", async () => {
    const handlerDeps = deps({ memoryOperatorSwitch: "off" });
    const result = await handlePutMemoryEnablement(
      context(JSON.stringify({ enabled: true })),
      handlerDeps,
    );
    expect(result.body).toEqual({
      operator: "off",
      person: true,
      effective: false,
      decidedBy: "operator",
    });
  });

  it("rejects malformed updates without changing anything", async () => {
    const handlerDeps = deps();
    for (const body of [
      "",
      "not json",
      "[]",
      "{}",
      '{"enabled":"yes"}',
      '{"enabled":true,"x":1}',
    ]) {
      const result = await handlePutMemoryEnablement(context(body), handlerDeps);
      expect(result.status).toBe(400);
    }
    expect(handlerDeps.store.readMemoryPersonSetting()).toBeUndefined();
  });

  it("records a change of the person's setting, old and new value only", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const handlerDeps = deps();
    await handlePutMemoryEnablement(context(JSON.stringify({ enabled: false })), handlerDeps);
    await handlePutMemoryEnablement(context(JSON.stringify({ enabled: false })), handlerDeps);
    const lines = sink.events.filter(({ op }) => op === "memory.switch.person.changed");
    expect(lines).toHaveLength(1);
    const [line] = lines;
    if (line === undefined) throw new Error("expected a memory.switch.person.changed line");
    const persisted = expectActivityLogProof(
      "memory.switch.person.changed.line",
      formatActivityLogProofLine(line),
    );
    expect(persisted).toMatchObject({
      op: "memory.switch.person.changed",
      correlationId: "corr-memory-enablement",
      previous: true,
      current: false,
    });
  });
});
