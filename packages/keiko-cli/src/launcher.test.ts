import {
  renameSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, platform as osPlatform } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type SecurityLogEvent,
  type SecurityLogSink,
  securityErrorKind,
  WindowsSystemBinaryMissingError,
  WindowsSystemDirectoryError,
} from "@oscharko-dev/keiko-security";
import { runLauncherCli, type LauncherCliDeps } from "./launcher.js";
import {
  INSTALL_LAYOUT_CORRELATION_ID_ENV,
  INSTALL_LAYOUT_OVERRIDES_ENV,
} from "./install-layout.js";
import { hashContent, loadState, saveState, upsertEntry } from "./launcher-state.js";
import { MAX_SMALL_STATE_BYTES } from "./small-state-file.js";
import { makeCapturedIo } from "./test-support/cli-io.js";
import { resolveCliControlStateDir } from "./cli-control-state.js";

async function withEnvVar<T>(
  key: string,
  value: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const previous = process.env[key];
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = previous;
    }
  }
}

// #2906 round 3 (comment 3865329066): reuses the shared fixture instead of a byte-identical
// local copy (aliased, not just re-exported, so every existing makeIo() call site keeps
// working unchanged).
const makeIo = makeCapturedIo;

const tempRoots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-launcher-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// Build a deps object whose homedir is a temp root and whose exec path is a known-safe
// allow-listed fixture (no spaces, no metacharacters). The state dir is set explicitly so
// every test runs against a fresh `.keiko/`.
interface Harness {
  readonly deps: LauncherCliDeps;
  readonly home: string;
  readonly stateDir: string;
  readonly exe: string;
  readonly approvedDir: string;
  readonly targetPath: string;
}

function makeHarness(platform: NodeJS.Platform = "linux", exe = "/usr/local/bin/keiko"): Harness {
  const root = makeRoot();
  const home = join(root, "home");
  const stateDir = join(home, ".keiko");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  // Per-platform expected install dir (computed exactly as the platform module would).
  const approvedDir =
    platform === "linux"
      ? join(home, ".local/share/applications")
      : platform === "darwin"
        ? join(home, "Applications")
        : join(home, "AppData/Roaming/Microsoft/Windows/Start Menu/Programs");
  const fileName =
    platform === "linux"
      ? "keiko.desktop"
      : platform === "darwin"
        ? "Keiko Launcher.command"
        : "Keiko.bat";
  return {
    home,
    stateDir,
    exe,
    approvedDir,
    targetPath: join(approvedDir, fileName),
    deps: {
      cwd: home,
      homedir: () => home,
      platform: () => platform,
      resolveExe: () => exe,
      stateDir,
    },
  };
}

function recordingDeps(deps: LauncherCliDeps, events: SecurityLogEvent[]): LauncherCliDeps {
  const sink = { write: (event: SecurityLogEvent): void => void events.push(event) };
  return { ...deps, securityLogSinkFactory: (): typeof sink => sink };
}

describe("runLauncherCli — help and unknown subcommand", () => {
  it("prints USAGE and returns 0 on no args", () => {
    const c = makeIo();
    expect(runLauncherCli([], c.io, {})).toBe(0);
    expect(c.out()).toContain("Usage:");
    expect(c.out()).toContain("keiko launcher install");
  });

  it("prints USAGE and returns 0 on --help", () => {
    const c = makeIo();
    expect(runLauncherCli(["--help"], c.io, {})).toBe(0);
    expect(c.out()).toContain("keiko launcher install");
  });

  it("returns 2 with USAGE on unknown subcommand", () => {
    const c = makeIo();
    expect(runLauncherCli(["foo"], c.io, {})).toBe(2);
    expect(c.err()).toContain("unknown subcommand");
  });

  it("returns 2 on unknown install flag", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["install", "--whatever"], c.io, {}, h.deps)).toBe(2);
    expect(c.err()).toContain("unknown flag");
  });
});

