import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_MAX_BYTES,
  CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS,
  acceptedCodingAppSessionLauncherSecret,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  resolveLauncherSecretEnv,
  type LauncherSecretChannelPorts,
} from "./launcherSecretChannel.js";

// The file channel reads only the artifact its caller derived, on the platforms that use it.
function fileLane(path: string): ExtraPorts {
  return { expectedSecretFile: path, platform: "linux" };
}

const SECRET = "s".repeat(CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS);
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function stateDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "keiko-launcher-secret-"));
  directories.push(directory);
  return directory;
}

function secretFile(content: string, mode = 0o600): string {
  const path = join(stateDir(), "launcher-secret-test");
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

interface Resolution {
  readonly view: NodeJS.ProcessEnv;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly fields: Record<string, unknown>;
}

type ExtraPorts = Omit<LauncherSecretChannelPorts, "processEnv" | "sink">;

function resolve(
  env: NodeJS.ProcessEnv,
  readStandardInput?: () => string,
  extra: ExtraPorts = {},
  processEnv: NodeJS.ProcessEnv = { ...env, KEEP: "1" },
): Resolution {
  const sink = createBufferedServerLogSink();
  const view = resolveLauncherSecretEnv(env, {
    ...extra,
    processEnv,
    sink,
    ...(readStandardInput === undefined ? {} : { readStandardInput }),
  });
  expect(sink.events).toHaveLength(1);
  const fields = expectActivityLogProof(
    "coding-app-session.launcher-secret.resolved.line",
    formatActivityLogProofLine(sink.events[0] ?? {}),
  );
  return { view, processEnv, fields };
}

function expectNoLauncherNames(env: NodeJS.ProcessEnv): void {
  expect(env[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
  expect(env[CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]).toBeUndefined();
  expect(env[CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]).toBeUndefined();
}

describe("resolveLauncherSecretEnv", () => {
  it("takes the secret from standard input and keeps it out of the process environment", () => {
    const { view, processEnv, fields } = resolve(
      { [CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]: "stdin" },
      () => `${SECRET}\n`,
    );
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBe(SECRET);
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]).toBeUndefined();
    expectNoLauncherNames(processEnv);
    expect(processEnv.KEEP).toBe("1");
    expect(fields).toMatchObject({ op: "coding-app-session.launcher-secret.resolved" });
    expect(fields).toMatchObject({ channel: "stdin", outcome: "provisioned" });
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it("reads an owner-only secret file once and deletes it", () => {
    const path = secretFile(SECRET);
    const { view, processEnv, fields } = resolve(
      { [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: path },
      undefined,
      fileLane(path),
    );
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBe(SECRET);
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]).toBeUndefined();
    expect(existsSync(path)).toBe(false);
    expectNoLauncherNames(processEnv);
    expect(fields).toMatchObject({ channel: "file", outcome: "provisioned" });
  });

  it.skipIf(process.platform === "win32")(
    "refuses a secret file others may read, and still deletes it",
    () => {
      const path = secretFile(SECRET, 0o644);
      const { view, fields } = resolve(
        { [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: path },
        undefined,
        fileLane(path),
      );
      expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
      expect(existsSync(path)).toBe(false);
      expect(fields).toMatchObject({ channel: "file", outcome: "rejected" });
    },
  );

  it.skipIf(process.platform === "win32")("never follows a link planted as the secret file", () => {
    const target = secretFile(SECRET);
    const link = join(stateDir(), "launcher-secret-link");
    symlinkSync(target, link);
    const { view, fields } = resolve(
      { [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: link },
      undefined,
      fileLane(link),
    );
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
    expect(existsSync(target)).toBe(true);
    expect(fields).toMatchObject({ channel: "file", outcome: "rejected" });
  });

  it.each([
    { name: "a relative path", path: "launcher-secret" },
    { name: "a missing file", path: join(tmpdir(), "keiko-launcher-secret-missing") },
  ])("rejects $name as the secret file", ({ path }) => {
    const { view, fields } = resolve(
      { [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: path },
      undefined,
      fileLane(path),
    );
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
    expect(fields).toMatchObject({ channel: "file", outcome: "rejected" });
  });

  it.each([
    { name: "short", secret: "s".repeat(CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS - 1) },
    { name: "oversized", secret: "s".repeat(CODING_APP_SESSION_LAUNCHER_SECRET_MAX_BYTES + 1) },
    { name: "empty", secret: "" },
  ])("rejects a $name secret on standard input (fail closed)", ({ secret }) => {
    const { view, fields } = resolve(
      { [CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]: "stdin" },
      () => secret,
    );
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
    expect(fields).toMatchObject({ channel: "stdin", outcome: "rejected" });
  });

  // #4673: the launcher and the BFF apply one acceptance rule, so every channel hands the BFF the
  // value the launcher signs with under the same UTF-8 byte bound, or refuses it on both.
  describe.each(["stdin", "file"] as const)("on the %s channel", (channel) => {
    const through = (secret: string): Resolution => {
      if (channel === "stdin") {
        return resolve({ [CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]: "stdin" }, () => secret);
      }
      const path = secretFile(secret);
      return resolve(
        { [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: path },
        undefined,
        fileLane(path),
      );
    };

    it.each([
      { name: "a plain", secret: SECRET },
      { name: "a padded", secret: `  ${SECRET}\n` },
      // 256 characters, 512 UTF-8 bytes: inside the shared byte bound.
      {
        name: "a multibyte",
        secret: "\u00e4".repeat(CODING_APP_SESSION_LAUNCHER_SECRET_MAX_BYTES / 2),
      },
    ])("keeps $name secret identical to what the launcher signs with", ({ secret }) => {
      const { view, fields } = through(secret);
      expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBe(
        acceptedCodingAppSessionLauncherSecret(secret),
      );
      expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBe(secret.trim());
      expect(fields).toMatchObject({ channel, outcome: "provisioned" });
    });

    it("refuses a multibyte secret over the shared byte bound", () => {
      const secret = "\u00e4".repeat(CODING_APP_SESSION_LAUNCHER_SECRET_MAX_BYTES / 2 + 1);
      const { view, fields } = through(secret);
      expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
      expect(fields).toMatchObject({ channel, outcome: "rejected" });
    });
  });

  it("honours a secret a lab launcher still provisions in the environment", () => {
    const { view, processEnv, fields } = resolve({
      [CODING_APP_SESSION_LAUNCHER_SECRET_ENV]: SECRET,
    });
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBe(SECRET);
    expectNoLauncherNames(processEnv);
    expect(fields).toMatchObject({ channel: "environment", outcome: "provisioned" });
  });

  it("records an absent secret when no launcher named one", () => {
    const { view, fields } = resolve({});
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
    expect(fields).toMatchObject({ channel: "none", outcome: "absent" });
  });

  it("rejects a standard input that cannot be read and records a body-free diagnostic", () => {
    const records: unknown[] = [];
    resolveLauncherSecretEnv(
      { [CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]: "stdin" },
      {
        processEnv: {},
        sink: createBufferedServerLogSink(),
        diagnostics: { record: (record): void => void records.push(record) },
        readStandardInput: () => {
          throw new Error(SECRET);
        },
      },
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      operation: "coding-app-session.launcher-secret.resolved",
      errorClass: "Error",
    });
    expect(JSON.stringify(records)).not.toContain(SECRET);
    const { view, fields } = resolve(
      { [CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]: "stdin" },
      () => {
        throw new Error("closed");
      },
    );
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
    expect(fields).toMatchObject({ channel: "stdin", outcome: "rejected" });
  });

  // #4673: without a `.env`, the CLI hands this function `process.env` itself.
  it("reads the handoff before it removes the launcher names from the same environment", () => {
    const path = secretFile(SECRET);
    const shared: NodeJS.ProcessEnv = { [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: path };
    const { view, fields } = resolve(shared, undefined, fileLane(path), shared);
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBe(SECRET);
    expectNoLauncherNames(shared);
    expect(fields).toMatchObject({ channel: "file", outcome: "provisioned" });
  });

  it("reads and removes no file but this launch's own artifact", () => {
    const unrelated = secretFile(SECRET);
    const { view, fields } = resolve(
      { [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: unrelated },
      undefined,
      fileLane(join(stateDir(), "launcher-secret-expected")),
    );
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
    expect(existsSync(unrelated)).toBe(true);
    expect(fields).toMatchObject({ channel: "file", outcome: "rejected" });
    const unnamed = resolve({ [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: unrelated });
    expect(unnamed.fields).toMatchObject({ channel: "file", outcome: "rejected" });
    expect(existsSync(unrelated)).toBe(true);
  });

  it("keeps Windows on standard input and never opens a file there", () => {
    const path = secretFile(SECRET);
    const { view, fields } = resolve(
      { [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: path },
      undefined,
      { expectedSecretFile: path, platform: "win32" },
    );
    expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
    expect(existsSync(path)).toBe(true);
    expect(fields).toMatchObject({ channel: "file", outcome: "rejected" });
  });

  it.skipIf(process.platform === "win32")(
    "refuses a FIFO at the artifact without waiting on it",
    () => {
      const path = join(stateDir(), "launcher-secret-fifo");
      expect(spawnSync("mkfifo", ["-m", "600", path]).status).toBe(0);
      const { view, fields } = resolve(
        { [CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV]: path },
        undefined,
        fileLane(path),
      );
      expect(view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
      expect(fields).toMatchObject({ channel: "file", outcome: "rejected" });
    },
  );

  it("lets a foreground launch with no handoff draw its own secret, and only then", () => {
    const own = resolve({}, undefined, { selfProvisionWhenAbsent: true });
    expect(own.view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toMatch(/^[0-9a-f]{64}$/u);
    expect(own.fields).toMatchObject({ channel: "self", outcome: "provisioned" });
    expect(JSON.stringify(own.fields)).not.toContain(
      own.view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV] ?? "unset",
    );
    // A handoff that failed stays failed: it never falls back to a secret of its own.
    const failed = resolve(
      { [CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]: "stdin" },
      () => "short",
      { selfProvisionWhenAbsent: true },
    );
    expect(failed.view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
    expect(failed.fields).toMatchObject({ channel: "stdin", outcome: "rejected" });
  });
});
