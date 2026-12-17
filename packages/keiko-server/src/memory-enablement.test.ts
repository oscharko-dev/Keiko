import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { mockRequest, mockResponse } from "./_support.js";
import { buildUiHandlerDeps } from "./deps.js";
import {
  handleGetMemoryEnablement,
  handlePutMemoryEnablement,
} from "./memory-enablement-handlers.js";
import {
  memoryEnablement,
  memoryLearningState,
  resolveMemoryOperatorSwitch,
} from "./memory-enablement.js";
import type { RouteContext } from "./routes.js";

const directories: string[] = [];

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stateDirectory(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-memory-enablement-"));
  directories.push(dir);
  return dir;
}

function enablementRequest(body = "", query = ""): RouteContext {
  return {
    req: mockRequest({ body }),
    res: mockResponse().res,
    params: {},
    correlationId: "test-memory-enablement",
    url: new URL(`http://localhost/api/memory/enablement${query}`),
  };
}

function start(
  dir: string,
  value?: string,
): {
  readonly deps: ReturnType<typeof buildUiHandlerDeps>;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
} {
  const log = createBufferedServerLogSink();
  return {
    log,
    deps: buildUiHandlerDeps({
      env: { KEIKO_STATE_DIR: dir, KEIKO_OS_KEYCHAIN: "off", KEIKO_MEMORY: value },
      uiDbPath: join(dir, "ui.sqlite"),
      evidenceDir: join(dir, "evidence"),
      configPath: undefined,
      activityLog: log,
    }),
  };
}

describe("memory enablement", () => {
  it.each([
    [undefined, "on"],
    [" ON ", "on"],
    [" OFF ", "off"],
    ["", "invalid"],
    ["0", "invalid"],
    ["enabled", "invalid"],
  ] as const)("resolves %s to %s", (raw, expected) => {
    expect(resolveMemoryOperatorSwitch(raw)).toBe(expected);
  });

  it("reports invalid operator configuration at startup and keeps the person subordinate", async () => {
    const raw = "invalid-synthetic-operator-value";
    const { deps, log } = start(stateDirectory(), raw);
    try {
      expect(handleGetMemoryEnablement(enablementRequest("", "?chat=on"), deps)).toMatchObject({
        status: 200,
        body: {
          operator: "invalid",
          person: true,
          chat: true,
          effective: false,
          decidedBy: "operator",
        },
      });
      const event = log.events.find((line) => line.op === "memory.switch.operator.resolved");
      expect(event).toMatchObject({ level: "warn", extra: { state: "invalid" } });
      if (event === undefined) throw new Error("Missing operator Activity Log row");
      const line = formatActivityLogProofLine(event);
      expectActivityLogProof("memory.switch.operator.resolved.line", line);
      expect(line).not.toContain(raw);
      expect(
        (await handlePutMemoryEnablement(enablementRequest('{"enabled":true}'), deps)).body,
      ).toMatchObject({ person: true, effective: false, decidedBy: "operator" });
    } finally {
      await deps.dispose?.();
    }
  });

  it("keeps queued learning when the operator switch is unreadable, and drops it only when off", () => {
    const off = start(stateDirectory(), "off");
    const invalid = start(stateDirectory(), "enabled");
    const on = start(stateDirectory());
    try {
      expect(memoryLearningState(off.deps)).toBe("off");
      expect(memoryLearningState(invalid.deps)).toBe("operator-invalid");
      expect(memoryEnablement(invalid.deps).effective).toBe(false);
      expect(memoryLearningState(on.deps)).toBe("on");
    } finally {
      for (const { deps } of [off, invalid, on]) deps.store.close();
    }
  });

  it("persists the person's decision across a restart and records the committed change", async () => {
    const dir = stateDirectory();
    const { deps, log } = start(dir);
    try {
      expect(
        handleGetMemoryEnablement(enablementRequest("", "?chat=off"), deps).body,
      ).toMatchObject({ effective: false, decidedBy: "chat" });
      expect(
        (await handlePutMemoryEnablement(enablementRequest('{"enabled":"false"}'), deps)).status,
      ).toBe(400);
      expect(memoryEnablement(deps).person).toBe(true);
      expect(
        (await handlePutMemoryEnablement(enablementRequest('{"enabled":false}'), deps)).body,
      ).toMatchObject({ person: false, effective: false, decidedBy: "person" });
      const event = log.events.find((line) => line.op === "memory.switch.person.changed");
      expect(event).toMatchObject({
        extra: { previous: true, current: false },
        correlationId: "test-memory-enablement",
      });
      if (event === undefined) throw new Error("Missing person Activity Log row");
      expectActivityLogProof(
        "memory.switch.person.changed.line",
        formatActivityLogProofLine(event),
      );
    } finally {
      await deps.dispose?.();
    }
    const reopened = start(dir);
    try {
      expect(memoryEnablement(reopened.deps).person).toBe(false);
    } finally {
      await reopened.deps.dispose?.();
    }
  });
});