describe("runLauncherCli install — happy paths", () => {
  it("does not require PowerShell for a safe legacy Windows launcher", async () => {
    const h = makeHarness("win32", String.raw`C:\Tools\keiko.exe`);
    const c = makeIo();
    const resolveWindowsPowerShell = vi.fn(() => {
      throw new WindowsSystemBinaryMissingError();
    });

    expect(
      await runLauncherCli(
        ["install", "--dry-run", "--explain"],
        c.io,
        {},
        {
          ...h.deps,
          resolveWindowsPowerShell,
        },
      ),
    ).toBe(0);
    expect(resolveWindowsPowerShell).not.toHaveBeenCalled();
    expect(c.out()).toContain('@start "" C:\\Tools\\keiko.exe start --open');
  });

  it("install --dry-run writes nothing but reports the plan", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["install", "--dry-run"], c.io, {}, h.deps)).toBe(0);
    expect(c.out()).toContain(h.targetPath);
    expect(c.out()).toContain("dry run");
    expect(existsSync(h.targetPath)).toBe(false);
  });

  it("install --explain writes nothing but shows full content + removal command", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["install", "--explain"], c.io, {}, h.deps)).toBe(0);
    expect(c.out()).toContain("--- begin generated content ---");
    expect(c.out()).toContain("Exec=/usr/local/bin/keiko start --open");
    expect(c.out()).toContain("Remove with: keiko launcher remove");
    expect(existsSync(h.targetPath)).toBe(false);
  });

  it("install writes the linux .desktop file at the expected path with correct content", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["install"], c.io, {}, h.deps)).toBe(0);
    expect(existsSync(h.targetPath)).toBe(true);
    const content = readFileSync(h.targetPath, "utf8");
    expect(content).toContain("[Desktop Entry]");
    expect(content).toContain("Exec=/usr/local/bin/keiko start --open --shortcut-location ");
    const state = loadState(h.stateDir);
    expect(state.entries).toHaveLength(1);
    const first = state.entries[0];
    expect(first?.path).toBe(h.targetPath);
    expect(first?.contentSha256).toBe(hashContent(content));
  });

  it("install accepts a scoped npm path containing @ in the executable location", async () => {
    const scopedExe = "/workspace/node_modules/@oscharko-dev/keiko/bin/keiko";
    const h = makeHarness("linux", scopedExe);
    const c = makeIo();
    expect(await runLauncherCli(["install"], c.io, {}, h.deps)).toBe(0);
    const content = readFileSync(h.targetPath, "utf8");
    expect(content).toContain(`Exec=${scopedExe} start --open --shortcut-location `);
  });

  it("prefers the active absolute entry over an older keiko on PATH", async () => {
    const h = makeHarness();
    const staleBinDir = join(makeRoot(), "stale-bin");
    mkdirSync(staleBinDir, { recursive: true });
    const staleExe = join(staleBinDir, "keiko");
    writeFileSync(staleExe, "#!/bin/sh\nexit 0\n", "utf8");
    const currentEntry = join(makeRoot(), "dist", "cli", "index.js");
    mkdirSync(dirname(currentEntry), { recursive: true });
    writeFileSync(currentEntry, "#!/usr/bin/env node\n", "utf8");
    const c = makeIo();
    const originalArgv = [...process.argv];
    const pathValue = `${staleBinDir}:${process.env.PATH ?? ""}`;

    const node = process.execPath;
    Object.defineProperty(process, "execPath", { value: "/opt/node/bin/node", configurable: true });
    process.argv.splice(0, process.argv.length, originalArgv[0] ?? "node", currentEntry);
    try {
      await withEnvVar("KEIKO_CLI_BIN_PATH", undefined, async () => {
        await withEnvVar("PATH", pathValue, async () => {
          const deps: LauncherCliDeps = {
            cwd: h.home,
            homedir: () => h.home,
            platform: () => "linux",
            stateDir: h.stateDir,
          };
          expect(await runLauncherCli(["install"], c.io, {}, deps)).toBe(0);
        });
      });
    } finally {
      process.argv.splice(0, process.argv.length, ...originalArgv);
      Object.defineProperty(process, "execPath", { value: node, configurable: true });
    }

    const content = readFileSync(h.targetPath, "utf8");
    expect(content).toContain(
      `Exec=/opt/node/bin/node -- ${currentEntry} start --open --shortcut-location `,
    );
  });

  it.each(["linux", "darwin"] as const)(
    "names the entry alone on %s when the Node path cannot stand in the launcher",
    async (platform) => {
      const entry = "/opt/keiko/dist/cli/index.js";
      const events: SecurityLogEvent[] = [];
      const h = makeHarness(platform, entry);
      const c = makeIo();
      const node = process.execPath;
      Object.defineProperty(process, "execPath", {
        value: "/Users/pat/My Tools/bin/node",
        configurable: true,
      });
      try {
        const deps = recordingDeps(h.deps, events);
        expect(await runLauncherCli(["install"], c.io, {}, deps)).toBe(0);
      } finally {
        Object.defineProperty(process, "execPath", { value: node, configurable: true });
      }
      const content = readFileSync(h.targetPath, "utf8");
      expect(content).toContain(`${entry} start --open --shortcut-location `);
      expect(content).not.toContain("My Tools");
      expect(events.filter((event) => event.op === "cli.launcher.entry-selected")).toMatchObject([
        { extra: { entryForm: "entry-only-unsafe-node-path" } },
      ]);
    },
  );

  it.each(["--dry-run", "--explain"])("writes no log line for %s", async (flag) => {
    const h = makeHarness();
    const c = makeIo();
    const events: SecurityLogEvent[] = [];
    const deps = recordingDeps(h.deps, events);

    expect(await runLauncherCli(["install", flag], c.io, {}, deps)).toBe(0);
    expect(existsSync(h.targetPath)).toBe(false);

    expect(events.filter((event) => event.op === "cli.launcher.entry-selected")).toEqual([]);
  });

  it("install --port 3000 bakes the port into the Exec line", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["install", "--port", "3000"], c.io, {}, h.deps)).toBe(0);
    const content = readFileSync(h.targetPath, "utf8");
    expect(content).toContain("Exec=/usr/local/bin/keiko start --open --port 3000");
  });

  it("install is idempotent — a second run with identical content does not error", async () => {
    const h = makeHarness();
    const c1 = makeIo();
    expect(await runLauncherCli(["install"], c1.io, {}, h.deps)).toBe(0);
    const c2 = makeIo();
    expect(await runLauncherCli(["install"], c2.io, {}, h.deps)).toBe(0);
    expect(c2.out()).toContain("idempotent");
    const state = loadState(h.stateDir);
    expect(state.entries).toHaveLength(1);
  });

  it("install writes a macOS .command with 0o755 mode and exec line", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness("darwin");
    const c = makeIo();
    expect(await runLauncherCli(["install"], c.io, {}, h.deps)).toBe(0);
    const content = readFileSync(h.targetPath, "utf8");
    expect(content.startsWith("#!/usr/bin/env bash")).toBe(true);
    expect(content).toContain("exec /usr/local/bin/keiko start --open");
    const mode = statSync(h.targetPath).mode & 0o777;
    expect(mode).toBe(0o755);
  });

  it("install writes a windows .bat with CRLF and @start", async (ctx) => {
    // Only run when actually on Windows: simulating win32 on a Posix host would have the
    // launcher attempt to mkdir a path with backslash separators, which the host POSIX
    // mkdir cannot create. The content shape is already golden-tested in
    // launcher-platforms.test.ts; this test verifies end-to-end FS write on Windows.
    if (osPlatform() !== "win32") ctx.skip();
    const h = makeHarness("win32", "C:\\Tools\\keiko.exe");
    const c = makeIo();
    expect(await runLauncherCli(["install"], c.io, {}, h.deps)).toBe(0);
    const content = readFileSync(h.targetPath, "utf8");
    expect(content).toMatch(
      /^@start "" C:\\Tools\\keiko\.exe start --open --shortcut-location [\w-]+\r\n$/u,
    );
  });
});

