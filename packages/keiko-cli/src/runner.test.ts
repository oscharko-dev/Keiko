import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { SDK_VERSION } from "@oscharko-dev/keiko-sdk";

vi.mock("./lazy-modules.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lazy-modules.js")>();
  return {
    ...actual,
    loadServer: (): Promise<{
      createFileServerLogSink: () => { write: () => void };
    }> =>
      Promise.resolve({
        createFileServerLogSink: () => ({ write: (): void => undefined }),
      }),
  };
});

import { runCli, type CliIo } from "./runner.js";

const HERE = dirname(fileURLToPath(import.meta.url));
// Root product package.json sits three directories above this test file:
//   packages/keiko-cli/src/runner.test.ts → packages/keiko-cli/ → packages/ → <root>
const ROOT_PACKAGE_JSON = resolve(HERE, "..", "..", "..", "package.json");

interface Captured {
  readonly io: CliIo;
  readonly out: () => string;
  readonly err: () => string;
}

function makeIo(): Captured {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  return {
    io: {
      out: (text: string): void => {
        outChunks.push(text);
      },
      err: (text: string): void => {
        errChunks.push(text);
      },
    },
    out: (): string => outChunks.join(""),
    err: (): string => errChunks.join(""),
  };
}

function isPackageJson(value: unknown): value is { readonly version: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "version" in value &&
    typeof value.version === "string"
  );
}

// Reads the ROOT product package.json via an absolute path derived from this
// test file's location, so the assertion works whether `vitest` runs from the
// repo root (`npm test`) or from this package (`cd packages/keiko-cli && npm test`).
// The CLI surfaces the canonical SDK package version via `keiko --version`, so the assertion
// below guards against drift between the workspace SDK surface and the root package's version field.
function packageVersion(): string {
  const parsed: unknown = JSON.parse(readFileSync(ROOT_PACKAGE_JSON, "utf8"));
  if (!isPackageJson(parsed)) {
    throw new Error("package.json version is missing");
  }
  return parsed.version;
}

