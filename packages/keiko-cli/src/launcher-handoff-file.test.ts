import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import type { SecurityLogEvent } from "@oscharko-dev/keiko-security";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { writeLauncherSecretFile } from "./launcher-handoff-file.js";

// The next write stores one byte only, fails, or the next close fails; everything else is the real fs.
const fault = vi.hoisted(() => ({ write: "", close: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    writeSync: (fd: number, bytes: Buffer): number => {
      if (fault.write === "throws") throw new Error("disk full");
      return fault.write === "short" ? 1 : fs.writeSync(fd, bytes);
    },
    closeSync: (fd: number): void => {
      fs.closeSync(fd);
      if (fault.close) throw new Error("close failed");
    },
  };
});

const SECRET = "a".repeat(64);
const directories: string[] = [];

afterEach(() => {
  fault.write = "";
  fault.close = false;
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

  it("records an unexpected discard failure body-free and never throws", () => {
    const dir = stateDir();
    const events: SecurityLogEvent[] = [];
    const file = writeLauncherSecretFile(dir, "launch-3", SECRET, {
      write: (event) => events.push(event),
    });
    const path = String(file.environment[CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]);
    // Something that a plain removal cannot delete now stands at the path.
    rmSync(path);
    mkdirSync(path);
    writeFileSync(join(path, "inner"), "x");
    expect(() => {
      file.discard();
    }).not.toThrow();
    expect(events).toHaveLength(1);
    const persisted = expectActivityLogProof(
      "cli.launcher-secret.cleanup-failed.phase",
      formatActivityLogProofLine(events[0] ?? {}),
    );
    expect(persisted).toMatchObject({ phase: "discard" });
    expect(JSON.stringify(events)).not.toContain(dir);
  });

  it("treats an already removed file as clean without a failure line", () => {
    const events: SecurityLogEvent[] = [];
    const file = writeLauncherSecretFile(stateDir(), "launch-4", SECRET, {
      write: (event) => events.push(event),
    });
    file.discard();
    file.discard();
    expect(events).toEqual([]);
  });

  it.each([
    { name: "a short write", write: "short", close: false, error: "short-write", lines: 0 },
    { name: "a failed write", write: "throws", close: false, error: "disk full", lines: 0 },
    {
      name: "a failed close after a failed write",
      write: "throws",
      close: true,
      error: "disk full",
      lines: 1,
    },
    {
      name: "a failed close after the whole write",
      write: "",
      close: true,
      error: "close failed",
      lines: 0,
    },
  ])("leaves no partial file behind after $name", ({ write, close, error, lines }) => {
    const dir = stateDir();
    const events: SecurityLogEvent[] = [];
    fault.write = write;
    fault.close = close;
    expect(() =>
      writeLauncherSecretFile(dir, "launch-5", SECRET, { write: (event) => events.push(event) }),
    ).toThrow(error);
    expect(existsSync(join(dir, "launcher-secret-launch-5"))).toBe(false);
    expect(events).toHaveLength(lines);
  });
});