describe("runLauncherCli install — refusals (security)", () => {
  it("records install-layout normalization before consuming the corrected CLI path", async () => {
    const h = makeHarness();
    const c = makeIo();
    const events: SecurityLogEvent[] = [];
    const correlationId = "00000000-0000-4000-8000-000000000001";

    expect(
      await runLauncherCli(
        ["install", "--dry-run"],
        c.io,
        {
          [INSTALL_LAYOUT_OVERRIDES_ENV]: "cli-bin",
          [INSTALL_LAYOUT_CORRELATION_ID_ENV]: correlationId,
        },
        {
          ...h.deps,
          resolveExe: (env): string => {
            expect(events).toHaveLength(1);
            return h.deps.resolveExe?.(env) ?? h.exe;
          },
          securityLogSinkFactory: (stateDir) => {
            expect(stateDir).toBe(resolveCliControlStateDir(process.platform, h.home));
            return { write: (event): void => void events.push(event) };
          },
        },
      ),
    ).toBe(0);
    expect(events).toEqual([
      expect.objectContaining({
        op: "cli.install-layout.normalized",
        correlationId,
        extra: {
          completeness: "complete",
          loss: "none",
          overriddenCount: 1,
          overriddenKinds: ["cli-bin"],
        },
      }),
    ]);
  });

  it.each([
    {
      error: new WindowsSystemDirectoryError(
        String.raw`hostile root C:\attack-marker\Windows was refused`,
      ),
      op: "security.windows-launcher.system-root-refused",
    },
    {
      error: new WindowsSystemBinaryMissingError(),
      op: "security.windows-launcher.system-binary-missing",
    },
  ])("logs a body-free $op failure and exits cleanly", async ({ error, op }) => {
    const h = makeHarness("win32", String.raw`C:\Program Files\Keiko\keiko.exe`);
    const c = makeIo();
    const events: SecurityLogEvent[] = [];
    const stateDirs: string[] = [];
    const securityLogSinkFactory = (stateDir: string): SecurityLogSink => {
      stateDirs.push(stateDir);
      return {
        write: (event): void => {
          events.push(event);
        },
      };
    };

    expect(
      await runLauncherCli(
        ["install", "--dry-run"],
        c.io,
        {},
        {
          ...h.deps,
          resolveWindowsPowerShell: () => {
            throw error;
          },
          securityLogSinkFactory,
        },
      ),
    ).toBe(1);
    expect(c.err()).toBe("keiko launcher: trusted Windows launch helper is unavailable.\n");
    expect(stateDirs).toEqual([h.stateDir]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      errorKind: error instanceof WindowsSystemDirectoryError ? "unsafe-target" : "unavailable",
      op,
      extra: { surface: "launcher-install", failureKind: securityErrorKind(error) },
    });
    expect(events[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(JSON.stringify(events)).not.toContain("attack-marker");
  });

  it("refuses --port below 1024", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["install", "--port", "80"], c.io, {}, h.deps)).toBe(2);
    expect(c.err().toLowerCase()).toContain("port");
  });
  it("refuses --port above 65535", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["install", "--port", "70000"], c.io, {}, h.deps)).toBe(2);
  });
  it("refuses a 6-digit port string (regex rejects before range check)", async () => {
    // RED reason: the old regex /^\d{1,6}$/ accepted "100000"; after the fix to
    // /^\d{1,5}$/ the format check rejects it immediately as invalid.
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["install", "--port", "100000"], c.io, {}, h.deps)).toBe(2);
    expect(c.err().toLowerCase()).toContain("port");
  });
  it("refuses --port non-integer", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["install", "--port", "abc"], c.io, {}, h.deps)).toBe(2);
  });
  it("refuses --port missing value", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["install", "--port"], c.io, {}, h.deps)).toBe(2);
  });

  // Adversarial exec paths — the launcher MUST refuse each individually with exit 1.
  const ADVERSARIAL: readonly (readonly [string, string])[] = [
    ["/usr/local/bin/keiko;rm", "semicolon"],
    ["/usr/local/bin/keiko && evil", "&& chain"],
    ["/Users/me/My Keiko/bin/keiko", "space"],
    ["/usr/local/bin/keiko|nc evil 80", "pipe"],
    ["/usr/local/bin/keiko`whoami`", "backticks"],
    ["/usr/local/bin/keiko$(whoami)", "$() substitution"],
    ["~/bin/keiko", "tilde"],
  ];
  for (const [bad, label] of ADVERSARIAL) {
    it(`refuses install when exec path is adversarial (${label}): ${JSON.stringify(bad)}`, async () => {
      const h = makeHarness("linux", bad);
      const c = makeIo();
      expect(await runLauncherCli(["install"], c.io, {}, h.deps)).toBe(1);
      expect(c.err()).toMatch(/disallowed characters|cannot locate/i);
      expect(existsSync(h.targetPath)).toBe(false);
    });
  }

  it("refuses to overwrite a foreign file at the target path", async () => {
    const h = makeHarness();
    mkdirSync(h.approvedDir, { recursive: true });
    writeFileSync(h.targetPath, "DEFINITELY NOT KEIKO\n");
    const c = makeIo();
    expect(await runLauncherCli(["install"], c.io, {}, h.deps)).toBe(1);
    expect(c.err()).toContain("refusing to overwrite");
    // Foreign content untouched.
    expect(readFileSync(h.targetPath, "utf8")).toBe("DEFINITELY NOT KEIKO\n");
  });

  it("refuses to write through a symlink at the target path", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    mkdirSync(h.approvedDir, { recursive: true });
    const realFile = join(makeRoot(), "evil");
    writeFileSync(realFile, "evil");
    symlinkSync(realFile, h.targetPath);
    expect(lstatSync(h.targetPath).isSymbolicLink()).toBe(true);
    const c = makeIo();
    expect(await runLauncherCli(["install"], c.io, {}, h.deps)).toBe(1);
    // Either the containment check (realpath now follows the symlink and escapes the
    // approved dir) or the explicit symlink refusal MUST refuse — we accept either.
    expect(c.err()).toMatch(/symlink|refusing to write outside/);
    // The symlink target was not overwritten.
    expect(readFileSync(realFile, "utf8")).toBe("evil");
  });

  it("refuses when the approved dir itself is a symlink", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    // Make ~/.local/share/applications a symlink to a non-approved directory.
    mkdirSync(join(h.home, ".local/share"), { recursive: true });
    const evilDir = join(makeRoot(), "evil-dir");
    mkdirSync(evilDir, { recursive: true });
    symlinkSync(evilDir, h.approvedDir);
    const c = makeIo();
    expect(await runLauncherCli(["install"], c.io, {}, h.deps)).toBe(1);
    // Containment realpath catches this (approved dir resolves to evil-dir; target is
    // textually under the symlink path, which lives at the home temp root, so containment
    // fails OR the explicit symlink-refusal fires — either is correct.
    expect(c.err()).toMatch(/symlink|refusing to write outside/);
  });
});

