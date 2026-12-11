import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { writeLauncherSecretFile } from "./launcher-secret-file.js";

const SECRET = "a".repeat(64);
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function stateDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "keiko-secret-file-"));
  directories.push(directory);
  return directory;
}

describe("writeLauncherSecretFile", () => {
  it("writes an owner-only file and names only its path in the environment", () => {
    const dir = stateDir();
    const file = writeLauncherSecretFile(dir, "launch-1", SECRET);
    const path = file.environment[CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV];
    expect(path).toBe(join(dir, "launcher-secret-launch-1"));
    expect(readFileSync(String(path), "utf8")).toBe(SECRET);
    if (process.platform !== "win32") expect(statSync(String(path)).mode & 0o077).toBe(0);
    expect(JSON.stringify(file.environment)).not.toContain(SECRET);
    expect(file.environment[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
    file.discard();
    expect(existsSync(String(path))).toBe(false);
  });

  it("never writes through a file or link already planted at its path", () => {
    const dir = stateDir();
    const target = join(dir, "elsewhere");
    symlinkSync(target, join(dir, "launcher-secret-launch-2"));
    expect(() => writeLauncherSecretFile(dir, "launch-2", SECRET)).toThrow();
    expect(existsSync(target)).toBe(false);
  });
});
