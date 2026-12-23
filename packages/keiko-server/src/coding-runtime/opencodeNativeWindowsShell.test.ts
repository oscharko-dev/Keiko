import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  decideOpenCodeNativePolicy,
  type OpenCodeNativePolicyDecision,
  type OpenCodeNativePolicyRequest,
} from "./opencodeNativePolicy.js";

// Windows has no kernel boundary behind a line Keiko lets run unasked (#3897): in a Supervised
// workspace only the project's own checks and reading Git commands go without a question there.

const platform = Object.getOwnPropertyDescriptor(process, "platform");
let workspace = "";

beforeAll(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-winshell-")));
  mkdirSync(join(workspace, "src"));
});
afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
});
afterEach(() => {
  if (platform !== undefined) Object.defineProperty(process, "platform", platform);
});

function effectOn(os: NodeJS.Platform, line: string): OpenCodeNativePolicyDecision["effect"] {
  Object.defineProperty(process, "platform", { ...platform, value: os });
  return decideOpenCodeNativePolicy({
    mode: "supervised-coding",
    workspaceRoot: workspace,
    nowMs: 0,
    request: {
      permission: "shell",
      resources: [line],
      sessionId: "session",
    } as OpenCodeNativePolicyRequest,
  }).effect;
}

describe("a Supervised shell line on Windows", () => {
  it.each([
    "npm test",
    "npm run lint",
    "npx vitest run",
    "node --test",
    "cd src && npm test",
    String.raw`cd .\src && npm test`,
    "mvn test",
    "git status",
    "git diff HEAD^ -- src",
    "git log origin/main..HEAD --oneline",
    "git show HEAD:src/app.ts",
  ])("runs %s without a question", (line) => {
    expect(effectOn("win32", line)).toBe("allow");
  });

  it.each([
    "cat .npmrc",
    "cat .keiko/keiko.config.json",
    "type .npmrc",
    "rg secret",
    "find . -name x",
    "echo hello",
    "node src/tool.js",
    "npm install",
    "npm run deploy",
    "npm test && cat .npmrc",
    String.raw`git diff C:\Users\me\.npmrc NUL`,
    String.raw`git diff "C:\Users\me\.npmrc" NUL`,
    "git diff ^C:/Users/me/.npmrc NUL",
    String.raw`git diff %USERPROFILE%\.npmrc NUL`,
    String.raw`git diff ..\..\.npmrc NUL`,
    "git diff src,C:/Users/me/.npmrc",
    String.raw`git diff \Users\me\.npmrc NUL`,
    "git diff ~/.npmrc NUL",
    "git diff --no-index a b",
    "git grep --untracked token",
    "git grep --no-index token",
  ])("asks before %s", (line) => {
    expect(effectOn("win32", line)).toBe("ask");
  });

  it.each(["cat .npmrc", "rg secret", "node src/tool.js", "git grep --untracked token"])(
    "leaves macOS as it is: %s runs without a question",
    (line) => {
      expect(effectOn("darwin", line)).toBe("allow");
    },
  );
});