describe("runLauncherCli remove", () => {
  it("returns 2 on unknown remove flag without touching state", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["remove", "--whatever"], c.io, {}, h.deps)).toBe(2);
    expect(c.err()).toContain("keiko launcher remove");
    expect(c.err()).toContain("unknown flag");
    expect(loadState(h.stateDir).entries).toEqual([]);
  });

  it("returns 0 + 'nothing to remove' when state is empty", async () => {
    const h = makeHarness();
    const c = makeIo();
    expect(await runLauncherCli(["remove"], c.io, {}, h.deps)).toBe(0);
    expect(c.out()).toContain("nothing to remove");
  });

  it("deletes a recorded shortcut and clears its state entry", async () => {
    const h = makeHarness();
    await runLauncherCli(["install"], makeIo().io, {}, h.deps);
    expect(existsSync(h.targetPath)).toBe(true);
    const c = makeIo();
    expect(await runLauncherCli(["remove"], c.io, {}, h.deps)).toBe(0);
    expect(existsSync(h.targetPath)).toBe(false);
    expect(loadState(h.stateDir).entries).toEqual([]);
  });

  it("--dry-run lists what would be deleted but deletes nothing", async () => {
    const h = makeHarness();
    await runLauncherCli(["install"], makeIo().io, {}, h.deps);
    const c = makeIo();
    expect(await runLauncherCli(["remove", "--dry-run"], c.io, {}, h.deps)).toBe(0);
    expect(c.out()).toContain("would-delete");
    expect(existsSync(h.targetPath)).toBe(true);
    expect(loadState(h.stateDir).entries).toHaveLength(1);
  });

  it("refuses to delete a tampered (foreign) file at a recorded path", async () => {
    const h = makeHarness();
    await runLauncherCli(["install"], makeIo().io, {}, h.deps);
    // Tamper: overwrite the file but keep state hash from the original.
    chmodSync(h.targetPath, 0o644);
    writeFileSync(h.targetPath, "FOREIGN CONTENT");
    const c = makeIo();
    expect(await runLauncherCli(["remove"], c.io, {}, h.deps)).toBe(1);
    expect(c.err()).toContain("refusing");
    // Foreign content untouched; state entry retained.
    expect(readFileSync(h.targetPath, "utf8")).toBe("FOREIGN CONTENT");
    expect(loadState(h.stateDir).entries).toHaveLength(1);
  });

  it("clears state for a recorded path that is already missing", async () => {
    const h = makeHarness();
    await runLauncherCli(["install"], makeIo().io, {}, h.deps);
    rmSync(h.targetPath);
    const c = makeIo();
    expect(await runLauncherCli(["remove"], c.io, {}, h.deps)).toBe(0);
    expect(c.out()).toContain("missing");
    expect(loadState(h.stateDir).entries).toEqual([]);
  });
  it.each(["--dry-run", "--explain"])(
    "keeps the record of a missing path under %s and says so",
    async (flag) => {
      const h = makeHarness();
      await runLauncherCli(["install"], makeIo().io, {}, h.deps);
      rmSync(h.targetPath);
      const c = makeIo();
      expect(await runLauncherCli(["remove", flag], c.io, {}, h.deps)).toBe(0);
      expect(c.out()).toContain("state would be cleared");
      expect(c.out()).not.toContain("state cleared");
      expect(loadState(h.stateDir).entries).toHaveLength(1);
    },
  );
});