describe("runCli", () => {
  it("prints help and returns 0 when no args are given", () => {
    const c = makeIo();
    const code = runCli([], c.io);
    expect(code).toBe(0);
    expect(c.out()).toContain("keiko");
    expect(c.out()).toContain("--help");
    expect(c.out()).toContain("--version");
    expect(c.err()).toBe("");
  });

  it.each(["--help", "-h"])("prints help and returns 0 for %s", (flag) => {
    const c = makeIo();
    const code = runCli([flag], c.io);
    expect(code).toBe(0);
    expect(c.out().toLowerCase()).toContain("usage");
    expect(c.out()).toContain("Exit codes");
    expect(c.out()).not.toMatch(/keiko (?:memory|prompt-enhancer)\b/u);
    expect(c.out()).toContain(".keiko folder that Keiko does not recognise yet");
    expect(c.out()).toContain("--trust-folder");
    expect(c.out()).toContain("0");
    expect(c.out()).toContain("1");
    expect(c.out()).toContain("2");
    expect(c.err()).toBe("");
  });

  it.each(["--version", "-v"])("prints version and returns 0 for %s", (flag) => {
    const c = makeIo();
    const code = runCli([flag], c.io);
    expect(code).toBe(0);
    expect(SDK_VERSION).toBe(packageVersion());
    expect(c.out()).toBe(`keiko ${packageVersion()}\n`);
    expect(c.err()).toBe("");
  });

  it("lists the evidence subcommand in help", () => {
    const c = makeIo();
    const code = runCli(["--help"], c.io);
    expect(code).toBe(0);
    expect(c.out()).toContain("keiko evidence");
    expect(c.out()).toContain("keiko init");
    expect(c.out()).toContain("keiko doctor");
    expect(c.out()).toContain("keiko start|stop|status|restart");
    expect(c.out()).toContain("keiko task-workspace");
  });

  it("dispatches the doctor subcommand", async () => {
    const c = makeIo();
    const code = await runCli(["doctor"], c.io);
    expect(code).toBe(0);
    expect(c.out()).toContain("Keiko doctor");
  });

  // KEIKO-0230: the local-state audit was reachable only through `npm run audit:local-state`, which
  // needs the monorepo. The audience with a ~/.keiko tree to audit is exactly the audience without
  // it, so the compensating control the at-rest contract names was unreachable by everyone who
  // needed it. These pin the dispatch entry and the help line that make it reachable.
  it("lists the audit subcommand in help (KEIKO-0230)", () => {
    const c = makeIo();
    const code = runCli(["--help"], c.io);
    expect(code).toBe(0);
    expect(c.out()).toContain("keiko audit local-state");
  });

  it("dispatches audit local-state and fails closed when the auditor is not installed", async () => {
    const c = makeIo();
    // No KEIKO_LOCAL_STATE_AUDITOR: a packaged install always sets it from the bin entry, so its
    // absence means the auditor is genuinely missing. It must say so and exit non-zero rather than
    // print nothing and return 0 — a silent skip reads as "audited, nothing wrong".
    const code = await runCli(["audit", "local-state"], c.io, {});
    expect(code).toBe(1);
    expect(c.err()).toContain("KEIKO_LOCAL_STATE_AUDITOR");
  });

  it("rejects an unknown audit subcommand with a usage error", async () => {
    const c = makeIo();
    const code = await runCli(["audit", "everything"], c.io, {});
    expect(code).toBe(2);
    expect(c.err()).toContain("keiko audit local-state");
  });

  it("lists the launcher subcommand in help (epic #121 child #125)", () => {
    const c = makeIo();
    const code = runCli(["--help"], c.io);
    expect(code).toBe(0);
    expect(c.out()).toContain("keiko launcher");
    expect(c.out()).toContain("install|remove|status");
  });

  it("dispatches the launcher subcommand (prints USAGE and returns 0 with no args)", () => {
    const c = makeIo();
    // Bare `keiko launcher` is `runLauncherCli([], ...)` which prints USAGE and returns 0
    // per the launcher dispatcher contract; the runner.ts wiring must forward the empty rest.
    const code = runCli(["launcher"], c.io);
    expect(code).toBe(0);
    expect(c.out()).toContain("keiko launcher install");
    expect(c.err()).toBe("");
  });

  it.each(["models", "run", "evidence"])("prints %s usage successfully", async (command) => {
    for (const flag of ["-h", "--help"]) {
      const c = makeIo();
      expect(await runCli([command, flag], c.io, {})).toBe(0);
      expect(c.out()).toContain("keiko " + command);
      expect(c.err()).toBe("");
    }
  });

  it("dispatches the evidence subcommand (usage error 2 with no subcommand, no disk touched)", async () => {
    const c = makeIo();
    const code = await runCli(["evidence"], c.io);
    expect(code).toBe(2);
    expect(c.err().toLowerCase()).toContain("usage");
  });

  it.each([
    ["context", ["--help"], "keiko context"],
    ["verify", ["--help"], "keiko verify"],
    ["evaluate", ["--suite", "definitely-not-a-suite"], "unknown suite"],
    ["memory", [], "Usage:"],
    // Both handlers are wrapped in a closure in COMMAND_HANDLERS (they thread `env`/build extra
    // deps rather than being registered directly), so calling `runPromptEnhancerCli`/
    // `runSupportCli` straight from their own test files never exercises the wrapper itself.
    ["prompt-enhancer", ["--help"], "keiko prompt-enhancer"],
    ["support", ["--help"], "keiko support"],
  ] as const)("dispatches %s through the top-level command table", async (_name, rest, marker) => {
    const c = makeIo();
    const code = await runCli([_name, ...rest], c.io);
    expect([0, 2]).toContain(code);
    expect(`${c.out()}\n${c.err()}`).toContain(marker);
  });

  it.each(["start", "stop", "status", "restart"] as const)(
    "dispatches %s lifecycle help without starting processes",
    async (command) => {
      const c = makeIo();
      const code = await runCli([command, "--help"], c.io);
      expect(code).toBe(0);
      expect(c.out()).toContain("keiko start");
      expect(c.out()).toContain("keiko status");
      expect(c.err()).not.toContain("internal error");
    },
  );

  it("returns 2 and reports the offending token for an unknown command", () => {
    const c = makeIo();
    const code = runCli(["frobnicate"], c.io);
    expect(code).toBe(2);
    expect(c.err()).toContain("frobnicate");
    expect(c.err()).toContain("keiko --help");
    expect(c.out()).toBe("");
  });

  it("returns 2 with a non-empty error for an unknown flag", () => {
    const c = makeIo();
    const code = runCli(["--nope"], c.io);
    expect(code).toBe(2);
    expect(c.err()).toContain("--nope");
    expect(c.err().length).toBeGreaterThan(0);
    expect(c.out()).toBe("");
  });

  // Regression pin (KEIKO-0434): the command dispatch table indexed a prototype-bearing object
  // with unvalidated argv, so `keiko toString`, `constructor`, `hasOwnProperty`, `valueOf`, and
  // `__proto__` each resolved to an inherited function whose return value became the process exit
  // code — `process.exit("[object Object]")` then threw ERR_INVALID_ARG_TYPE and the CLI crashed
  // instead of reporting `unknown command`. The table must expose no prototype-chain lookup surface.
  it.each(["toString", "valueOf", "constructor", "hasOwnProperty", "__proto__"])(
    "rejects Object.prototype keys as unknown commands (%s)",
    (name) => {
      const c = makeIo();
      const result = runCli([name], c.io);
      expect(result).toBe(2);
      expect(c.err()).toContain(`unknown command: ${name}`);
      expect(c.err()).toContain("keiko --help");
      expect(c.out()).toBe("");
    },
  );
});
