import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createCodingToolNativeSettlementFacet } from "./codingToolNativeEffect.js";
import { buildOpenCodeLaunchProfile } from "./opencodeLaunchProfile.js";
import {
  decideOpenCodeNativePolicy,
  type OpenCodeNativePolicyDecision,
} from "./opencodeNativePolicy.js";
import {
  keikoSearchRipgrepResolution,
  recordOpenCodeRipgrepResolution,
  ripgrepLaunchEnvironment,
  ripgrepNativePath,
} from "./opencodeRipgrepLaunch.js";
import { createGeneratedOpenCodeV2Plugins } from "./opencodeRuntimeAdapter.js";
import type { OpenCodeToolIsolation } from "./opencodeToolIsolation.js";

// A native run on Windows searches with Keiko's own search. OpenCode's grep and glob start rg.exe,
// which application control may refuse and which does not run inside Keiko's sandbox. macOS, Linux
// and the mapped profiles keep what they had.

const SEARCH_TOOLS = ["keiko_workspace_discover", "keiko_repository_search"] as const;
const ISOLATIONS: readonly OpenCodeToolIsolation[] = ["sandbox", "standalone"];
const GEOMETRY = {
  contextWindowTokens: 65_536,
  maxInputTokens: 61_440,
  maxOutputTokens: 4_096,
} as const;

function launch(toolIsolation: OpenCodeToolIsolation | undefined): {
  readonly permissions: readonly unknown[];
  readonly agents: unknown;
} {
  const profile = buildOpenCodeLaunchProfile({
    executable: "/managed/opencode",
    stateRoot: "/private/run",
    toolProfile: "native",
    contextGeometry: GEOMETRY,
    toolIsolation,
    randomBytes: () => Buffer.alloc(32, 7),
  });
  if (!profile.ok) throw new Error("expected native launch profile");
  const config = profile.configValue as { permissions?: unknown; agents?: unknown };
  return { permissions: config.permissions as readonly unknown[], agents: config.agents };
}

const rule = (action: string, effect: string): Readonly<Record<string, string>> => ({
  action,
  resource: "*",
  effect,
});

describe("the tools a native Windows run searches with", () => {
  it.each(ISOLATIONS)("registers Keiko's two search tools in a %s run", (isolation) => {
    const plugins = createGeneratedOpenCodeV2Plugins("native", false, false, isolation);
    for (const tool of SEARCH_TOOLS) expect(plugins.keiko_native_delivery).toContain(tool);
    expect(plugins.keiko_native_context).toContain("keiko_repository_search");
    expect(plugins.keiko_native_context).toContain("no grep and no glob tool");
  });

  it("registers no search tool and names none on macOS and Linux", () => {
    const plugins = createGeneratedOpenCodeV2Plugins("native");
    for (const tool of SEARCH_TOOLS) {
      expect(plugins.keiko_native_delivery).not.toContain(tool);
      expect(plugins.keiko_native_context).not.toContain(tool);
    }
  });

  it.each(ISOLATIONS)("offers no grep and no glob to any agent of a %s run", (isolation) => {
    const { permissions, agents } = launch(isolation);
    expect(permissions).toEqual(
      expect.arrayContaining([rule("grep", "deny"), rule("glob", "deny")]),
    );
    // The read-only explore agent denies every tool it was not granted, so it is granted these.
    expect(agents).toMatchObject({
      explore: { permissions: SEARCH_TOOLS.map((tool) => rule(tool, "allow")) },
    });
  });

  // Windows' mapped profile has no isolation: it keeps its governed tools exactly.
  it("changes nothing in the mapped profile", () => {
    const mapped = createGeneratedOpenCodeV2Plugins("direct");
    expect(createGeneratedOpenCodeV2Plugins("direct", false, false, undefined)).toBe(mapped);
    expect(Object.keys(mapped).sort()).toEqual(["keiko_governed_tools", "keiko_native_context"]);
    expect(mapped.keiko_native_context).not.toContain("no grep and no glob tool");
  });

  it("leaves OpenCode's own search alone on macOS and Linux", () => {
    const { permissions, agents } = launch(undefined);
    expect(JSON.stringify(permissions)).not.toMatch(/"(grep|glob)"/u);
    expect(agents).toBeUndefined();
  });
});

describe("a grep or glob request that still arrives", () => {
  let workspace = "";
  beforeAll(() => {
    workspace = mkdtempSync(join(tmpdir(), "keiko-native-winsearch-"));
    mkdirSync(join(workspace, "src"));
  });
  afterAll(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  function decide(
    permission: "grep" | "glob",
    keikoSearch: boolean | undefined,
  ): OpenCodeNativePolicyDecision {
    return decideOpenCodeNativePolicy({
      mode: "autonomous-delivery",
      workspaceRoot: workspace,
      nowMs: 0,
      keikoSearch,
      request: { permission, resources: ["needle"], runId: "run", sessionID: "ses_search" },
    });
  }

  it.each(["grep", "glob"] as const)("refuses %s where Keiko searches", (permission) => {
    const decision = decide(permission, true);
    expect(decision.effect).toBe("deny");
    expect(JSON.stringify(decision)).toContain("keiko_repository_search");
  });

  it.each(["grep", "glob"] as const)("allows %s where OpenCode searches", (permission) => {
    expect(decide(permission, undefined).effect).toBe("allow");
  });
});

describe("ripgrep in a run that searches with Keiko", () => {
  const resolution = keikoSearchRipgrepResolution("windows-x64");

  it("resolves nothing and records why, without a path", () => {
    const write = vi.fn();
    recordOpenCodeRipgrepResolution({ write }, "run-search-0001", true, resolution);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[0]).toMatchObject({
      level: "info",
      correlationId: "run-search-0001",
      extra: {
        targetKey: "win32-x64",
        outcome: "skipped",
        reason: "keiko-search",
        layout: "none",
        toolProfile: "native",
      },
    });
  });

  it("keeps every real PATH directory, also one that holds an rg", () => {
    const tools = mkdtempSync(join(tmpdir(), "keiko-rg-person-"));
    try {
      writeFileSync(join(tools, "rg"), "the person's own");
      writeFileSync(join(tools, "rg.exe"), "the person's own");
      const path = ["", "relative", tools].join(delimiter);
      expect(ripgrepLaunchEnvironment({ PATH: path }, resolution, true)?.PATH).toBe(tools);
      expect(ripgrepNativePath(path, resolution)).toBe(tools);
      expect(ripgrepLaunchEnvironment({ LANG: "de" }, resolution, true)).toEqual({ LANG: "de" });
    } finally {
      rmSync(tools, { recursive: true, force: true });
    }
  });
});

describe("a search tool call of a native run", () => {
  it("is left to the facade that served it", () => {
    const counted = vi.fn();
    const facet = createCodingToolNativeSettlementFacet(counted);
    for (const [index, tool] of SEARCH_TOOLS.entries()) {
      const call = { messageId: "msg_1", callId: `call_${String(index)}`, tool };
      expect(facet.settled({ ...call, state: "succeeded" }), tool).toBe("duplicate");
    }
    expect(counted).not.toHaveBeenCalled();
  });
});