// Helper for the parse-time-containment regression tests (F1/F2): plants a state file
// with attacker-chosen `entry.path` AFTER computing the correct content-hash, so the
// only thing protecting the user is the containment check (not the hash check).
function plantTamperedStateFile(
  stateDir: string,
  platform: NodeJS.Platform,
  targetPath: string,
  targetContent: string,
): void {
  mkdirSync(stateDir, { recursive: true });
  const entry = {
    path: targetPath,
    platform,
    contentSha256: hashContent(targetContent),
    createdAt: "2026-06-05T00:00:00.000Z",
  };
  writeFileSync(
    join(stateDir, "launcher-state.json"),
    JSON.stringify({ version: 1, entries: [entry] }) + "\n",
  );
}

describe("runLauncherCli — state-file tamper regression (F1/F2)", () => {
  it("F1 — remove REFUSES to unlink an out-of-bounds path planted in the state file", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    // Sensitive target lives OUTSIDE the approved installDir; create it via mkdtempSync
    // so the test never touches a real ~/.ssh path.
    const sensitiveRoot = makeRoot();
    const sensitive = join(sensitiveRoot, "authorized_keys");
    const sensitiveContent = "ssh-rsa AAAA real-user-key\n";
    writeFileSync(sensitive, sensitiveContent);
    // Plant tampered state with a CORRECT content hash so only containment can save us.
    plantTamperedStateFile(h.stateDir, "linux", sensitive, sensitiveContent);
    const c = makeIo();
    const code = await runLauncherCli(["remove"], c.io, {}, h.deps);
    // The target stays untouched and the damaged record blocks removal.
    expect(existsSync(sensitive)).toBe(true);
    expect(readFileSync(sensitive, "utf8")).toBe(sensitiveContent);
    expect(c.err()).toContain("refusing tampered state entry");
    expect(code).toBe(1);
  });

  // The text of `<home>/lnk/../.local/...` collapses to a path inside the approved folder, while
  // the file system follows the link first and arrives somewhere else.
  it("refuses a recorded path that climbs back through a link", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    const other = join(makeRoot(), "other");
    mkdirSync(join(other, "sub"), { recursive: true });
    const reached = join(other, ".local", "share", "applications", "keiko.desktop");
    mkdirSync(dirname(reached), { recursive: true });
    writeFileSync(reached, "somebody else's shortcut\n");
    symlinkSync(join(other, "sub"), join(h.home, "lnk"), "dir");
    const recorded = `${h.home}/lnk/../.local/share/applications/keiko.desktop`;
    plantTamperedStateFile(h.stateDir, "linux", recorded, "somebody else's shortcut\n");
    const c = makeIo();

    expect(await runLauncherCli(["remove"], c.io, {}, h.deps)).toBe(1);

    expect(readFileSync(reached, "utf8")).toBe("somebody else's shortcut\n");
    expect(c.out()).not.toContain("removed:");
    expect(c.err()).toContain("refusing tampered state entry");
  });

  // Off Windows, a Windows launcher folder is one relative name, so a link of that name in the
  // start folder could lead anywhere.
  it("refuses a Windows record on a host where its folder is not a full path", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    const started = makeRoot();
    const folder = win32.join(
      h.home,
      "AppData",
      "Roaming",
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
    );
    symlinkSync(h.home, join(started, folder), "dir");
    const notes = join(h.home, "my-notes.txt");
    writeFileSync(notes, "my notes\n");
    plantTamperedStateFile(h.stateDir, "win32", notes, "my notes\n");
    vi.spyOn(process, "cwd").mockReturnValue(started);
    const c = makeIo();

    expect(await runLauncherCli(["remove"], c.io, {}, h.deps)).toBe(1);

    expect(readFileSync(notes, "utf8")).toBe("my notes\n");
    expect(c.out()).not.toContain("removed:");
    expect(c.err()).toContain("refusing tampered state entry");
  });

  // The refusal comes before anything is looked at: a link of that name may lead nowhere, or to a share.
  it("refuses a Windows record without following a link of the folder's name", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    const started = makeRoot();
    const folder = win32.join(
      h.home,
      "AppData",
      "Roaming",
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
    );
    symlinkSync(join(started, "nowhere"), join(started, folder), "dir");
    plantTamperedStateFile(h.stateDir, "win32", join(h.home, "my-notes.txt"), "x");
    vi.spyOn(process, "cwd").mockReturnValue(started);
    const c = makeIo();

    expect(await runLauncherCli(["remove"], c.io, {}, h.deps)).toBe(1);

    expect(c.err()).toContain("refusing tampered state entry");
  });

  it("F2 — status REFUSES to existsSync/readFileSync an out-of-bounds planted entry", (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    const sensitiveRoot = makeRoot();
    const sensitive = join(sensitiveRoot, "private.txt");
    writeFileSync(sensitive, "secret\n");
    plantTamperedStateFile(h.stateDir, "linux", sensitive, "secret\n");
    const c = makeIo();
    const code = runLauncherCli(["status"], c.io, {}, h.deps);
    // The outside path never reaches the shortcut probe and the records are reported as damaged.
    expect(c.out()).not.toContain("no shortcuts recorded");
    expect(c.err()).toContain("launcher-state.json is damaged");
    expect(c.out()).not.toContain(sensitive);
    expect(c.err()).toContain("refusing tampered state entry");
    expect(code).toBe(1);
    expect(readFileSync(sensitive, "utf8")).toBe("secret\n");
  });

  it("F2 — status reports 'unreadable' instead of leaking a read error stack", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    // Install a real shortcut first, then replace the file with a directory (EISDIR on
    // readFileSync) — forces cmdStatus to take the new catch path.
    await runLauncherCli(["install"], makeIo().io, {}, h.deps);
    rmSync(h.targetPath);
    mkdirSync(h.targetPath);
    const c = makeIo();
    expect(runLauncherCli(["status"], c.io, {}, h.deps)).toBe(0);
    expect(c.out()).toContain(`${h.targetPath}\tunreadable`);
    expect(c.err()).toBe("");
  });

  it.each(["status", "remove"] as const)(
    "%s refuses an oversized recorded shortcut whose contents match its record",
    async (command) => {
      const h = makeHarness();
      expect(await runLauncherCli(["install"], makeIo().io, {}, h.deps)).toBe(0);
      const content = "x".repeat(MAX_SMALL_STATE_BYTES + 1);
      writeFileSync(h.targetPath, content);
      const state = loadState(h.stateDir);
      saveState(h.stateDir, {
        ...state,
        entries: state.entries.map((entry) => ({ ...entry, contentSha256: hashContent(content) })),
      });

      const c = makeIo();
      const events: SecurityLogEvent[] = [];
      const code = await runLauncherCli(
        [command],
        c.io,
        {},
        {
          ...h.deps,
          securityLogSinkFactory: (): SecurityLogSink => ({
            write(event): void {
              events.push(event);
            },
          }),
        },
      );
      expect(code).toBe(command === "remove" ? 1 : 0);
      expect(c.out() + c.err()).toContain("unreadable");
      expect(statSync(h.targetPath).size).toBe(content.length);
      expect(loadState(h.stateDir).entries).toHaveLength(1);
      expect(events.filter(({ op }) => op === "security.state-file.path-refused")).toMatchObject([
        {
          errorKind: "unavailable",
          extra: { stateFile: "launcher-records", refusedCount: 1 },
        },
      ]);
    },
  );

  it("reports an oversized existing shortcut as unreadable during install", async () => {
    const h = makeHarness();
    mkdirSync(h.approvedDir, { recursive: true });
    const size = MAX_SMALL_STATE_BYTES + 1;
    writeFileSync(h.targetPath, "x".repeat(size));
    const c = makeIo();
    const events: SecurityLogEvent[] = [];
    expect(
      await runLauncherCli(
        ["install"],
        c.io,
        {},
        {
          ...h.deps,
          securityLogSinkFactory: (): SecurityLogSink => ({
            write(event): void {
              events.push(event);
            },
          }),
        },
      ),
    ).toBe(1);
    expect(c.err()).toContain("cannot read the existing file");
    expect(c.err()).toContain("not readable as a small regular file");
    expect(statSync(h.targetPath).size).toBe(size);
    expect(loadState(h.stateDir).entries).toEqual([]);
    expect(events.filter(({ op }) => op === "security.state-file.path-refused")).toMatchObject([
      { errorKind: "unavailable", extra: { stateFile: "launcher-records", refusedCount: 1 } },
    ]);
  });

  // KEIKO-0795: `install` used to let a raw ErrnoException escape when the shortcut path
  // was a directory or otherwise unreadable. The handleExistingTarget catch converts that
  // into a typed LauncherError("TARGET_UNREADABLE") that runLauncherCli's own catch
  // surfaces as exit 1 with a launcher-prefixed stderr line.
  it("KEIKO-0795 — install returns 1 and reports a clean stderr line when the shortcut path is a directory", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    mkdirSync(h.approvedDir, { recursive: true });
    // Plant a DIRECTORY at the shortcut path so existsSync says "yes" but readFileSync
    // throws EISDIR.
    mkdirSync(h.targetPath);
    const c = makeIo();
    expect(await runLauncherCli(["install"], c.io, {}, h.deps)).toBe(1);
    expect(c.err()).toContain("keiko launcher");
    expect(c.err()).toContain(h.targetPath);
  });

  it.skipIf(osPlatform() === "win32").each(["status", "remove"] as const)(
    "%s does not follow a recorded shortcut that became a link to the same content",
    async (command) => {
      const h = makeHarness();
      expect(await runLauncherCli(["install"], makeIo().io, {}, h.deps)).toBe(0);
      const moved = join(h.approvedDir, "moved.desktop");
      renameSync(h.targetPath, moved);
      symlinkSync(moved, h.targetPath);
      const c = makeIo();
      expect(await runLauncherCli([command], c.io, {}, h.deps)).toBe(command === "remove" ? 1 : 0);
      expect(c.out() + c.err()).toContain("unreadable");
      expect(lstatSync(h.targetPath).isSymbolicLink()).toBe(true);
      expect(existsSync(moved)).toBe(true);
      expect(loadState(h.stateDir).entries).toHaveLength(1);
    },
  );

  // KEIKO-0795: `remove` used to throw mid-iteration on the first unreadable shortcut
  // and abort every remaining entry. processRemoveEntry's catch now converts that into
  // a "refused" outcome so the loop keeps processing.
  //
  // #2906 round 3 (comment 3865273720): `cmdRemove` returns `result.refused > 0 ? 1 : 0` —
  // deterministic, not "may still exit 0 or 1". A single-entry fixture also cannot prove the
  // loop CONTINUES past a refusal (a loop that aborts on the first refusal and a loop that
  // keeps going both produce the exact same one refused-and-nothing-else outcome). Seed a
  // second, valid shortcut after the refused one so only a loop that truly continues removes it.
  it("KEIKO-0795 — remove reports 'refused' for an unreadable shortcut and keeps processing the rest", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    // Install one real shortcut, then swap the underlying file for a directory so
    // readFileSync fails when processRemoveEntry visits it.
    await runLauncherCli(["install"], makeIo().io, {}, h.deps);
    rmSync(h.targetPath);
    mkdirSync(h.targetPath);
    // A second, valid, readable shortcut recorded AFTER the refused one.
    const secondPath = join(h.approvedDir, "keiko-second.desktop");
    const secondContent = "[Desktop Entry]\nExec=/usr/local/bin/keiko start --open\n";
    writeFileSync(secondPath, secondContent, "utf8");
    saveState(
      h.stateDir,
      upsertEntry(loadState(h.stateDir), {
        path: secondPath,
        platform: "linux",
        contentSha256: hashContent(secondContent),
        createdAt: "2026-06-05T00:00:00.000Z",
      }),
    );
    const c = makeIo();
    const code = await runLauncherCli(["remove"], c.io, {}, h.deps);
    // cmdRemove is deterministic: any refusal forces exit 1. Accepting [0, 1] masked exactly
    // the regression this test protects against.
    expect(code).toBe(1);
    expect(c.err()).toContain(`refusing: ${h.targetPath}`);
    // The loop must have continued past the refusal and removed the second, valid entry.
    expect(c.out()).toContain(`removed: ${secondPath}`);
    expect(existsSync(secondPath)).toBe(false);
    // The refused entry is retained (never unlinked); the removed one is pruned from state.
    expect(loadState(h.stateDir).entries.map((entry) => entry.path)).toEqual([h.targetPath]);
  });
});

