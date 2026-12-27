// #4673 M-5: the install's npm user configuration carries the registry proxy's credential, so it is
// written owner-only into a fresh folder bound to the identity `mkdtemp` gave it. Each step that
// follows (the Windows DACL, the write, the checks after it and the removal of a failed attempt) is
// preceded by a check that the folder is still that object, so a folder swapped for a link, a
// junction or another directory fails closed instead of carrying the credential somewhere else.
// The DACL tool and the removal act by path, so a process of the same OS user can still race a
// check; the owner-private DACL keeps every other account out.
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";
import { unwiredSecurityLogSink, type SecurityLogSink } from "@oscharko-dev/keiko-security";
import { currentProcessId, isProcessAlive } from "@oscharko-dev/keiko-security/process-scope";
import {
  inspectWindowsOwnerPrivateFiles,
  protectWindowsOwnerPrivateFile,
  windowsOwnerPrivateDirectoryVerdict,
  windowsOwnerPrivateVerdict,
  type WindowsOpenedFileIdentity,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import {
  authenticatedProxyUrl,
  type DependencyRegistry,
  type RegistryEgressProxy,
} from "./registryEgress.js";

// What a global npm configuration of this computer must not decide for the install: the empty
// `noproxy` lets no destination bypass the egress proxy (npm ignores an empty variable), and npm's
// own certificate authorities would replace the ones it is given (`npmTrustEnvironment`).
const PINNED_SETTINGS = "noproxy=\ncafile=null\nca=null\nstrict-ssl=true\n";

// npm ends an unquoted value at a `;` or `#`, which a token may contain.
function iniValue(value: string): string {
  return /[;#\\"'\s]/u.test(value) ? JSON.stringify(value) : value;
}

function iniLine(key: string, value: string): string {
  return `${iniValue(key)}=${value}\n`;
}

/** The npm user-config line that carries the registry's credential under its own path. */
function registryAuthLine(auth: RegistryEgressUserconfigOptions["registryAuth"]): string {
  if (auth === undefined) return "";
  const url = new URL(auth.registry);
  const scope = `//${url.host}${url.pathname}`;
  const { credential } = auth;
  if (credential.kind === "bearer") {
    return iniLine(`${scope}:_authToken`, iniValue(credential.token));
  }
  const pair = Buffer.from(`${credential.username}:${credential.password}`, "utf8");
  return iniLine(`${scope}:_auth`, pair.toString("base64"));
}

function scopeLines(scopes: NonNullable<DependencyRegistry["scopes"]>): string {
  return scopes
    .map(({ scope, spellings, url, credential }) => {
      const auth = credential === undefined ? undefined : { registry: url, credential };
      const names = [...new Set([scope, ...(spellings ?? [])])];
      const lines = names.map((name) => `${name}:registry=${iniValue(url)}\n`);
      return `${lines.join("")}${registryAuthLine(auth)}`;
    })
    .join("");
}

const USERCONFIG_FOLDER_PREFIX = ".keiko-npm-";
// mkdtemp appends six characters from [A-Za-z0-9] to the prefix.
const USERCONFIG_FOLDER_NAME = /^\.keiko-npm-[A-Za-z0-9]{6}$/u;

// The first line of every user configuration names the Keiko process that wrote it; npm reads a
// `;` line as a comment.
const OWNER_LINE = /^; keiko-owner-pid=(\d{1,10})\n/u;

function ownerLine(pid: number): string {
  return `; keiko-owner-pid=${String(pid)}\n`;
}

/** The process id a left user configuration names, or undefined when it is not Keiko's own. */
function ownerOf(directory: string): number | undefined {
  const userconfig = join(directory, ".npmrc");
  // No configuration file in it: it holds no credential Keiko wrote, so it stays. A file that
  // exists but cannot be read stops the install (fail closed), never a guess.
  if (lstatSync(userconfig, { throwIfNoEntry: false })?.isFile() !== true) return undefined;
  const match = OWNER_LINE.exec(readFileSync(userconfig, "utf8"));
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/**
 * Removes the user-configuration folders an earlier install left in `parent` because the Keiko
 * process that wrote them ended before it could remove them (a crash, a forced quit). They can
 * hold the registry's credential (#4877), and `parent` may be the person's own tree, so none may
 * outlive the process that wrote it. A folder is removed only when it has mkdtemp's exact name
 * shape, is a real folder (never a link or junction), carries Keiko's owner line, and that owner
 * is neither this process nor any other running one (a liveness Keiko cannot establish counts as
 * running): an install of this or another Keiko process
 * that is still running keeps its folder, and a person's own folder of that name is never touched.
 * A removal that fails is thrown, so the install stops before it writes another credential.
 */
export function sweepStaleRegistryEgressUserconfigs(
  parent: string,
  remove: (directory: string) => void = removeFolder,
  runs: (pid: number) => boolean = isProcessAlive,
): number {
  let swept = 0;
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!USERCONFIG_FOLDER_NAME.test(entry.name)) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const directory = join(parent, entry.name);
    const owner = ownerOf(directory);
    if (owner === undefined || owner === currentProcessId() || runs(owner)) continue;
    remove(directory);
    swept += 1;
  }
  return swept;
}

/** Where the user configuration's owner-only custody is established. */
export interface RegistryEgressUserconfigOptions {
  /** The host platform; Windows ignores POSIX modes, so its folder gets an owner-private DACL. */
  readonly platform?: NodeJS.Platform | undefined;
  /** Where Windows' DACL tools report a refusal. */
  readonly securityLogSink?: SecurityLogSink | undefined;
  /** Test seam: Keiko's owner-private DACL primitive. */
  readonly protectDirectory?: typeof protectWindowsOwnerPrivateFile | undefined;
  /** Test seam: Keiko's owner-private descriptor inspection. */
  readonly inspect?: typeof inspectWindowsOwnerPrivateFiles | undefined;
  /** Test seam: removes the user configuration's folder, once it is known to be that folder. */
  readonly removeDirectory?: ((directory: string) => void) | undefined;
  /** Test seam: whether the process a left user configuration names still runs. */
  readonly processRuns?: ((pid: number) => boolean) | undefined;
  /** Test seam: reads the identity of the folder `mkdtemp` just made. */
  readonly identifyFolder?: ((directory: string) => WindowsOpenedFileIdentity) | undefined;
  /**
   * The registry's own credential (#4877), resolved host-side from the person's configuration. It
   * goes into the same owner-only file as the proxy credential, scoped to the registry's path as npm
   * scopes it, so npm sends it to that registry only.
   */
  readonly registryAuth?:
    | {
        readonly registry: string;
        readonly credential: NonNullable<DependencyRegistry["credential"]>;
      }
    | undefined;
  /** The scopes that read from a registry of their own (#4885), each with its own credential. */
  readonly scopes?: DependencyRegistry["scopes"];
}

/** The install's npm user configuration, bound to the identity of the folder that holds it. */
export interface RegistryEgressUserconfig {
  /** The path npm reads as its user configuration. */
  readonly path: string;
  /**
   * Removes the folder, only while it is still the folder that was made; a replaced folder is
   * left where it is and the removal throws `registry-egress-userconfig-folder-replaced`.
   */
  remove(): void;
}

/**
 * Writes the install's npm user configuration, owner-only, in a fresh owner-only folder under
 * `parent` (the install's execution root, the only place its step may read), and returns it with
 * an identity-checked removal. On Windows the folder gets Keiko's owner-private DACL, inherited by
 * the file, before the credential is written, and both are inspected before the file is handed to
 * npm. A folder whose custody or write fails is removed, if it is still the folder that was made,
 * and the failure kept. A folder whose identity cannot be read holds no credential yet and is left
 * in place rather than removed by path alone.
 */
export function writeRegistryEgressUserconfig(
  parent: string,
  proxy: Pick<RegistryEgressProxy, "url" | "credential">,
  options: RegistryEgressUserconfigOptions = {},
): RegistryEgressUserconfig {
  sweepStaleRegistryEgressUserconfigs(
    parent,
    options.removeDirectory ?? removeFolder,
    options.processRuns ?? isProcessAlive,
  );
  const directory = mkdtempSync(join(parent, USERCONFIG_FOLDER_PREFIX));
  const made = (options.identifyFolder ?? identifyFolder)(directory);
  const remove = options.removeDirectory ?? removeFolder;
  const userconfig = join(directory, ".npmrc");
  try {
    const windows = (options.platform ?? process.platform) === "win32";
    if (windows) {
      assertSameFolder(directory, made);
      protectFolder(directory, options);
    }
    assertSameFolder(directory, made);
    const url = authenticatedProxyUrl(proxy);
    const auth = registryAuthLine(options.registryAuth) + scopeLines(options.scopes ?? []);
    const owner = ownerLine(currentProcessId());
    writeCredential(
      userconfig,
      `${owner}proxy=${url}\nhttps-proxy=${url}\n${PINNED_SETTINGS}${auth}`,
      (opened) => {
        if (windows) assertWindowsCustody(directory, userconfig, opened, options);
      },
    );
    assertSameFolder(directory, made);
  } catch (error) {
    removeUnwrittenUserconfig(directory, made, error, remove);
    throw error;
  }
  return {
    path: userconfig,
    remove: (): void => {
      // Already gone, as after a cancelled install: nothing to remove and nothing to protect.
      if (lstatSync(directory, { throwIfNoEntry: false }) === undefined) return;
      assertSameFolder(directory, made);
      remove(directory);
    },
  };
}

function identifyFolder(directory: string): WindowsOpenedFileIdentity {
  return identityOf(lstatSync(directory, { bigint: true }));
}

function identityOf(stat: BigIntStats): WindowsOpenedFileIdentity {
  return { dev: stat.dev, ino: stat.ino };
}

function sameIdentity(left: WindowsOpenedFileIdentity, right: WindowsOpenedFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function protectFolder(directory: string, options: RegistryEgressUserconfigOptions): void {
  (options.protectDirectory ?? protectWindowsOwnerPrivateFile)(directory, {
    inheritToChildren: true,
    securityLogSink: options.securityLogSink ?? unwiredSecurityLogSink(),
  });
}

// The folder the credential goes into must still be the very directory `mkdtemp` made.
function assertSameFolder(directory: string, made: WindowsOpenedFileIdentity): void {
  const entry = lstatSync(directory, { bigint: true });
  if (entry.isSymbolicLink() || !entry.isDirectory() || !sameIdentity(identityOf(entry), made)) {
    throw new Error("registry-egress-userconfig-folder-replaced");
  }
}

// Creates the file exclusively, writes it through its own descriptor and checks that descriptor
// before it is closed, so the check is about the object that holds the credential.
function writeCredential(
  path: string,
  content: string,
  check: (opened: WindowsOpenedFileIdentity) => void,
): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    // writeFileSync on a descriptor writes until the whole content is on it.
    writeFileSync(fd, content);
    check(identityOf(fstatSync(fd, { bigint: true })));
  } catch (error) {
    closeAfterFailure(fd, error);
    throw error;
  }
  closeSync(fd);
}

