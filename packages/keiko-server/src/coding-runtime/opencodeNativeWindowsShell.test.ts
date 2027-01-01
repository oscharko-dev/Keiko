import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  decideOpenCodeNativePolicy,
  type OpenCodeNativePolicyDecision,
} from "./opencodeNativePolicy.js";

// Windows has no kernel boundary behind a line Keiko lets run unasked (#3897): in a Supervised
// workspace only the project's own checks and reading Git commands go without a question there.

const platform = Object.getOwnPropertyDescriptor(process, "platform");
let workspace = "";

beforeAll(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-winshell-")));
  mkdirSync(join(workspace, "src"));
  mkdirSync(join(workspace, ".git"));
  mkdirSync(join(workspace, ".keiko"));
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  symlinkSync(join(workspace, ".keiko"), join(workspace, "settings"), "junction");
  // Where `cd` lands differs by shell: cmd reads `up\\sub` as up/sub, Git Bash as upsub.
  mkdirSync(join(workspace, "up", "sub", "child"), { recursive: true });
  mkdirSync(join(workspace, "upsub"));
  symlinkSync(join(workspace, ".keiko"), join(workspace, "upsub", "child"), "junction");
});
afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
});
afterEach(() => {
  if (platform !== undefined) Object.defineProperty(process, "platform", platform);
});

function effectOn(
  os: NodeJS.Platform,
  line: string,
  workdir?: string,
  projectScriptsTrusted = true,
): OpenCodeNativePolicyDecision["effect"] {
  Object.defineProperty(process, "platform", { ...platform, value: os });
  return decideOpenCodeNativePolicy({
    mode: "supervised-coding",
    workspaceRoot: workspace,
    nowMs: 0,
    projectScriptsTrusted,
    request: {
      permission: "shell",
      resources: [line],
      shellLines: [line],
      ...(workdir === undefined ? {} : { shellDirectories: [workdir] }),
      runId: "run",
      sessionID: "ses_shell",
    },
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
    "git --no-pager status --porcelain",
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
    String.raw`git log --since=\" -p --output=C:/Users/me/x --since=\"`,
    String.raw`git diff .\./other.yaml README.md`,
    String.raw`git diff -- .e\nv`,
    String.raw`node --test .e\nv`,
    "git -C src status",
    "git --git-dir evil status",
    "git -c core.quotepath=false log",
    "cd #x\ngit diff . Desktop",
    "git status # later",
    "git log %AGENT:1= %--output=.git/config",
    "git diff %AGENT:1=README.md ..%/secret",
    "git log --format=x,--output=package.json",
    "git diff --color=never,--no-index,C:/Users/a/x,README.md",
    "git diff README.md,--no-index",
    'git diff ".e""nv"',
    "git log > C:/Users/me/x",
    "cd .keiko && node --test keiko.config.json",
    "cd settings && node --test keiko.config.json",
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

describe("what the permission question leaves out on Windows", () => {
  it.each([".keiko", "settings", "..", "C:/Users/me"])(
    "asks before a check run from %s",
    (workdir) => {
      expect(effectOn("win32", "node --test keiko.config.json", workdir)).toBe("ask");
    },
  );

  it("runs a check from a folder of the task without a question", () => {
    expect(effectOn("win32", "npm test", "src")).toBe("allow");
  });

  it("asks when the call was not seen", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const decision = decideOpenCodeNativePolicy({
      mode: "supervised-coding",
      workspaceRoot: workspace,
      nowMs: 0,
      request: {
        permission: "shell",
        resources: ["npm test"],
        runId: "run",
        sessionID: "ses_shell",
      },
    });
    expect(decision.effect).toBe("ask");
  });
});

describe("outside a repository on Windows", () => {
  it("asks before Git compares folders", () => {
    rmSync(join(workspace, ".git"), { recursive: true });
    expect(effectOn("win32", "git diff . src")).toBe("ask");
    mkdirSync(join(workspace, ".git"));
  });
});

describe("a project check on Windows without the person's script trust", () => {
  // A project check runs the project's own code with the person's rights: it asks until the person
  // has said that they trust the project's scripts. Reading Git runs no project code.
  it.each(["npm test", "npm run lint", "node --test", "cd src && npm test", "mvn test"])(
    "asks for %s",
    (line) => {
      expect(effectOn("win32", line, undefined, false)).toBe("ask");
      expect(effectOn("win32", line, undefined, true)).toBe("allow");
      expect(effectOn("darwin", line, undefined, false)).toBe("allow");
    },
  );

  it("still reads the repository without a question", () => {
    expect(effectOn("win32", "git status", undefined, false)).toBe("allow");
  });

  it("checks a pipeline of reads from its original directory", () => {
    expect(effectOn("win32", "git status | git status", undefined, false)).toBe("allow");
  });
});

describe("a program planted in the folder a Windows command runs in", () => {
  // cmd looks in the current folder before the program path.
  afterEach(() => {
    for (const name of ["git.cmd", "npm.bat", "gradlew.bat", join("src", "git.exe")])
      rmSync(join(workspace, name), { force: true });
  });

  it.each([
    ["git.cmd", "git status", undefined],
    ["npm.bat", "npm test", undefined],
    [join("src", "git.exe"), "git status", "src"],
    [join("src", "git.exe"), "cd src && git status", undefined],
  ])("makes the call ask when %s lies there", (file, line, workdir) => {
    writeFileSync(join(workspace, file), "");
    expect(effectOn("win32", line, workdir)).toBe("ask");
  });

  it("does not use a pipeline's directory change to clear a program in the original folder", () => {
    writeFileSync(join(workspace, "git.cmd"), "");
    expect(effectOn("win32", "cd src | git status", undefined, false)).toBe("ask");
    expect(effectOn("win32", "cd src && git status", undefined, false)).toBe("allow");
  });

  it("asks when a later read's directory depends on the shell's list semantics", () => {
    expect(effectOn("win32", "cd src || git status", undefined, false)).toBe("ask");
  });

  it.each([String.raw`cd up\sub && cd child && npm test`, String.raw`cd up\sub && npm test`])(
    "asks for %s, where the shells would not end in the same folder",
    (line) => {
      expect(effectOn("win32", line)).toBe("ask");
    },
  );

  it.each(["cd src ^&& git status", "cd src &&&& git status"])(
    "asks about nonliteral success-chain syntax in %s",
    (line) => {
      expect(effectOn("win32", line, undefined, false)).toBe("ask");
    },
  );

  it("keeps the project's own build wrapper", () => {
    writeFileSync(join(workspace, "gradlew.bat"), "");
    expect(effectOn("win32", "gradlew test")).toBe("allow");
  });
});

describe("a Windows line that changes into a folder that is not there", () => {
  it.each([
    "cd nosuch\nnode --test settings/x.json",
    "cd nosuch & node --test settings/x.json",
    "cd src src && npm test",
  ])("asks for %j", (line) => {
    expect(effectOn("win32", line)).toBe("ask");
  });
});