describe("runLauncherCli — KEIKO_STATE_DIR containment (F4)", () => {
  it("refuses with STATE_DIR_ESCAPE when KEIKO_STATE_DIR resolves outside homedir", (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const root = makeRoot();
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    // Escape target lives OUTSIDE home (sibling under the test temp root).
    const escapeRoot = makeRoot();
    const escapeDir = join(escapeRoot, "evil-state");
    mkdirSync(escapeDir, { recursive: true });
    const c = makeIo();
    // Pass KEIKO_STATE_DIR via the `env` arg (the launcher reads from EnvSource OR
    // process.env; EnvSource takes precedence). Do NOT pass deps.stateDir — that would
    // bypass the defaultStateDir path we're testing.
    const code = runLauncherCli(
      ["status"],
      c.io,
      { KEIKO_STATE_DIR: escapeDir },
      { homedir: () => home, platform: () => "linux", resolveExe: () => "/usr/local/bin/keiko" },
    );
    expect(code).toBe(1);
    expect(c.err()).toContain("KEIKO_STATE_DIR");
    expect(c.err()).toContain("outside the user's home directory");
  });

  it("accepts KEIKO_STATE_DIR when contained under homedir", (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const root = makeRoot();
    const home = join(root, "home");
    const stateDir = join(home, "custom-state");
    mkdirSync(stateDir, { recursive: true });
    const c = makeIo();
    const code = runLauncherCli(
      ["status"],
      c.io,
      { KEIKO_STATE_DIR: stateDir },
      { homedir: () => home, platform: () => "linux", resolveExe: () => "/usr/local/bin/keiko" },
    );
    expect(code).toBe(0);
    expect(c.out()).toContain("no shortcuts recorded");
  });
});

