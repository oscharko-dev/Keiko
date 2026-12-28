import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { windowsAliasingSpelling } from "./opencodeNativePaths.js";
import {
  decideOpenCodeNativePolicy,
  type OpenCodeNativePolicyDecision,
  type OpenCodeNativePolicyRequest,
} from "./opencodeNativePolicy.js";

// Without a kernel boundary, only these rules stand between a spelling and the file Windows opens
// for it (#3897): a name the policy judged as harmless must not be another file to NTFS.

describe("a spelling Windows reads as another name", () => {
  it.each([
    ["an alternate data stream", "src/app.ts:hidden"],
    ["the default stream of a file", String.raw`C:\repo\notes.txt::$DATA`],
    ["a drive-relative path", "C:repo\\app.ts"],
    ["a drive-relative parent", "C:..\\app.ts"],
    ["a path rooted on the current drive", String.raw`\repo\app.ts`],
    ["a device namespace", String.raw`\\?\C:\repo\app.ts`],
    ["a device namespace with slashes", "//./C:/repo/app.ts"],
    ["a trailing dot", "src/app.ts."],
    ["a trailing space in a folder", "docs /app.ts"],
    ["a trailing space in a file name", "src/app.ts "],
    ["a device name", "src/NUL"],
    ["a device name with an extension", "src/com1.txt"],
  ])("refuses %s", (_label, resource) => {
    expect(windowsAliasingSpelling(resource)).toBe(true);
  });

  it.each([
    "src/app.ts",
    "./src/app.ts",
    "../sibling/app.ts",
    String.raw`C:\repo\src\app.ts`,
    "c:/repo/src/app.ts",
    String.raw`\\server\share\repo\app.ts`,
    ".env.example",
    "console.ts",
    "src/component.tsx",
  ])("keeps the plain spelling %s", (resource) => {
    expect(windowsAliasingSpelling(resource)).toBe(false);
  });
});

describe("the native policy on Windows", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  let workspace = "";

  beforeAll(() => {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-winpaths-")));
    mkdirSync(join(workspace, "src"));
    writeFileSync(join(workspace, "src", "app.ts"), "export {};\n");
  });
  afterAll(() => {
    rmSync(workspace, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  });

  function decide(
    permission: string,
    resources: readonly string[],
    extra: Partial<OpenCodeNativePolicyRequest> = {},
  ): OpenCodeNativePolicyDecision {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    return decideOpenCodeNativePolicy({
      mode: "autonomous-delivery",
      workspaceRoot: workspace,
      nowMs: 0,
      request: {
        permission,
        resources,
        sessionId: "session",
        ...extra,
      } as OpenCodeNativePolicyRequest,
    });
  }

  it.each(["read", "edit", "list"])(
    "refuses %s of an aliasing spelling, also in Full access",
    (permission) => {
      expect(decide(permission, ["src/app.ts:hidden"])).toMatchObject({
        effect: "deny",
        reason: "path-unresolvable",
      });
    },
  );

  it.each(["glob", "grep"])("refuses a %s below an aliasing folder", (permission) => {
    expect(decide(permission, ["TODO: fix"], { searchPath: "src./" })).toMatchObject({
      effect: "deny",
      reason: "path-unresolvable",
    });
  });

  it("leaves a search pattern with a colon alone", () => {
    expect(decide("grep", ["TODO: fix"], { searchPath: "src" }).effect).toBe("allow");
  });

  it.each([
    ["read", "skill://customize-opencode/SKILL.md"],
    ["skill", "my-plugin:review"],
    ["subagent", "explore: find."],
  ])("does not judge the name in a %s as a file spelling", (permission, resource) => {
    expect(decide(permission, [resource])).not.toMatchObject({ reason: "path-unresolvable" });
  });

  it("admits the plain spelling", () => {
    expect(decide("read", ["src/app.ts"]).effect).toBe("allow");
  });
});
