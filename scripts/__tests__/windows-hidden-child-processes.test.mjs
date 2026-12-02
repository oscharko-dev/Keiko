// Regression guard for #4531, #4597, #4621 and #4624. On Windows the Keiko server owns no console,
// so every console program it starts without `windowsHide` gets a console window of its own: Git,
// run commands and helpers flashed terminal windows open and closed. Each fix covered one call site
// and the defect came back through the next one. This guard reads every product source that imports
// `node:child_process` and requires each start to carry `windowsHide`, unless the start is listed
// below as one that cannot reach Windows or receives `windowsHide` from a typed caller.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHILD_PROCESS_STARTS = new Set([
  "exec",
  "execFile",
  "execFileSync",
  "execSync",
  "fork",
  "spawn",
  "spawnSync",
]);
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|mjs|cjs|js)$/u;
const TEST_ONLY_SOURCE =
  /(?:\.test\.|\.d\.ts$|\/__tests__\/|\/testing\/|\/test-support\/|TestSupport\.ts$|\.fixture\.|\/opencodeFunctionalHarness\/)/u;
const UNFOLLOWABLE_IMPORT =
  /(?:import\s+(?:\*\s+as\s+)?\w+\s+from|export\s*\{[^}]*\}\s*from|require\(|import\()\s*["'](?:node:)?child_process["']/u;
const HIDDEN_OPTION = /\bwindowsHide\s*:(?!\s*false\b)/u;

// Closed register of starts that do not carry `windowsHide` themselves. It may only shrink: a start
// that is added, moved into a Windows path or loses its typed caller fails this guard. `starts`
// counts the calls of the imported binding in that file that carry no `windowsHide`.
const UNHIDDEN_START_REGISTER = [
  {
    file: "packages/keiko-cli/src/lifecycle.ts",
    binding: "spawn",
    starts: 1,
    reason: "options come from browserOpenerSpawnOptions, which on Windows sets windowsHide",
  },
  {
    file: "packages/keiko-cli/src/portable-macos-activation.ts",
    binding: "execFile",
    starts: 1,
    reason: "macOS only: activates the app bundle",
  },
  {
    file: "packages/keiko-cli/src/ui-process-identity.ts",
    binding: "spawnSync",
    starts: 2,
    reason: "POSIX only: /bin/ps and /usr/bin/ps; Windows reads the command line natively",
  },
  {
    file: "packages/keiko-sandbox/src/darwin-git.ts",
    binding: "spawnSync",
    starts: 1,
    reason: "macOS only: /usr/bin/xcrun",
  },
  {
    file: "packages/keiko-sandbox/src/runtime.ts",
    binding: "spawn",
    starts: 3,
    reason: "Linux only: the namespace runtime launcher",
  },
  {
    file: "packages/keiko-security/src/macos-keychain.ts",
    binding: "execFileSync",
    starts: 2,
    reason: "macOS only: /usr/bin/security",
  },
  {
    file: "packages/keiko-security/src/secret-vault.ts",
    binding: "execFileSync",
    starts: 1,
    reason: "macOS only: the keychain command runner",
  },
  {
    file: "packages/keiko-server/src/coding-app-session/launcherBrowser.ts",
    binding: "spawn",
    starts: 1,
    reason: "Linux only: the browser branch; the Windows opener sets windowsHide",
  },
  {
    file: "packages/keiko-server/src/coding-runtime/devLaneRuntimeProcessBackend.ts",
    binding: "spawn",
    starts: 1,
    reason: "macOS and Linux only: Windows runs go through the native supervisor backend",
  },
  {
    file: "packages/keiko-server/src/coding-runtime/nativeRuntimeProcessBackend.ts",
    binding: "spawn",
    starts: 1,
    reason: "spreads NativeRuntimeHelperSpawnOptions, whose windowsHide is typed true",
  },
  {
    file: "packages/keiko-server/src/coding-runtime/secureWorkspaceTextReadPlatformNode.ts",
    binding: "execFile",
    starts: 1,
    reason: "macOS only: /usr/bin/codesign",
  },
  {
    file: "packages/keiko-server/src/editor/dap/debugLaunchContext.ts",
    binding: "spawnSync",
    starts: 2,
    reason: "Linux only: bubblewrap",
  },
  {
    file: "packages/keiko-server/src/editor/lsp/lspNodeAdapter.ts",
    binding: "spawn",
    starts: 1,
    reason: "pass-through for options that the adapter builds with windowsHide",
  },
  {
    file: "packages/keiko-server/src/native-file-dialog/adapter.ts",
    binding: "spawn",
    starts: 1,
    reason: "pass-through for options that the dialog adapter builds with windowsHide",
  },
  {
    file: "packages/keiko-tools/src/exec.ts",
    binding: "spawn",
    starts: 1,
    reason: "pass-through for SpawnOptions, whose windowsHide is typed true",
  },
];

function productSourceFiles(root) {
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (SOURCE_FILE.test(entry.name)) files.push(relative(root, path).split(sep).join("/"));
    }
  };
  const packages = safeIsDirectory(join(root, "packages"))
    ? readdirSync(join(root, "packages"))
    : [];
  for (const pkg of packages) {
    const source = join(root, "packages", pkg, "src");
    if (safeIsDirectory(source)) walk(source);
  }
  if (safeIsDirectory(join(root, "src"))) walk(join(root, "src"));
  return files.filter((file) => !TEST_ONLY_SOURCE.test(`/${file}`)).sort();
}