describe("runLauncherCli status", () => {
  it("returns 0 with a clean message when no shortcuts recorded", () => {
    const h = makeHarness();
    const c = makeIo();
    expect(runLauncherCli(["status"], c.io, {}, h.deps)).toBe(0);
    expect(c.out()).toContain("no shortcuts recorded");
  });

  it("reports ok for an unmodified shortcut", async () => {
    const h = makeHarness();
    await runLauncherCli(["install"], makeIo().io, {}, h.deps);
    const c = makeIo();
    expect(runLauncherCli(["status"], c.io, {}, h.deps)).toBe(0);
    expect(c.out()).toContain(`${h.targetPath}\tok`);
  });

  it("reports modified for a tampered shortcut", async () => {
    const h = makeHarness();
    await runLauncherCli(["install"], makeIo().io, {}, h.deps);
    chmodSync(h.targetPath, 0o644);
    writeFileSync(h.targetPath, "TAMPERED");
    const c = makeIo();
    expect(runLauncherCli(["status"], c.io, {}, h.deps)).toBe(0);
    expect(c.out()).toContain("modified");
  });

  it("reports missing for a deleted shortcut", async () => {
    const h = makeHarness();
    await runLauncherCli(["install"], makeIo().io, {}, h.deps);
    rmSync(h.targetPath);
    const c = makeIo();
    expect(runLauncherCli(["status"], c.io, {}, h.deps)).toBe(0);
    expect(c.out()).toContain("missing");
  });
});

