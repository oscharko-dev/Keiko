import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The host Git hands to ssh for a remote, read from a stand-in ssh that records its arguments and
 * fails, so nothing leaves the machine. Undefined when Git contacts no ssh host (a local path, or a
 * remote Git refuses before it starts ssh). Lower case, brackets and trailing dots removed, as the
 * classifier names a host.
 */
export function hostGitHandsToSsh(remote: string): string | undefined {
  const directory = mkdtempSync(join(tmpdir(), "keiko-ssh-host-"));
  try {
    const record = join(directory, "argv");
    const ssh = join(directory, "ssh");
    writeFileSync(ssh, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\nexit 1\n`, { mode: 0o700 });
    const result = spawnSync("git", ["ls-remote", "--", remote], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_SSH_COMMAND: ssh,
        GIT_TERMINAL_PROMPT: "0",
      },
      encoding: "utf8",
    });
    if (result.error !== undefined) throw result.error;
    if (!existsSync(record)) return undefined;
    const target = readFileSync(record, "utf8").trimEnd().split("\n").at(-2) ?? "";
    return target
      .slice(target.lastIndexOf("@") + 1)
      .replace(/\.+$/u, "")
      .toLowerCase();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
