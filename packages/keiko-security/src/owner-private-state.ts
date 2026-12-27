// The private state of a standalone local server (#4955): its `--config` file, its owner-private
// state directory and the exclusive guard files in it. One composition of this package's own
// primitives, moved from the Jira and GitHub connectors (ADR-0186) so that a further standalone
// server can share it instead of copying it. Most refusals name the server through its `subject`.
import { Buffer } from "node:buffer";
import { closeSync, fstatSync, lstatSync, readSync } from "node:fs";
import { platform } from "node:os";
import { dirname, isAbsolute, join, toNamespacedPath } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  assertSqliteStatePath,
  chmodIfPresent,
  FILE_MODE,
  openSafeArtifactFile,
} from "./fs-hardening.js";
import { nullSecurityLogSink, type SecurityLogSink } from "./log-port.js";
import { acquireSqliteFileGuard } from "./sqlite-file-guard.js";
import {
  inspectWindowsOwnerPrivateFiles,
  windowsOwnerPrivateVerdict,
} from "./windows-owner-private.js";
import { secureWindowsVaultDirectory } from "./windows-vault-custody.js";

const CONFIGURATION_BYTES = 65_536;

/**
 * A refusal the server can show the person: its guidance says what to change. The primitives below
 * these checks keep their own classes, so a server must classify other errors too, among them
 * `SafeArtifactFileError` (a missing, linked or, on POSIX, shared file), `SqliteStatePathError` and
 * `WindowsVaultCustodyError`.
 */
export class InputError extends Error {
  public constructor(
    public readonly guidance: string,
    public readonly kind: "invalid" | "permission" = "invalid",
  ) {
    super(guidance);
  }
}

export interface OwnerPrivateState {
  /**
   * Refuses a directory that another account can reach. Windows makes it private first; a
   * directory that cannot be inspected there is accepted, and `log` and the process custody summary
   * record it as `unattested`.
   */
  readonly assertPrivateDirectory: (directory: string, log: SecurityLogSink) => void;
  /** The text of an opened regular UTF-8 file of at most `limit` bytes; any other is refused. */
  readonly readBoundedFile: (descriptor: number, limit: number) => string;
  /** The same for a file at `path` that only the current account can reach. */
  readonly readPrivateFile: (
    path: string,
    limit: number,
    purpose: "configuration" | "credential",
    log?: SecurityLogSink,
  ) => string;
  /** Parses the JSON file that exactly `--config <absolute path>` names. */
  readonly loadConfiguration: <T>(
    args: readonly string[],
    parse: (value: unknown, base: string) => T,
  ) => T;
}

/**
 * The exclusive guard `file` in `directory`, or `undefined` while another holder, in this or another
 * process, has it. Check the directory with `assertPrivateDirectory` first; `file` is a plain name
 * the server chose.
 */
export function acquireStateGuard(directory: string, file: string): DatabaseSync | undefined {
  const path = join(directory, file);
  assertSqliteStatePath(path);
  return acquireSqliteFileGuard(toNamespacedPath(path), () => {
    chmodIfPresent(path, FILE_MODE);
  });
}

function assertPrivateDirectory(subject: string, directory: string, log: SecurityLogSink): void {
  if (process.platform === "win32") {
    secureWindowsVaultDirectory({ directory, sink: log });
    return;
  }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new InputError(`Choose an owner-private ${subject} state directory.`);
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Windows PowerShell 5.1 writes UTF-16 with `>`. The decoder's own error has no more to say.
    throw new InputError("Save the file as UTF-8 text and try again.");
  }
}

function readBoundedFile(subject: string, descriptor: number, limit: number): string {
  const stat = fstatSync(descriptor);
  if (!stat.isFile() || stat.size > limit)
    throw new InputError(`Use a regular file within the ${subject}'s file size limit.`);
  const buffer = Buffer.alloc(limit + 1);
  let bytes = 0;
  while (bytes < buffer.length) {
    const count = readSync(descriptor, buffer, bytes, buffer.length - bytes, null);
    if (count === 0) break;
    bytes += count;
  }
  if (bytes > limit) throw new InputError(`Use a file within the ${subject}'s size limit.`);
  return decodeUtf8(buffer.subarray(0, bytes));
}

function assertWindowsOwnerPrivate(
  descriptor: number,
  path: string,
  purpose: "configuration" | "credential",
  log: SecurityLogSink,
): void {
  const opened = fstatSync(descriptor, { bigint: true });
  const { principal, files } = inspectWindowsOwnerPrivateFiles([path], { securityLogSink: log });
  const facts = files[0];
  if (
    facts === undefined ||
    windowsOwnerPrivateVerdict(facts, principal, opened, "none").kind !== "owner-private"
  )
    throw new InputError(
      `Keiko could not confirm that the ${purpose} file is private to your account. Limit access to the file to its owner, keep it in a folder that nobody else can change, and try again.`,
      "permission",
    );
}

function readPrivateFile(
  subject: string,
  path: string,
  limit: number,
  purpose: "configuration" | "credential",
  log: SecurityLogSink,
): string {
  const descriptor = openSafeArtifactFile(path, {
    mode: "read",
    trustedRoot: dirname(path),
    artifactClass: "integrity-artifact",
  });
  try {
    if (platform() === "win32") assertWindowsOwnerPrivate(descriptor, path, purpose, log);
    return readBoundedFile(subject, descriptor, limit);
  } finally {
    closeSync(descriptor);
  }
}

function loadConfiguration<T>(
  subject: string,
  args: readonly string[],
  parse: (value: unknown, base: string) => T,
): T {
  const configFile = args[1];
  if (
    args.length !== 2 ||
    args[0] !== "--config" ||
    configFile === undefined ||
    !isAbsolute(configFile)
  )
    throw new InputError(
      `Start the ${subject} with --config and an absolute path to the owner-private JSON file.`,
    );
  const contents = readPrivateFile(
    subject,
    configFile,
    CONFIGURATION_BYTES,
    "configuration",
    nullSecurityLogSink(),
  );
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new InputError(`Provide valid JSON in the ${subject} configuration file.`);
    throw error;
  }
  return parse(value, dirname(configFile));
}

/** The checks bound to the name a person knows the server by. */
export function ownerPrivateState(subject: string): OwnerPrivateState {
  return {
    assertPrivateDirectory: (directory, log): void => {
      assertPrivateDirectory(subject, directory, log);
    },
    readBoundedFile: (descriptor, limit): string => readBoundedFile(subject, descriptor, limit),
    readPrivateFile: (path, limit, purpose, log = nullSecurityLogSink()): string =>
      readPrivateFile(subject, path, limit, purpose, log),
    loadConfiguration: (args, parse) => loadConfiguration(subject, args, parse),
  };
}