function safeIsDirectory(path) {
  try {
    readdirSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}

// Whole-line comments only: they hold prose such as "spawn() returning" that is no call.
function withoutCommentLines(text) {
  return text
    .split("\n")
    .map((line) => (/^\s*(?:\/\/|\/\*|\*)/u.test(line) ? "" : line))
    .join("\n");
}

function childProcessBindings(text) {
  const bindings = new Map();
  const imports = /import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["']/gu;
  for (const match of text.matchAll(imports)) {
    for (const part of match[1].split(",")) {
      const named = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/u.exec(part);
      if (named !== null && CHILD_PROCESS_STARTS.has(named[1])) {
        bindings.set(named[2] ?? named[1], named[1]);
      }
    }
  }
  return bindings;
}

function callArguments(text, openParen) {
  let depth = 0;
  for (let index = openParen; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(openParen + 1, index);
    }
  }
  return text.slice(openParen + 1);
}

/** Every start in one source that does not carry `windowsHide`, grouped by imported binding. */
function unhiddenStarts(text) {
  const code = withoutCommentLines(text).replace(
    /import\s*\{[^}]*\}\s*from\s*["'](?:node:)?child_process["'];?/gu,
    "",
  );
  if (UNFOLLOWABLE_IMPORT.test(code)) return new Map([["<unfollowable import>", 1]]);
  const unhidden = new Map();
  for (const [local, imported] of childProcessBindings(text)) {
    for (const call of code.matchAll(new RegExp(`(?<![\\w.$])${local}\\s*\\(`, "gu"))) {
      const openParen = call.index + call[0].length - 1;
      if (HIDDEN_OPTION.test(callArguments(code, openParen))) continue;
      unhidden.set(imported, (unhidden.get(imported) ?? 0) + 1);
    }
  }
  return unhidden;
}

/** Each difference between the product sources and the register, as a readable line. */
function hiddenStartViolations(root, register) {
  const found = new Map();
  for (const file of productSourceFiles(root)) {
    for (const [binding, starts] of unhiddenStarts(readFileSync(join(root, file), "utf8"))) {
      found.set(`${file} ${binding}`, starts);
    }
  }
  const violations = [];
  const registered = new Map(register.map((entry) => [`${entry.file} ${entry.binding}`, entry]));
  for (const [key, starts] of found) {
    const entry = registered.get(key);
    if (entry === undefined)
      violations.push(`${key}: ${String(starts)} start(s) without windowsHide`);
    else if (entry.starts !== starts) {
      violations.push(
        `${key}: ${String(starts)} unhidden start(s), register says ${String(entry.starts)}`,
      );
    }
  }
  for (const key of registered.keys()) {
    if (!found.has(key)) violations.push(`${key}: stale register entry, remove it`);
  }
  return violations.sort();
}

const fixtureRoots = [];

function fixtureRepository(files) {
  const root = mkdtempSync(join(tmpdir(), "keiko-hidden-starts-"));
  fixtureRoots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Windows child processes start without a console window (#4624)", () => {
  it("finds every product start hidden or registered", () => {
    expect(hiddenStartViolations(REPO_ROOT, UNHIDDEN_START_REGISTER)).toEqual([]);
  });

  it("rejects a Git start without windowsHide, the shape behind #4531 and #4624", () => {
    const root = fixtureRepository({
      "packages/demo/src/git.ts": [
        'import { execFileSync, spawn as nodeSpawn } from "node:child_process";',
        'execFileSync("git", ["status"], { stdio: "ignore" });',
        'nodeSpawn("git", ["rev-parse"], { windowsHide: false });',
      ].join("\n"),
    });
    expect(hiddenStartViolations(root, [])).toEqual([
      "packages/demo/src/git.ts execFileSync: 1 start(s) without windowsHide",
      "packages/demo/src/git.ts spawn: 1 start(s) without windowsHide",
    ]);
  });

  it("accepts hidden starts and ignores comments and test-only sources", () => {
    const root = fixtureRepository({
      "packages/demo/src/git.ts": [
        'import { type ChildProcess, spawn } from "node:child_process";',
        "// spawn() returning is not a call",
        'export const child: ChildProcess = spawn("git", ["status"], {',
        '  stdio: ["ignore", "pipe", "pipe"],',
        "  windowsHide: true,",
        "});",
      ].join("\n"),
      "packages/demo/src/git.test.ts":
        'import { spawn } from "node:child_process";\nspawn("git", []);',
      "packages/demo/src/test-support/git.ts":
        'import { spawn } from "node:child_process";\nspawn("git", []);',
    });
    expect(hiddenStartViolations(root, [])).toEqual([]);
  });

  it("rejects an import it cannot follow", () => {
    const root = fixtureRepository({
      "src/run.ts": 'import * as childProcess from "node:child_process";\nvoid childProcess;',
    });
    expect(hiddenStartViolations(root, [])).toEqual([
      "src/run.ts <unfollowable import>: 1 start(s) without windowsHide",
    ]);
  });

  it("keeps the register closed: a stale or miscounted entry fails", () => {
    const root = fixtureRepository({
      "src/run.ts": 'import { spawn } from "node:child_process";\nspawn("ps", [], { env: {} });',
    });
    const entry = { file: "src/run.ts", binding: "spawn", starts: 2, reason: "fixture" };
    const gone = { file: "src/gone.ts", binding: "spawn", starts: 1, reason: "fixture" };
    expect(hiddenStartViolations(root, [entry, gone])).toEqual([
      "src/gone.ts spawn: stale register entry, remove it",
      "src/run.ts spawn: 1 unhidden start(s), register says 2",
    ]);
  });
});
