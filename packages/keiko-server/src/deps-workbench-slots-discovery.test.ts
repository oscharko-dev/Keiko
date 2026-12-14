import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PARALLEL_SESSION_LIMIT_ENV } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";

// Codex review of #4681: every Workbench slot repeated the OpenCode installation discovery on the
// synchronous startup path, which reads and hashes the same runtime executable once per slot. The
// discovery is counted at its single entry point; it must run once whatever the limit.
const laneDiscovery = vi.hoisted(() => ({ calls: 0 }));
vi.mock("./coding-runtime/runtimeLaneDiscovery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./coding-runtime/runtimeLaneDiscovery.js")>();
  return {
    ...actual,
    discoverRuntimeLane: (
      ...input: Parameters<typeof actual.discoverRuntimeLane>
    ): ReturnType<typeof actual.discoverRuntimeLane> => {
      laneDiscovery.calls += 1;
      return actual.discoverRuntimeLane(...input);
    },
  };
});

const open: UiHandlerDeps[] = [];

function tmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

beforeEach(() => {
  laneDiscovery.calls = 0;
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((deps) => deps.dispose?.() ?? Promise.resolve()));
});

describe("OpenCode installation discovery across Workbench slots", () => {
  it.each([1, 5, 16])("discovers the installation once at a limit of %i", (limit) => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: tmp("ev-workbench-discovery-"),
      env: { [PARALLEL_SESSION_LIMIT_ENV]: String(limit) },
      uiDbPath: join(tmp("ui-workbench-discovery-"), "keiko-ui.db"),
    });
    open.push(deps);

    if (limit === 1) expect(deps.workbenchSelection).toBeUndefined();
    else expect(deps.workbenchSelection).toBeDefined();
    for (let slot = 1; slot < limit; slot += 1) {
      expect(deps.workbenchSelection?.(slot)).toBeDefined();
    }
    expect(deps.workbenchSelection?.(limit)).toBeUndefined();
    expect(laneDiscovery.calls).toBe(1);
  });
});
