import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { expect } from "vitest";
import { resolveGitExecutable } from "@oscharko-dev/keiko-git";
import {
  buildRuntimeGatewaySeatbeltCommand,
  resolveDarwinGitExecutable,
  type RuntimeGatewayConfinement,
} from "@oscharko-dev/keiko-sandbox";

/**
 * What an original-runtime suite (`*.real.test.ts`) needs from its host, whichever platform runs it.
 * On Windows those suites start the runtime without a wrapper, because confinement needs the
 * installed gateway service (ADR-0043 D18). Such a run proves persistence against a text-only stub,
 * and no boundary on that host.
 */
export function fixtureGitExecutable(): string {
  if (process.platform === "darwin") return resolveDarwinGitExecutable().path;
  if (process.platform !== "win32") return "/usr/bin/git";
  const git = resolveGitExecutable(process.env, tmpdir());
  if (!git.ok) throw new Error(`fixture-git-unavailable:${git.reason}`);
  return git.path;
}

/**
 * Whether the suite starts the runtime inside an operating system boundary. A case that proves what
 * that boundary refuses runs only there, and is listed with its reason in
 * `scripts/testing/windows-native-proof-summary.mjs`.
 */
export const FIXTURE_HOST_HAS_BOUNDARY = process.platform === "darwin";

/**
 * A path as the runtime writes it in what it reports: on Windows it uses forward slashes where
 * Node's `join` uses backslashes. Only the separator differs.
 */
export function producerPath(path: string): string {
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

/** The hosts the native tool profile runs on: macOS, and Windows with OpenCode's own tools. */
export function expectNativeFixtureHost(): void {
  expect(["darwin", "win32"]).toContain(process.platform);
}

/**
 * How a suite starts the pinned runtime: under the macOS Seatbelt profile, or as a plain child on a
 * host without that boundary. A plain child proves what OpenCode and Keiko's policy do, and nothing
 * about what the host refuses.
 */
export function fixtureRuntimeCommand(
  confinement: () => RuntimeGatewayConfinement,
  binary: string,
  args: readonly string[],
): { readonly command: string; readonly args: readonly string[] } {
  if (process.platform !== "darwin") return { command: binary, args };
  return buildRuntimeGatewaySeatbeltCommand(confinement(), binary, args, fixtureGitExecutable());
}

/** A `PATH` of the given folders, then what the host's own programs are found in. */
export function fixtureSearchPath(folders: readonly string[]): string {
  const host =
    process.platform === "win32"
      ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")]
      : ["/usr/bin", "/bin"];
  return [...folders, ...host].join(delimiter);
}

/** Where Windows keeps PowerShell, which its own `PATH` names; `undefined` on every other host. */
export function fixturePowerShellFolder(): string | undefined {
  if (process.platform !== "win32") return undefined;
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0");
}

/**
 * A host tool a suite puts on the launcher's PATH. POSIX runs the given shell lines; Windows runs no
 * shell script, so a `.cmd` starts the same behaviour written as a Node module.
 */
export function writeFixtureTool(
  folder: string,
  name: string,
  posix: readonly string[],
  windows: readonly string[],
): void {
  if (process.platform !== "win32") {
    writeFileSync(join(folder, name), [...posix, ""].join("\n"), { mode: 0o755 });
    return;
  }
  writeFileSync(join(folder, `${name}.mjs`), [...windows, ""].join("\n"));
  writeFileSync(join(folder, `${name}.cmd`), `@"${process.execPath}" "%~dp0${name}.mjs" %*\r\n`);
}

/**
 * What the runtime needs from the host beyond its profile; the supervisor pins SystemRoot itself.
 * PATHEXT and ComSpec are pinned as the product pins them for a Windows run: without PATHEXT,
 * PowerShell finds no program by its name.
 */
export function fixtureHostEnvironment(git: string): Record<string, string> {
  if (process.platform !== "win32") return { PATH: `${dirname(git)}:/usr/bin:/bin` };
  const systemRoot = process.env.SystemRoot;
  if (systemRoot === undefined) throw new Error("fixture-system-root-missing");
  return {
    PATH: dirname(git),
    SystemRoot: systemRoot,
    ComSpec: join(systemRoot, "System32", "cmd.exe"),
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
  };
}

/** Git with no user or system configuration, whatever the host has set. */
export function fixtureGitEnvironment(root: string, git: string): Record<string, string> {
  // An empty file rather than the null device: Git for Windows cannot open `\\.\nul` as a config.
  const globalConfig = join(root, "empty.gitconfig");
  writeFileSync(globalConfig, "");
  return {
    HOME: root,
    PATH: dirname(git),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
  };
}

/** The host's own Git, in the shape the suites read it. */
export function fixtureHostGit(): { readonly path: string } {
  return { path: fixtureGitExecutable() };
}
