import { createGeneratedOpenCodeV2Plugins } from "./opencodeRuntimeAdapter.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runHasShell } from "./codingToolFacade.js";
import { buildOpenCodeLaunchProfile } from "./opencodeLaunchProfile.js";
import { openCodeNativeContextGuidance } from "./opencodeNativeContext.js";
import { decideOpenCodeNativePolicy } from "./opencodeNativePolicy.js";

// Step 1 of OpenCode's own tools on Windows: while the sandbox helper runs, a native run has no
// shell and no formatter; Keiko's verifier runs the project's checks. One fact, read everywhere.

let workspace = "";
beforeAll(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-noshell-")));
});
afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
});

function decide(
  shellWithheld: boolean,
  line: string,
): ReturnType<typeof decideOpenCodeNativePolicy> {
  return decideOpenCodeNativePolicy({
    mode: "autonomous-delivery",
    workspaceRoot: workspace,
    nowMs: 0,
    shellWithheld,
    request: {
      permission: "shell",
      resources: [line],
      runId: "run",
      sessionID: "ses_shell",
    },
  });
}

function launchConfig(toolIsolation: "sandbox" | "standalone"): {
  readonly formatter: unknown;
  readonly permissions: readonly Readonly<Record<string, string>>[];
} {
  const profile = buildOpenCodeLaunchProfile({
    executable: "/managed/opencode",
    stateRoot: "/private/run",
    contextGeometry: {
      contextWindowTokens: 200_000,
      maxInputTokens: 168_000,
      maxOutputTokens: 32_000,
    },
    toolProfile: "native",
    mode: "autonomous-delivery",
    toolIsolation,
  });
  if (!profile.ok) throw new Error("expected a launch profile");
  return JSON.parse(profile.config) as ReturnType<typeof launchConfig>;
}

describe("a sandboxed native run", () => {
  it("refuses every shell line, also in Full access, and names the verifier", () => {
    const decision = decide(true, "npm test");
    expect(decision.effect).toBe("deny");
    expect(decision.effect === "deny" && decision.message).toContain("keiko_verification");
    expect(decide(false, "npm test").effect).toBe("allow");
  });

  it("offers no shell tool and runs no formatter", () => {
    const withheld = launchConfig("sandbox");
    expect(withheld.permissions).toContainEqual({ action: "shell", resource: "*", effect: "deny" });
    expect(withheld.formatter).toBe(false);
    const offered = launchConfig("standalone");
    expect(offered.permissions.some((rule) => rule.action === "shell")).toBe(false);
    expect(offered.formatter).not.toBe(false);
  });

  it("tells the model to verify with keiko_verification and promises it no shell", () => {
    const withheld = openCodeNativeContextGuidance("native-without-shell");
    expect(withheld).toContain("This session has no shell");
    expect(withheld).toContain("keiko_verification");
    expect(withheld).not.toMatch(/your shell|shell commands|Shell fetch/u);
    expect(openCodeNativeContextGuidance("native")).toContain("your shell");
  });

  it("counts as a run without a shell", () => {
    expect(runHasShell({ toolProfile: "native", toolIsolation: "sandbox" })).toBe(false);
    expect(runHasShell({ toolProfile: "native" })).toBe(true);
  });
});

describe("the plugins of a native run", () => {
  it("carry guidance without a shell only where the run has none", () => {
    const sandboxed = createGeneratedOpenCodeV2Plugins("native", false, false, "sandbox");
    const standalone = createGeneratedOpenCodeV2Plugins("native", false, false, "standalone");
    const native = createGeneratedOpenCodeV2Plugins("native");
    expect(sandboxed.keiko_native_context).toContain("no shell");
    expect(standalone.keiko_native_context).toContain("your shell");
    expect(standalone.keiko_native_context).not.toContain("no shell");
    expect(standalone.keiko_native_policy).toBe(native.keiko_native_policy);
  });
});
