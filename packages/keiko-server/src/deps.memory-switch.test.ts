// #4214: the operator's central memory switch is resolved once at startup into the deps graph, an
// unrecognized value fails closed, and the person's switch changes the live deps graph at runtime.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildUiHandlerDeps } from "./deps.js";
import { memoryEffectivelyEnabled, memoryEnablement } from "./memory-enablement.js";
import { createInMemoryUiStore } from "./store/index.js";
import { API_ROUTES, type RouteContext } from "./routes.js";
import { mockRequest, mockResponse } from "./_support.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";

const directories: string[] = [];

afterEach(() => {
  resetServerLogger();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function directory(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "keiko-memory-switch-")));
  directories.push(path);
  return path;
}

function build(extraEnv: Record<string, string>): ReturnType<typeof buildUiHandlerDeps> {
  return buildUiHandlerDeps({
    env: { KEIKO_STATE_DIR: directory(), KEIKO_OS_KEYCHAIN: "off", ...extraEnv },
    configPath: undefined,
    evidenceDir: directory(),
    store: createInMemoryUiStore(),
  });
}

async function health(deps: ReturnType<typeof build>): Promise<unknown> {
  const ctx: RouteContext = {
    req: mockRequest(),
    res: mockResponse().res,
    params: {},
    correlationId: "memory-switch-health",
    url: new URL("http://localhost/api/health"),
  };
  const route = API_ROUTES.find((candidate) => candidate.pattern === "/api/health");
  if (route === undefined) throw new TypeError("Missing health route");
  const result = await route.handler(ctx, deps);
  return (result as { readonly body: { readonly memoryEnablement?: unknown } }).body
    .memoryEnablement;
}

describe("KEIKO_MEMORY at startup", () => {
  it.each([
    [{}, "on", true],
    [{ KEIKO_MEMORY: "on" }, "on", true],
    [{ KEIKO_MEMORY: "OFF" }, "off", false],
    [{ KEIKO_MEMORY: "off" }, "off", false],
    [{ KEIKO_MEMORY: "disabled" }, "invalid", false],
    [{ KEIKO_MEMORY: "" }, "invalid", false],
  ] as const)("resolves %j to %s once, effective %s", async (env, operator, effective) => {
    const deps = build({ ...env });
    try {
      expect(deps.memoryOperatorSwitch).toBe(operator);
      expect(memoryEffectivelyEnabled(deps)).toBe(effective);
      expect(memoryEnablement(deps).operator).toBe(operator);
      expect(await health(deps)).toMatchObject({
        operator,
        effective: effective ? "on" : "off",
      });
    } finally {
      await deps.dispose?.();
    }
  });

  it("does not read the environment again after startup", async () => {
    const env: Record<string, string> = { KEIKO_MEMORY: "off" };
    const deps = buildUiHandlerDeps({
      env,
      configPath: undefined,
      evidenceDir: directory(),
      store: createInMemoryUiStore(),
    });
    try {
      env.KEIKO_MEMORY = "on";
      expect(deps.memoryOperatorSwitch).toBe("off");
      expect(memoryEffectivelyEnabled(deps)).toBe(false);
    } finally {
      await deps.dispose?.();
    }
  });

  it("lets the person's switch change the running deps graph", async () => {
    const deps = build({});
    try {
      expect(memoryEffectivelyEnabled(deps)).toBe(true);
      deps.store.writeMemoryPersonSetting(false);
      expect(memoryEffectivelyEnabled(deps)).toBe(false);
      expect(await health(deps)).toMatchObject({
        operator: "on",
        person: "off",
        effective: "off",
        decidedBy: "person",
      });
    } finally {
      await deps.dispose?.();
    }
  });
});