describe("launcher records that cannot be read in full", () => {
  it.each(["install", "remove", "status"])(
    "preserves malformed records during %s",
    async (command) => {
      const h = makeHarness();
      const io = makeIo();
      const record = join(h.stateDir, "launcher-state.json");
      const original = '{"version":1,"entries":[';
      writeFileSync(record, original);
      expect(await runLauncherCli([command], io.io, {}, h.deps)).toBe(1);
      expect(readFileSync(record, "utf8")).toBe(original);
      expect(existsSync(h.targetPath)).toBe(false);
      expect(io.err()).toContain("launcher-state.json is damaged");
      expect(io.out()).not.toContain("no shortcuts recorded");
    },
  );

  it("does not delete a shortcut when the state also contains an unrecognised record", async () => {
    const h = makeHarness();
    const io = makeIo();
    expect(await runLauncherCli(["install"], io.io, {}, h.deps)).toBe(0);
    const state = loadState(h.stateDir);
    const file = join(h.stateDir, "launcher-state.json");
    const original = JSON.stringify({ ...state, entries: [...state.entries, {}] });
    writeFileSync(file, original);
    expect(await runLauncherCli(["remove"], io.io, {}, h.deps)).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(existsSync(h.targetPath)).toBe(true);
  });
});

describe("runLauncherCli status log lines", () => {
  it("writes the refused record and the unreadable shortcut under one correlation", async (ctx) => {
    if (osPlatform() === "win32") ctx.skip();
    const h = makeHarness();
    expect(await runLauncherCli(["install"], makeIo().io, {}, h.deps)).toBe(0);
    rmSync(h.targetPath);
    mkdirSync(h.targetPath);
    const state = loadState(h.stateDir);
    saveState(h.stateDir, {
      ...state,
      entries: [...state.entries, ...state.entries.map((e) => ({ ...e, path: "/etc/outside" }))],
    });
    const events: SecurityLogEvent[] = [];

    await runLauncherCli(
      ["status"],
      makeIo().io,
      {},
      {
        ...h.deps,
        securityLogSinkFactory: () => ({ write: (event): void => void events.push(event) }),
      },
    );

    expect(events.length).toBeGreaterThan(1);
    expect(new Set(events.map((event) => event.correlationId)).size).toBe(1);
  });
});