// A descriptor that fails to close after a failed write is reported beside that failure.
function closeAfterFailure(fd: number, error: unknown): void {
  try {
    closeSync(fd);
  } catch (closeError) {
    throw new AggregateError([error, closeError], "registry-egress-userconfig-close-failed", {
      cause: closeError,
    });
  }
}

// Both objects must carry Keiko's owner-private descriptor under the confidentiality policy of
// secret material, and both must be the objects that were made and written.
function assertWindowsCustody(
  directory: string,
  userconfig: string,
  opened: WindowsOpenedFileIdentity,
  options: RegistryEgressUserconfigOptions,
): void {
  const inspection = (options.inspect ?? inspectWindowsOwnerPrivateFiles)([directory, userconfig], {
    securityLogSink: options.securityLogSink ?? unwiredSecurityLogSink(),
  });
  const [folderFacts, fileFacts] = inspection.files;
  const current = identityOf(lstatSync(directory, { bigint: true }));
  const folder =
    folderFacts === undefined
      ? undefined
      : windowsOwnerPrivateDirectoryVerdict(folderFacts, inspection.principal, current, "none");
  const file =
    fileFacts === undefined
      ? undefined
      : windowsOwnerPrivateVerdict(fileFacts, inspection.principal, opened, "none");
  if (folder?.kind !== "owner-private" || file?.kind !== "owner-private") {
    throw new Error("registry-egress-userconfig-custody-refused");
  }
}

function removeFolder(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
}

// Removes the folder of a user configuration that could not be written, only while it is still the
// folder that was made: a replaced one is left where it is. A removal that fails, or a folder that
// was replaced, is thrown beside the write's failure, never in its place.
function removeUnwrittenUserconfig(
  directory: string,
  made: WindowsOpenedFileIdentity,
  error: unknown,
  remove: (directory: string) => void,
): void {
  try {
    assertSameFolder(directory, made);
    remove(directory);
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], "registry-egress-userconfig-cleanup-failed", {
      cause: cleanupError,
    });
  }
}
