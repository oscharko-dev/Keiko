import { lendTempDirectories, makeTempDirectory } from "@oscharko-dev/keiko-security";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * What a conversion run reports when its private directory could not be removed: the leftover is an
 * empty private repository skeleton outside the workspace, never a statement about its content.
 */
export interface GitConversionSandboxCleanupFailure {
  readonly error: unknown;
}

export interface GitConversionSandboxOptions {
  readonly onCleanupFailure?: ((failure: GitConversionSandboxCleanupFailure) => void) | undefined;
  /** The private `info/attributes`: the only attributes the process reads at highest precedence. */
  readonly attributes?: string | undefined;
  /** A test seam: where the private directory is created (default: the OS temporary directory). */
  readonly parent?: string | undefined;
}

export const GIT_CONVERSION_EMPTY_CONFIG = "empty-config";
/** Closed failure code: the private conversion directory could not be created. */
export const GIT_CONVERSION_SANDBOX_UNAVAILABLE = "git-conversion-sandbox-unavailable";

function createDirectory(parent: string): string {
  try {
    return makeTempDirectory("keiko-conversion-", parent);
  } catch (error) {
    throw new Error(GIT_CONVERSION_SANDBOX_UNAVAILABLE, { cause: error });
  }
}

function configText(objectIdLength: 40 | 64): string {
  const sha256 = objectIdLength === 64;
  return (
    `[core]\n\trepositoryFormatVersion = ${sha256 ? "1" : "0"}\n\tbare = false\n` +
    (sha256 ? "[extensions]\n\tobjectFormat = sha256\n" : "")
  );
}

/**
 * Runs `use` with the path of a private, empty Git directory: no configuration, no hooks,
 * no index and only the attributes it is given. A Git process pointed at it (`GIT_DIR`) with the workspace as
 * its work tree reads the workspace's `.gitattributes` for the line-ending conversion but can load
 * no `filter.<name>` driver, because no configuration it could be defined in exists. A driver added
 * to the repository's configuration after the staging read its configuration therefore cannot run
 * (#4491). The directory is created owner-only, outside the workspace, and removed afterwards.
 */
export async function withGitConversionSandbox<T>(
  objectIdLength: 40 | 64,
  use: (directory: string) => Promise<T>,
  options: GitConversionSandboxOptions = {},
): Promise<T> {
  const directory = createDirectory(options.parent ?? tmpdir());
  try {
    mkdirSync(join(directory, "refs"), { mode: 0o700 });
    mkdirSync(join(directory, "objects"), { mode: 0o700 });
    // An empty owner-only file every platform reads as "no configuration": the Git configuration
    // scopes are pointed at it instead of a null device, whose spelling differs on Windows.
    writeFileSync(join(directory, GIT_CONVERSION_EMPTY_CONFIG), "", { flag: "wx", mode: 0o600 });
    mkdirSync(join(directory, "info"), { mode: 0o700 });
    writeFileSync(join(directory, "info", "attributes"), options.attributes ?? "", {
      flag: "wx",
      mode: 0o600,
    });
    writeFileSync(join(directory, "HEAD"), "ref: refs/heads/keiko\n", { flag: "wx", mode: 0o600 });
    writeFileSync(join(directory, "config"), configText(objectIdLength), {
      flag: "wx",
      mode: 0o600,
    });
    lendTempDirectories([directory]);
    return await use(directory);
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      options.onCleanupFailure?.({ error });
    }
  }
}
