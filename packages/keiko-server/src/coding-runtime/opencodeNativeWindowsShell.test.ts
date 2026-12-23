import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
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
  mkdirSync(join(workspace, ".keiko"));
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  symlinkSync(join(workspace, ".keiko"), join(workspace, "settings"), "junction");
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
    "npm run test:unit",
    "npm test -- src/app.test.ts",
    "node --test src/app.test.js",
    "go vet ./...",
    "git -C src status --porcelain",
    "git log -5 --stat --since=2.weeks",
    "git blame -L 1,10 src/app.ts",
    "git branch --show-current",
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
    "git grep token",
    "git grep -nOcalc x",
    "git grep -iOcalc x",
    "git grep --open-files-in-pa=calc x",
    "git grep --untr token",
    "git grep --no-ind token",
    "git blame --contents .env README.md",
    "git diff --no-ind a b",
    "git diff --output=x",
    "git show HEAD:.env",
    "git diff HEAD -- .env",
    "git diff -- .e*",
    "git diff :(glob)**/.env",
    "git log -p -- config/.env.local",
    "git config --list",
    "git remote -v",
    "node --test .env",
    "node --test .keiko/keiko.config.json",
    String.raw`node --test C:\Users\me\.aws\credentials`,
    String.raw`pytest -c C:\Users\me\.pypirc`,
    String.raw`npx eslint ..\..\other\file.js`,
    String.raw`go vet C:\other\...`,
    "npm test -- --rootDir=C:\\",
    "node --test **/*",
    "cd .keiko && npm test",
    "git diff \u201cC:/Users/me/a\u201d \u201cC:/Users/me/b\u201d",
    "git log (type x)",
    "git diff .env.",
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

describe("a link to a protected file on Windows", () => {
  it("asks before a check that reads through it", () => {
    expect(effectOn("win32", "node --test settings/keiko.config.json")).toBe("ask");
  });
});
