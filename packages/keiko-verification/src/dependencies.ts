// Dependency bootstrap (ADR-0043 D17). A plan's package scripts run against the workspace's
// installed dependencies, and a managed task worktree is a clean checkout without them (Coding
// Workbench run 15, 2026-09-10: every `build` step failed within 200 ms on a missing binary, and
// the model had no governed way to install anything). Before the first script step the
// orchestrator installs the manifest's declared dependencies when the installed tree is not
// current. Only the bootstrap fetches packages. Its `npm install --ignore-scripts` executes
// no package or project code. Project steps use their own execution policy and never receive
// the install's proxy configuration. The install child gets the ephemeral HOME every
// governed command gets. A project `.npmrc` may contain only explicit script-restricting flags;
// source, credential, interpolation and execution overrides refuse the bootstrap.
//
// Host network makes every source npm would contact part of that boundary (CodeRabbit review, PR
// #3452: CWE-918, CWE-494). Before npm runs, each specifier the root manifest and every workspace
// member's manifest declare must resolve through the registry (a version, a range, a dist-tag, or
// an `npm:` alias of one), and each entry of a lockfile, or of the tree npm already installed, must
// be fetched over HTTPS from the approved registry against an integrity hash, or be a folder or link
// inside the workspace. A URL, a Git remote, a path or a tarball names a destination nobody approved
// and refuses the bootstrap. A registry package may itself name such a source, where no pre-install
// check can see it, so the install is confined as well (registryEgress.ts): npm reaches the network
// only through a loopback proxy that tunnels to the approved registry and refuses every other
// destination, and npm itself refuses Git, URL and tarball-file dependencies and any folder a
// package below the workspace's own manifests names. After npm exits, the tree it installed is
// still held to the same rule.

import { ISOLATION_UNAVAILABLE_DENIAL_PREFIX } from "./plan.js";
import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";
import { redact, type SecurityLogSink } from "@oscharko-dev/keiko-security";
import {
  CommandCancelledError,
  CommandDeniedError,
  CommandTimeoutError,
  DEFAULT_SANDBOX_POLICY,
  runCommand,
  type CommandResult,
  type CommandRule,
  type RunCommandDeps,
  type SpawnFn,
} from "@oscharko-dev/keiko-tools";
import {
  isWithinWorkspace,
  type WorkspaceFs,
  type WorkspaceInfo,
  type WorkspaceStat,
} from "@oscharko-dev/keiko-workspace";
import { isRootRelativeFileIdentifier } from "@oscharko-dev/keiko-contracts/runtime/editor-workspace-path";
import {
  DEPENDENCY_INSTALL_LIMITS,
  VERIFICATION_RUNAWAY_OUTPUT_BYTES,
  type VerificationDependencyConsumer,
  type VerificationDependencyRefusalReason,
  type VerificationDependencyState,
  type VerificationDependencySummary,
  type VerificationLockfileState,
} from "@oscharko-dev/keiko-contracts/runtime/verification";
import { outputExcerpt } from "./excerpt.js";
import { hostShellRefusal } from "./hostShellDependencies.js";
import {
  proxiedPlainForwarder,
  proxiedUpstreamConnector,
  registryEgressEnv,
  type DependencyRegistry,
  startRegistryEgressProxy,
  type RegistryEgressCounts,
  type RegistryEgressProxy,
} from "./registryEgress.js";
import {
  writeRegistryEgressUserconfig,
  type RegistryEgressUserconfig,
} from "./registryEgressUserconfig.js";
import { workspaceMemberRoots } from "./workspaceMembers.js";

// Only `npm install` with lifecycle scripts disabled; the argument vector is fixed by this module
// and never model-supplied, so the rule is a second, independent statement of the same invariant.
export const DEPENDENCY_INSTALL_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "npm",
    allowedSubcommands: Object.freeze(["install"]),
    forbidLeadingFlags: true,
    denyFlags: Object.freeze(["-c", "--call"]),
  },
]);

// Every governed install passes `--no-save` (#4522, #4878): npm then writes neither package.json nor
// a lockfile (a project without one does not gain one), so the person's own files stay as they are
// and only the tree under `node_modules` changes. That holds for every consumer, because the
// governed steps install into the person's folder too (Seatbelt on macOS, a container or bubblewrap elsewhere).
export const DEPENDENCY_INSTALL_ARGS: readonly string[] = Object.freeze([
  "install",
  "--ignore-scripts",
  "--no-save",
  "--no-audit",
  "--no-fund",
  "--no-progress",
  "--loglevel=error",
]);

/**
 * npm's default registry: the one origin a lockfile entry may be fetched from when the person has
 * not configured another. The child's HOME is ephemeral and a project `.npmrc` admits only
 * script restrictions or an opt-out when no root lockfile exists. It cannot change the registry.
 */
export const DEPENDENCY_APPROVED_REGISTRY = "https://registry.npmjs.org/";

/**
 * How the install's registry was decided: a usable registry, or `unusable` when the person's
 * configuration names one the install cannot use (an unresolved placeholder, an unreadable
 * configuration file, or a refused credential). An unusable configured registry refuses the install;
 * it is never replaced by the public registry, which a network behind an artifact gateway does not
 * reach.
 */
export type DependencyRegistryResolution = DependencyRegistry | "unusable";
export type { DependencyRegistry };

const PUBLIC_DEPENDENCY_REGISTRY: DependencyRegistry = { url: DEPENDENCY_APPROVED_REGISTRY };
const PUBLIC_REGISTRY_ORIGIN = new URL(DEPENDENCY_APPROVED_REGISTRY).origin;

function registryOrigin(registry: DependencyRegistryResolution | undefined): string {
  return new URL(registryOf(registry).url).origin;
}

function registryOf(registry: DependencyRegistryResolution | undefined): DependencyRegistry {
  return registry === undefined || registry === "unusable" ? PUBLIC_DEPENDENCY_REGISTRY : registry;
}

// package.json is small; the cap only stops a pathological file from being parsed.
const MANIFEST_MAX_BYTES = 1_048_576;
// A lockfile lists every installed package; the cap only stops a pathological one from being parsed.
const LOCKFILE_MAX_BYTES = 64 * 1_048_576;
const MANIFEST = "package.json";
const LOCKFILES: readonly string[] = ["package-lock.json", "npm-shrinkwrap.json"];
const INSTALLED_TREE_MARKER = join("node_modules", ".package-lock.json");
// Process-owned receipt: repository files cannot create or extend installation authority.
// Restarts discard receipts and require a fresh successful bootstrap.
const completedInstalls = new Map<
  string,
  {
    readonly targetIdentity: string;
    readonly fingerprint: string;
    // The identity of npm's hidden lockfile this install left: the run's own shell judges the tree
    // by it, because the shell writes caches into `node_modules` itself (#4522).
    readonly marker: string | undefined;
  }
>();
// Folders where this process started an install that has not completed: npm may already have
// written its hidden lockfile, so the tree stays this process's to install again (#4522).
const pendingInstalls = new Set<string>();
const MAX_INSTALL_RECEIPTS = 32;
const MAX_INSTALL_ENTRIES = 100_000;
// Every lockfile npm reads a source from: the root lockfiles and the tree it already installed.
const SOURCE_LOCKFILES: readonly string[] = [...LOCKFILES, INSTALLED_TREE_MARKER];
const LOCKFILE_VERSIONS: ReadonlySet<unknown> = new Set<unknown>([2, 3]);
const PROJECT_NPM_CONFIG = ".npmrc";
const SAFE_PROJECT_NPM_SETTINGS: ReadonlySet<string> = new Set([
  "strict-allow-scripts=true",
  "ignore-scripts=true",
  "engine-strict=true",
]);
const DECLARATION_SECTIONS: readonly string[] = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
];
// Every section npm installs from: the declarations, plus the peers npm 7+ installs with them.
const SOURCE_SECTIONS: readonly string[] = [...DECLARATION_SECTIONS, "peerDependencies"];

// npm-package-arg reads a specifier as a location (a URL, a Git remote or hosted shorthand, a path, a
// tarball) when it carries a scheme or host separator, a path separator, starts like a path, or
// names a tarball file. Everything else is a version, a range or a dist-tag: only the registry
// resolves it.
const LOCATION_SPECIFIER = /[:/\\]|^\.|\.(?:tgz|tar|tar\.gz)$/iu;
const NPM_ALIAS = "npm:";
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/u;
// A lockfile location npm installs into, as opposed to a folder of the workspace itself.
const INSTALL_LOCATION = /(?:^|\/)node_modules\//u;
// One Subresource Integrity hash in an algorithm npm verifies; an entry may list several.
const INTEGRITY_HASH = /^sha(?:1|256|384|512)-[A-Za-z0-9+/]+={0,2}$/u;

// The plan's own refusals; the contract's closed vocabulary adds the egress and installed-tree ones.
export type DependencyBootstrapRefusal = Exclude<
  VerificationDependencyRefusalReason,
  "egress-destination-refused" | "installed-lockfile-unreadable" | "installed-unapproved-source"
>;

export type DependencyBootstrapPlan =
  | { readonly kind: "none" }
  // A tree this process did not install, left alone for the run's own shell (#4522).
  | {
      readonly kind: "foreign-tree";
      readonly lockfile: VerificationLockfileState;
      // Whether this process still holds a receipt for an install npm has since rewritten.
      readonly receipt: "missing" | "changed";
    }
  | { readonly kind: "current"; readonly lockfile: VerificationLockfileState }
  | { readonly kind: "install"; readonly lockfile: VerificationLockfileState }
  | {
      readonly kind: "refused";
      readonly reason: DependencyBootstrapRefusal;
      readonly lockfile: VerificationLockfileState;
    };

export interface DependencyBootstrapDeps {
  readonly workspace: WorkspaceInfo;
  readonly fs: WorkspaceFs;
  readonly spawn: SpawnFn;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly now: () => number;
  // Server-measured execution metadata only; npm receives no model-supplied flags.
  readonly dependencyInstallTarget?:
    | {
        readonly os: "linux" | "darwin" | "win32";
        readonly cpu: "arm64" | "x64";
        readonly libc: "glibc" | "musl" | "none";
        readonly nodeVersion: string;
        readonly nodeAbi: string;
        readonly napiVersion: string;
        readonly runtimeIdentitySha256: string;
      }
    | undefined;
  readonly resolveDependencyInstallTarget?:
    (() => Promise<NonNullable<DependencyBootstrapDeps["dependencyInstallTarget"]>>) | undefined;
  readonly windowsWorkbenchHost?: RunCommandDeps["windowsWorkbenchHost"];
  // Only the orchestrator can recognize a proven non-start and select the host for the plan.
  readonly windowsHostAfterProbe?:
    | ((
        error: unknown,
      ) => Pick<RunCommandDeps, "windowsWorkbenchHost" | "sandboxAvailability"> | undefined)
    | undefined;
  /**
   * The platform of a host-native consumer that shares the workspace's installed tree (the native
   * coding runtime's shell). An install for another platform would replace that consumer's native
   * bindings in the shared tree, so it is refused (`install-target-foreign`); absent, any measured
   * target installs as before.
   */
  readonly sharedHostPlatform?: HostInstallPlatform | undefined;
  /**
   * Who the tree is installed for (#4522). `host-shell` installs for the native runtime's own shell
   * on this host, whose check runs where no governed step can: its own refusals then apply
   * (`hostShellDependencies.ts`). Absent is the governed verifier's own steps, as before.
   */
  readonly consumer?: VerificationDependencyConsumer | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly resolveExecutable?: RunCommandDeps["resolveExecutable"];
  readonly onTerminated?: RunCommandDeps["onTerminated"];
  readonly sandboxAvailability?: RunCommandDeps["sandboxAvailability"];
  readonly platform?: RunCommandDeps["platform"];
  /** Where Windows' DACL tool reports a refusal while the proxy credential is protected. */
  readonly securityLogSink?: SecurityLogSink | undefined;
  // Starts the registry egress proxy the install runs behind; tests inject their own.
  readonly startEgressProxy?: (() => Promise<RegistryEgressProxy>) | undefined;
  /** The registry the install reads from; npm's public registry when absent (#4877). */
  readonly registry?: DependencyRegistryResolution | undefined;
  readonly onFailure?:
    | ((failure: {
        readonly stage: "proxy-start" | "post-proxy" | "command" | "inspection" | "target-probe";
        readonly error: unknown;
      }) => void)
    | undefined;
}

function reportDependencyBootstrapFailure(
  deps: Pick<DependencyBootstrapDeps, "onFailure">,
  stage: "proxy-start" | "post-proxy" | "command" | "inspection" | "target-probe",
  error: unknown,
): void {
  deps.onFailure?.({ stage, error });
}

export interface DependencyBootstrapOutcome {
  readonly summary: VerificationDependencySummary;
  // Redacted tail of the install output when it did not succeed — for the caller's repair loop,
  // never for the report (see excerpt.ts).
  readonly excerpt?: string | undefined;
}

function statOrUndefined(fs: WorkspaceFs, path: string): WorkspaceStat | undefined {
  try {
    return fs.exists(path) ? fs.stat(path) : undefined;
  } catch {
    return undefined;
  }
}

type ManifestRead = Readonly<Record<string, unknown>> | "absent" | "unreadable";
type LockfileVerdict = "approved" | "unapproved-source" | "lockfile-unreadable";

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A JSON object read from a file within its size cap; undefined when the file is not one.
function parsedJsonObject(
  path: string,
  fs: WorkspaceFs,
  maxBytes: number,
): Readonly<Record<string, unknown>> | undefined {
  const stat = statOrUndefined(fs, path);
  if (stat === undefined || !stat.isFile || stat.size > maxBytes) return undefined;
  try {
    const parsed: unknown = JSON.parse(fs.readFileUtf8(path));
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function declaredDependencyCount(manifest: Readonly<Record<string, unknown>>): number {
  return DECLARATION_SECTIONS.reduce((count, section) => {
    const entries = manifest[section];
    return isPlainObject(entries) ? count + Object.keys(entries).length : count;
  }, 0);
}

function readManifest(root: string, fs: WorkspaceFs): ManifestRead {
  const path = join(root, MANIFEST);
  if (statOrUndefined(fs, path) === undefined) return "absent";
  return parsedJsonObject(path, fs, MANIFEST_MAX_BYTES) ?? "unreadable";
}

function isRegistrySpecifier(specifier: string): boolean {
  if (!specifier.startsWith(NPM_ALIAS)) return !LOCATION_SPECIFIER.test(specifier);
  const aliased = specifier.slice(NPM_ALIAS.length);
  const versionAt = aliased.indexOf("@", 1);
  const name = versionAt === -1 ? aliased : aliased.slice(0, versionAt);
  const range = versionAt === -1 ? "" : aliased.slice(versionAt + 1);
  return PACKAGE_NAME.test(name) && !LOCATION_SPECIFIER.test(range);
}

function specifiersApproved(section: unknown): boolean {
  if (section === undefined || section === null) return true;
  return (
    isPlainObject(section) &&
    Object.values(section).every(
      (specifier) => typeof specifier === "string" && isRegistrySpecifier(specifier),
    )
  );
}

// An override replaces a specifier anywhere in the tree, so its values are specifiers too; "$name"
// refers to a direct dependency's own specifier, which is checked where it is declared.
function isOverrideSpecifier(value: string): boolean {
  return value.startsWith("$") ? PACKAGE_NAME.test(value.slice(1)) : isRegistrySpecifier(value);
}

function overridesApproved(overrides: unknown): boolean {
  const pending: unknown[] = [overrides];
  while (pending.length > 0) {
    const value = pending.pop();
    if (isPlainObject(value)) {
      for (const nested of Object.values(value)) pending.push(nested);
    } else if (typeof value !== "string" || !isOverrideSpecifier(value)) {
      return false;
    }
  }
  return true;
}

// npm links every folder a workspace pattern matches; a pattern must stay inside the workspace.
function workspacesContained(workspaces: unknown): workspaces is readonly string[] {
  return (
    Array.isArray(workspaces) && workspaces.every((pattern: unknown) => isContainedPath(pattern))
  );
}

// Every section npm installs from names a registry specifier.
function declaredSourcesApproved(manifest: Readonly<Record<string, unknown>>): boolean {
  return SOURCE_SECTIONS.every((section) => specifiersApproved(manifest[section]));
}

function manifestSourcesApproved(manifest: Readonly<Record<string, unknown>>): boolean {
  return (
    declaredSourcesApproved(manifest) &&
    (manifest.overrides === undefined || overridesApproved(manifest.overrides)) &&
    (manifest.workspaces === undefined || workspacesContained(manifest.workspaces))
  );
}

function isContainedPath(value: unknown): boolean {
  return typeof value === "string" && isRootRelativeFileIdentifier(value);
}

function isApprovedRegistryUrl(value: unknown, approvedOrigin: string): boolean {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.username === "" &&
    url.password === "" &&
    // A lockfile written against npm's public registry stays installable behind a gateway: npm's
    // default `replace-registry-host` moves such a URL onto the configured registry, and the egress
    // proxy still reaches only that registry's origin, so nothing reaches the public one. The
    // configured registry's own origin carries its own scheme (an internal `http` gateway).
    (url.origin === approvedOrigin || url.origin === PUBLIC_REGISTRY_ORIGIN)
  );
}

function isIntegrity(value: unknown): boolean {
  return typeof value === "string" && value.split(" ").every((hash) => INTEGRITY_HASH.test(hash));
}

// An installed package is a link into the workspace, bundled inside its parent's verified tarball,
// or fetched from the approved registry against its integrity hash.
function installedEntryApproved(
  entry: Readonly<Record<string, unknown>>,
  approvedOrigin: string,
): boolean {
  if (entry.link === true) return isContainedPath(entry.resolved);
  if (entry.inBundle === true) return true;
  return (
    isIntegrity(entry.integrity) &&
    (entry.resolved === undefined || isApprovedRegistryUrl(entry.resolved, approvedOrigin))
  );
}

// A location is the workspace root (""), a folder inside it (a workspace member, which has no source
// of its own), or an install location under node_modules; none may leave the workspace.
function lockfileEntryApproved(location: string, entry: unknown, approvedOrigin: string): boolean {
  if (!isPlainObject(entry)) return false;
  if (location !== "" && !isContainedPath(location)) return false;
  return INSTALL_LOCATION.test(location)
    ? installedEntryApproved(entry, approvedOrigin)
    : entry.resolved === undefined;
}

// Undefined when the file is absent. Versions 2 and 3 carry the `packages` map npm 7+ installs
// from; version 1 would make npm re-resolve every package, so it is refused as unreadable.
function lockfileVerdict(
  path: string,
  fs: WorkspaceFs,
  approvedOrigin: string,
): LockfileVerdict | undefined {
  if (statOrUndefined(fs, path) === undefined) return undefined;
  const lockfile = parsedJsonObject(path, fs, LOCKFILE_MAX_BYTES);
  if (lockfile === undefined || !LOCKFILE_VERSIONS.has(lockfile.lockfileVersion)) {
    return "lockfile-unreadable";
  }
  const packages = lockfile.packages;
  if (!isPlainObject(packages)) return "lockfile-unreadable";
  return Object.entries(packages).every(([location, entry]) =>
    lockfileEntryApproved(location, entry, approvedOrigin),
  )
    ? "approved"
    : "unapproved-source";
}

// npm installs what each workspace member's own manifest declares, so the rule that holds for the
// root holds there (npm reads only the root's `overrides`). A member folder without a manifest is
// not a package npm installs.
function memberSourceRefusal(
  root: string,
  workspaces: readonly string[],
  fs: WorkspaceFs,
): DependencyBootstrapRefusal | undefined {
  const members = workspaceMemberRoots(root, workspaces, fs);
  if (members === undefined) return "workspaces-unresolved";
  for (const member of members) {
    const manifest = readManifest(member, fs);
    if (manifest === "unreadable") return "manifest-unreadable";
    if (manifest !== "absent" && !declaredSourcesApproved(manifest)) return "unapproved-source";
  }
  return undefined;
}

function sourceRefusal(
  root: string,
  manifest: Readonly<Record<string, unknown>>,
  fs: WorkspaceFs,
  approvedOrigin: string,
): DependencyBootstrapRefusal | undefined {
  if (!manifestSourcesApproved(manifest)) return "unapproved-source";
  const workspaces = manifest.workspaces;
  const memberRefusal = workspacesContained(workspaces)
    ? memberSourceRefusal(root, workspaces, fs)
    : undefined;
  if (memberRefusal !== undefined) return memberRefusal;
  for (const name of SOURCE_LOCKFILES) {
    const verdict = lockfileVerdict(join(root, name), fs, approvedOrigin);
    if (verdict !== undefined && verdict !== "approved") return verdict;
  }
  return undefined;
}

// npm's hidden lockfile describes exactly the tree an install left; an install that left none cannot
// be shown to have used approved sources.
function installedTreeRefusal(
  root: string,
  fs: WorkspaceFs,
  approvedOrigin: string,
): Exclude<LockfileVerdict, "approved"> | undefined {
  const verdict =
    lockfileVerdict(join(root, INSTALLED_TREE_MARKER), fs, approvedOrigin) ?? "lockfile-unreadable";
  return verdict === "approved" ? undefined : verdict;
}

function lockfileState(root: string, fs: WorkspaceFs): VerificationLockfileState {
  return LOCKFILES.some((name) => statOrUndefined(fs, join(root, name))?.isFile === true)
    ? "present"
    : "absent";
}

type DependencyInstallTarget = NonNullable<DependencyBootstrapDeps["dependencyInstallTarget"]>;

export interface HostInstallPlatform {
  readonly os: DependencyInstallTarget["os"];
  readonly cpu: DependencyInstallTarget["cpu"];
}
const TARGET_FIELDS = [
  "os",
  "cpu",
  "libc",
  "nodeVersion",
  "nodeAbi",
  "napiVersion",
  "runtimeIdentitySha256",
] as const;

class DependencyTargetError extends TypeError {
  public constructor() {
    super("Dependency execution target metadata is invalid");
  }
}

function targetData(target: unknown): Readonly<Record<string, unknown>> {
  if (
    typeof target !== "object" ||
    target === null ||
    Object.getPrototypeOf(target) !== Object.prototype
  )
    throw new DependencyTargetError();
  const descriptors = Object.getOwnPropertyDescriptors(target);
  if (Reflect.ownKeys(descriptors).length !== TARGET_FIELDS.length)
    throw new DependencyTargetError();
  const data: Record<string, unknown> = {};
  for (const name of TARGET_FIELDS) {
    const descriptor = descriptors[name];
    if (descriptor === undefined || !("value" in descriptor)) throw new DependencyTargetError();
    data[name] = descriptor.value;
  }
  return data;
}

function targetChoice<T extends string>(value: unknown, choices: readonly T[]): T {
  for (const choice of choices) if (value === choice) return choice;
  throw new DependencyTargetError();
}

function targetText(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || value.length > 64 || !pattern.test(value))
    throw new DependencyTargetError();
  return value;
}

function snapshotInstallTarget(
  target: DependencyInstallTarget | undefined,
  required = false,
): DependencyInstallTarget | undefined {
  if (target === undefined) {
    if (required) throw new DependencyTargetError();
    return undefined;
  }
  const data = targetData(target);
  const os = targetChoice(data.os, ["linux", "darwin", "win32"] as const);
  const libc = targetChoice(data.libc, ["glibc", "musl", "none"] as const);
  if ((os === "linux") === (libc === "none")) throw new DependencyTargetError();
  return Object.freeze({
    os,
    cpu: targetChoice(data.cpu, ["arm64", "x64"] as const),
    libc,
    nodeVersion: targetText(data.nodeVersion, /^v[1-9]\d{0,2}\.\d{1,3}\.\d{1,3}$/u),
    nodeAbi: targetText(data.nodeAbi, /^[1-9]\d{0,4}$/u),
    napiVersion: targetText(data.napiVersion, /^[1-9]\d{0,2}$/u),
    runtimeIdentitySha256: targetText(data.runtimeIdentitySha256, /^[a-f0-9]{64}$/u),
  });
}

function hostLibcIdentity(): string {
  if (process.platform !== "linux") return "none";
  const report: unknown = process.report.getReport();
  if (typeof report !== "object" || report === null) return "unknown";
  const header: unknown = Reflect.get(report, "header");
  if (typeof header !== "object" || header === null) return "unknown";
  const version: unknown = Reflect.get(header, "glibcVersionRuntime");
  return typeof version === "string" && /^\d{1,3}\.\d{1,3}$/u.test(version)
    ? `glibc:${version}`
    : "unknown";
}

function effectiveTargetIdentity(target: DependencyInstallTarget | undefined): string {
  return JSON.stringify(
    target ?? {
      os: process.platform,
      cpu: process.arch,
      libc: hostLibcIdentity(),
      nodeVersion: process.version,
      nodeAbi: process.versions.modules,
      napiVersion: process.versions.napi,
      runtimeIdentity: "host",
    },
  );
}

function dependencyInstallArgs(target: DependencyInstallTarget | undefined): readonly string[] {
  if (target === undefined) return DEPENDENCY_INSTALL_ARGS;
  return [
    ...DEPENDENCY_INSTALL_ARGS,
    `--os=${target.os}`,
    `--cpu=${target.cpu}`,
    ...(target.libc === "none" ? [] : [`--libc=${target.libc}`]),
  ];
}

function completedInstallCurrent(
  root: string,
  fs: WorkspaceFs,
  target: DependencyInstallTarget | undefined,
): boolean {
  const receipt = completedInstalls.get(root);
  if (receipt?.targetIdentity !== effectiveTargetIdentity(target)) return false;
  return receipt.fingerprint === installationFingerprint(root, fs, target);
}

type InstallInspectionCode =
  | "DEPENDENCY_PROJECT_NPM_CONFIG_UNSAFE"
  | "DEPENDENCY_TREE_UNREADABLE"
  | "DEPENDENCY_TREE_LIMIT"
  | "DEPENDENCY_TREE_IDENTITY_UNAVAILABLE"
  | "DEPENDENCY_TREE_DIRECTORY_UNSAFE";
class InstallInspectionError extends Error {
  public constructor(
    public readonly code: InstallInspectionCode,
    cause?: unknown,
  ) {
    super("Dependency installation identity inspection failed", { cause });
  }
}

function optionalInspectionStat(fs: WorkspaceFs, path: string): WorkspaceStat | undefined {
  try {
    return fs.stat(path);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw new InstallInspectionError("DEPENDENCY_TREE_UNREADABLE", cause);
  }
}

function inspectionPath(root: string, fs: WorkspaceFs, path: string): string {
  let canonical: string;
  try {
    canonical = fs.realPath(path);
  } catch (cause) {
    throw new InstallInspectionError("DEPENDENCY_TREE_UNREADABLE", cause);
  }
  if (!isWithinWorkspace(root, canonical))
    throw new InstallInspectionError("DEPENDENCY_TREE_DIRECTORY_UNSAFE");
  return canonical;
}

function inspectionStat(fs: WorkspaceFs, path: string): WorkspaceStat {
  try {
    return fs.stat(path);
  } catch (cause) {
    throw new InstallInspectionError("DEPENDENCY_TREE_UNREADABLE", cause);
  }
}

// A receipt is usable only when every contained entry has current identity evidence.
function installationFingerprint(
  root: string,
  fs: WorkspaceFs,
  target?: DependencyInstallTarget,
): string {
  const hash = createHash("sha256");
  hash.update(effectiveTargetIdentity(target));
  const canonicalRoot = fs.realPath(root);
  const pending = [join(canonicalRoot, "node_modules")];
  const visited = new Set<string>();
  let entries = 0;
  while (pending.length > 0) {
    const directory = pending.pop();
    if (directory === undefined) break;
    if (visited.has(directory)) continue;
    visited.add(directory);
    const stat = inspectionStat(fs, directory);
    if (!stat.isDirectory || stat.isSymbolicLink)
      throw new InstallInspectionError("DEPENDENCY_TREE_DIRECTORY_UNSAFE");
    fingerprintStat(hash, directory, stat);
    const children = inspectionChildren(fs, directory, MAX_INSTALL_ENTRIES - entries);
    entries += children.length;
    if (entries >= MAX_INSTALL_ENTRIES) throw new InstallInspectionError("DEPENDENCY_TREE_LIMIT");
    fingerprintChildren(canonicalRoot, directory, children, fs, hash, pending);
  }
  fingerprintInputs(root, fs, hash);
  return hash.digest("hex");
}

function inspectionChildren(
  fs: WorkspaceFs,
  directory: string,
  limit: number,
): ReturnType<WorkspaceFs["readDir"]> {
  try {
    return fs.readDir(directory, limit);
  } catch (cause) {
    throw new InstallInspectionError("DEPENDENCY_TREE_UNREADABLE", cause);
  }
}

function fingerprintChildren(
  root: string,
  directory: string,
  children: ReturnType<WorkspaceFs["readDir"]>,
  fs: WorkspaceFs,
  hash: ReturnType<typeof createHash>,
  pending: string[],
): void {
  for (const child of children) {
    const path = join(directory, child.name);
    const stat = inspectionStat(fs, path);
    fingerprintStat(hash, path, stat);
    const target = inspectionPath(root, fs, path);
    const targetStat = stat.isSymbolicLink ? inspectionStat(fs, target) : stat;
    if (stat.isSymbolicLink) fingerprintStat(hash, target, targetStat);
    if (targetStat.isDirectory) pending.push(target);
  }
}

function fingerprintInputs(
  root: string,
  fs: WorkspaceFs,
  hash: ReturnType<typeof createHash>,
): void {
  for (const name of [MANIFEST, ...LOCKFILES, PROJECT_NPM_CONFIG]) {
    const path = join(root, name);
    if (!fs.exists(path)) hash.update(JSON.stringify([name, "absent"]));
    else fingerprintStat(hash, name, inspectionStat(fs, path));
  }
}

function fingerprintStat(
  hash: ReturnType<typeof createHash>,
  name: string,
  stat: WorkspaceStat,
): void {
  if (stat.fileIdentity === undefined || stat.ctimeNs === undefined)
    throw new InstallInspectionError("DEPENDENCY_TREE_IDENTITY_UNAVAILABLE");
  hash.update(
    JSON.stringify([name, stat.fileIdentity, stat.ctimeNs, stat.size, stat.isSymbolicLink]),
  );
}

// npm may write its hidden lockfile before an install fails, leaving packages only partly unpacked.
// Trust its currency heuristic only after this bootstrap has observed a successful, confined install.
function installedTreeCurrent(
  root: string,
  fs: WorkspaceFs,
  target: DependencyInstallTarget | undefined,
): boolean {
  return treeNewerThanInputs(root, fs) && completedInstallCurrent(root, fs, target);
}

// npm's own currency heuristic: its hidden lockfile was written after the manifest and lockfiles.
function treeNewerThanInputs(root: string, fs: WorkspaceFs): boolean {
  const installed = optionalInspectionStat(fs, join(root, INSTALLED_TREE_MARKER))?.mtimeMs;
  if (installed === undefined) return false;
  const inputs = [MANIFEST, ...LOCKFILES]
    .map((name) => optionalInspectionStat(fs, join(root, name))?.mtimeMs)
    .filter((mtime): mtime is number => mtime !== undefined);
  return inputs.every((mtime) => mtime <= installed);
}

function markerIdentity(root: string, fs: WorkspaceFs): string | undefined {
  const stat = optionalInspectionStat(fs, join(root, INSTALLED_TREE_MARKER));
  if (stat?.fileIdentity === undefined || stat.ctimeNs === undefined) return undefined;
  return JSON.stringify([stat.fileIdentity, stat.ctimeNs, stat.size]);
}

function markInstallPending(root: string): void {
  pendingInstalls.delete(root);
  if (pendingInstalls.size >= MAX_INSTALL_RECEIPTS) {
    const oldest = pendingInstalls.values().next().value;
    if (oldest !== undefined) pendingInstalls.delete(oldest);
  }
  pendingInstalls.add(root);
}

function recordCompletedInstall(
  root: string,
  fs: WorkspaceFs,
  target: DependencyInstallTarget | undefined,
): void {
  const fingerprint = installationFingerprint(root, fs, target);
  completedInstalls.delete(root);
  pendingInstalls.delete(root);
  if (completedInstalls.size >= MAX_INSTALL_RECEIPTS) {
    const oldest = completedInstalls.keys().next().value;
    if (oldest !== undefined) completedInstalls.delete(oldest);
  }
  completedInstalls.set(root, {
    targetIdentity: effectiveTargetIdentity(target),
    fingerprint,
    marker: markerIdentity(root, fs),
  });
}

function assertInstallDirectory(root: string, fs: WorkspaceFs): void {
  const stat = optionalInspectionStat(fs, join(root, "node_modules"));
  if (stat !== undefined && (!stat.isDirectory || stat.isSymbolicLink))
    throw new InstallInspectionError("DEPENDENCY_TREE_DIRECTORY_UNSAFE");
}

export function planDependencyBootstrap(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  onFailure?: DependencyBootstrapDeps["onFailure"],
  dependencyInstallTarget?: DependencyInstallTarget,
  consumer?: VerificationDependencyConsumer,
  registry?: DependencyRegistryResolution,
): DependencyBootstrapPlan {
  const root = workspace.root;
  if (consumer === "host-shell") {
    const tree = hostShellTreePlan(root, fs, onFailure, dependencyInstallTarget);
    if (tree !== undefined) return tree;
  }
  const manifest = readManifest(root, fs);
  if (manifest === "absent") return { kind: "none" };
  const lockfile = lockfileState(root, fs);
  if (manifest === "unreadable") {
    return { kind: "refused", reason: "manifest-unreadable", lockfile };
  }
  if (declaredDependencyCount(manifest) === 0) return { kind: "none" };
  const refusal =
    registry === "unusable"
      ? "registry-unusable"
      : planRefusal(root, manifest, fs, onFailure, consumer, registryOrigin(registry));
  if (refusal !== undefined) return { kind: "refused", reason: refusal, lockfile };
  return currentOrInstall(root, fs, lockfile, onFailure, dependencyInstallTarget);
}

// What refuses a declared install before npm runs: the project's own npm configuration, a source
// the install must not fetch, and, for the run's own shell, what that shell's install cannot give.
function planRefusal(
  root: string,
  manifest: Readonly<Record<string, unknown>>,
  fs: WorkspaceFs,
  onFailure: DependencyBootstrapDeps["onFailure"],
  consumer: VerificationDependencyConsumer | undefined,
  approvedOrigin: string,
): DependencyBootstrapRefusal | undefined {
  if (!projectNpmConfigApproved(root, fs, onFailure)) return "project-npm-config";
  return (
    sourceRefusal(root, manifest, fs, approvedOrigin) ??
    (consumer === "host-shell" ? hostShellPlanRefusal(root, manifest, fs, onFailure) : undefined)
  );
}

function currentOrInstall(
  root: string,
  fs: WorkspaceFs,
  lockfile: VerificationLockfileState,
  onFailure: DependencyBootstrapDeps["onFailure"],
  dependencyInstallTarget: DependencyInstallTarget | undefined,
): DependencyBootstrapPlan {
  try {
    return installedTreeCurrent(root, fs, snapshotInstallTarget(dependencyInstallTarget))
      ? { kind: "current", lockfile }
      : { kind: "install", lockfile };
  } catch (error) {
    reportDependencyBootstrapFailure({ onFailure }, "inspection", error);
    return inspectionRefusal(error, lockfile);
  }
}

function inspectionRefusal(
  error: unknown,
  lockfile: VerificationLockfileState,
): DependencyBootstrapPlan {
  return {
    kind: "refused",
    reason:
      error instanceof DependencyTargetError
        ? "install-target-invalid"
        : "install-inspection-unavailable",
    lockfile,
  };
}

/**
 * Whether the folder holds npm's hidden lockfile, which npm writes last in a completed install,
 * whoever installed it. A `node_modules` without it (an install that stopped early, a folder an
 * editor created) is no tree, so it does not lift the install-script refusal.
 */
export function installedTreePresent(root: string, fs: WorkspaceFs): boolean {
  return statOrUndefined(fs, join(root, INSTALLED_TREE_MARKER)) !== undefined;
}

// What the run's own shell already has (#4522). npm writes its hidden lockfile last in a completed
// install, so a tree whose hidden lockfile is newer than the manifest and lockfiles is one npm
// finished for them: the person's own, one the shell installed through the repository credential
// relay (ADR-0184), or one this process installed. The shell already uses it, so the bootstrap does
// not resolve it again against the public registry, which a firewalled network or an internal
// registry would refuse although the tree works. The shell writes caches into `node_modules` itself,
// so this process's install stays current while npm's hidden lockfile is the one it left. A tree
// older than its inputs, an install of this process that has not completed, and an empty or
// partial folder without the hidden lockfile go to the ordinary plan and are installed into, as
// does a tree this process installed for another target.
function hostShellTreePlan(
  root: string,
  fs: WorkspaceFs,
  onFailure: DependencyBootstrapDeps["onFailure"],
  dependencyInstallTarget: DependencyInstallTarget | undefined,
): DependencyBootstrapPlan | undefined {
  const lockfile = lockfileState(root, fs);
  try {
    if (pendingInstalls.has(root) || !treeNewerThanInputs(root, fs)) return undefined;
    const receipt = completedInstalls.get(root);
    if (receipt === undefined) return { kind: "foreign-tree", lockfile, receipt: "missing" };
    const target = effectiveTargetIdentity(snapshotInstallTarget(dependencyInstallTarget));
    if (receipt.targetIdentity !== target) return undefined;
    const marker = markerIdentity(root, fs);
    return marker !== undefined && marker === receipt.marker
      ? { kind: "current", lockfile }
      : { kind: "foreign-tree", lockfile, receipt: "changed" };
  } catch (error) {
    reportDependencyBootstrapFailure({ onFailure }, "inspection", error);
    return inspectionRefusal(error, lockfile);
  }
}

// npm installs from `npm-shrinkwrap.json` when both lockfiles are present. Its readability was
// checked before (`lockfile-unreadable`).
function rootLockfile(
  root: string,
  fs: WorkspaceFs,
): Readonly<Record<string, unknown>> | undefined {
  for (const name of ["npm-shrinkwrap.json", "package-lock.json"]) {
    const path = join(root, name);
    if (statOrUndefined(fs, path) !== undefined) {
      return parsedJsonObject(path, fs, LOCKFILE_MAX_BYTES);
    }
  }
  return undefined;
}

// The root manifest under "" and each member manifest under its lockfile location. The sources were
// approved before, so every member walk here already succeeded once.
function projectManifests(
  root: string,
  manifest: Readonly<Record<string, unknown>>,
  fs: WorkspaceFs,
): ReadonlyMap<string, Readonly<Record<string, unknown>>> {
  const manifests = new Map<string, Readonly<Record<string, unknown>>>([["", manifest]]);
  const workspaces = manifest.workspaces;
  if (!workspacesContained(workspaces)) return manifests;
  const canonicalRoot = fs.realPath(root);
  for (const member of workspaceMemberRoots(root, workspaces, fs) ?? []) {
    const read = readManifest(member, fs);
    if (typeof read === "object") manifests.set(lockfileLocation(canonicalRoot, member), read);
  }
  return manifests;
}

function lockfileLocation(canonicalRoot: string, member: string): string {
  return relative(canonicalRoot, member).split(sep).join("/");
}

function hostShellPlanRefusal(
  root: string,
  manifest: Readonly<Record<string, unknown>>,
  fs: WorkspaceFs,
  onFailure?: DependencyBootstrapDeps["onFailure"],
): DependencyBootstrapRefusal | undefined {
  try {
    const manifests = projectManifests(root, manifest, fs);
    return hostShellRefusal({
      manifests,
      lockfile: rootLockfile(root, fs),
      gypfiles: new Set(
        [...manifests.keys()].filter(
          (location) =>
            optionalInspectionStat(fs, join(root, location, "binding.gyp"))?.isFile === true,
        ),
      ),
      treePresent: installedTreePresent(root, fs),
    });
  } catch (error) {
    reportDependencyBootstrapFailure({ onFailure }, "inspection", error);
    return "install-inspection-unavailable";
  }
}

function approvedProjectSettings(text: string, root: string, fs: WorkspaceFs): boolean {
  const settings = new Set(text.split(/[\r\n]+/u).map((raw) => raw.trim()));
  // Without a root lockfile this opts out of a write already prohibited by --no-save.
  // Never let npm ignore existing pins. Rechecked at spawn, before npm can read the project.
  if (
    settings.delete("package-lock=false") &&
    LOCKFILES.some((name) => optionalInspectionStat(fs, join(root, name)) !== undefined)
  )
    return false;
  for (const line of settings) {
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (!SAFE_PROJECT_NPM_SETTINGS.has(line)) return false;
  }
  return true;
}

function projectNpmConfigApproved(
  root: string,
  fs: WorkspaceFs,
  onFailure?: DependencyBootstrapDeps["onFailure"],
): boolean {
  const path = join(root, PROJECT_NPM_CONFIG);
  try {
    const stat = optionalInspectionStat(fs, path);
    if (stat === undefined) return true;
    if (!stat.isFile || stat.isSymbolicLink || stat.size > 16_384) return false;
    const read = fs.readFileUtf8SameDescriptor?.(path, 16_384, "reject", stat);
    if (read === undefined) return false;
    return approvedProjectSettings(read.rawText, root, fs);
  } catch (error) {
    reportDependencyBootstrapFailure({ onFailure }, "inspection", error);
    return false;
  }
}

const REFUSAL_DETAIL: Readonly<Record<DependencyBootstrapRefusal, string>> = {
  "install-target-invalid": "dependency execution target unavailable; verification refused",
  "install-target-foreign":
    "verification runs on another platform than the native runtime sharing this workspace; installing would replace its native dependencies, so it is refused. Run the project's own checks in the native shell instead.",
  "install-inspection-unavailable":
    "installed dependency identity unavailable; verification refused",
  "project-npm-config": "project npm config present; dependency installation refused",
  "manifest-unreadable": "package.json unreadable; dependency installation refused",
  "lockfile-unreadable":
    "lockfile unreadable or older than version 2; dependency installation refused",
  "unapproved-source":
    "a dependency source is not the approved HTTPS registry; dependency installation refused",
  "registry-unusable":
    "the npm registry configured for this computer cannot be used by the governed install (its configuration, URL or credential was refused); dependency installation refused",
  "workspaces-unresolved":
    "a workspaces pattern cannot be resolved to its members; dependency installation refused",
  "install-scripts-required":
    "the project names an install script or builds a native addon from binding.gyp, which the governed install never runs; dependency installation refused",
  "package-manager-unsupported":
    "the project's dependencies belong to a package manager other than npm; dependency installation refused",
  "lockfile-mismatch":
    "the lockfile does not record what package.json declares; dependency installation refused",
};
// The egress proxy refused a destination during the install: a package in the tree reached for a
// source other than the approved registry, which is a refusal, not a failure.
const EGRESS_REFUSAL_DETAIL =
  "the install reached for a source other than the approved HTTPS registry; dependency installation refused";
const EGRESS_UNAVAILABLE_DETAIL =
  "the registry egress proxy could not start; dependency installation refused";
const EGRESS_FAULT_DETAIL =
  "the registry egress proxy failed during the install; dependency installation refused";

// After an install, the refusal names the tree npm left, not an installation that never ran.
const INSTALLED_TREE_REFUSAL_DETAIL: Readonly<
  Record<Exclude<LockfileVerdict, "approved">, string>
> = {
  "lockfile-unreadable": "the install left no readable lockfile of its tree; verification refused",
  "unapproved-source":
    "the installed tree names a source other than the approved HTTPS registry; verification refused",
};

const INSTALLED_TREE_REFUSAL_REASON: Readonly<
  Record<Exclude<LockfileVerdict, "approved">, VerificationDependencyRefusalReason>
> = {
  "lockfile-unreadable": "installed-lockfile-unreadable",
  "unapproved-source": "installed-unapproved-source",
};

function checkedInstall(
  outcome: DependencyBootstrapOutcome,
  deps: DependencyBootstrapDeps,
): DependencyBootstrapOutcome {
  if (outcome.summary.state !== "installed") return outcome;
  const refusal = installedTreeRefusal(deps.workspace.root, deps.fs, registryOrigin(deps.registry));
  if (refusal === undefined) return outcome;
  return {
    summary: {
      ...outcome.summary,
      state: "refused",
      detail: INSTALLED_TREE_REFUSAL_DETAIL[refusal],
      refusalReason: INSTALLED_TREE_REFUSAL_REASON[refusal],
    },
  };
}

function settled(
  state: VerificationDependencyState,
  lockfile: VerificationLockfileState,
  detail?: string,
  refusalReason?: VerificationDependencyRefusalReason,
): DependencyBootstrapOutcome {
  return {
    summary: {
      state,
      lockfile,
      exitCode: null,
      durationMs: 0,
      ...(detail === undefined ? {} : { detail }),
      ...(state === "refused" && refusalReason !== undefined ? { refusalReason } : {}),
    },
  };
}

function installDeps(deps: DependencyBootstrapDeps, egressUserconfig: string): RunCommandDeps {
  return {
    workspace: deps.workspace,
    policy: {
      ...DEFAULT_SANDBOX_POLICY,
      maxOutputBytes: DEPENDENCY_INSTALL_LIMITS.maxOutputBytes,
      outputOverflow: "retain-head-tail",
      runawayOutputBytes: VERIFICATION_RUNAWAY_OUTPUT_BYTES,
      defaultTimeoutMs: DEPENDENCY_INSTALL_LIMITS.wallTimeMs,
      network: DEPENDENCY_INSTALL_LIMITS.network,
      // Host network, reached only through the registry egress proxy (registryEgress.ts).
      pinnedEnv: {
        ...DEFAULT_SANDBOX_POLICY.pinnedEnv,
        ...registryEgressEnv(egressUserconfig, registryOf(deps.registry).url),
      },
    },
    commandRules: DEPENDENCY_INSTALL_COMMAND_RULES,
    spawn: (command, args, options): ReturnType<SpawnFn> => {
      // Recheck after executable/cwd resolution, immediately before handing paths to npm.
      assertInstallDirectory(deps.workspace.root, deps.fs);
      if (optionalInspectionStat(deps.fs, join(deps.workspace.root, "node_modules")) !== undefined)
        installationFingerprint(deps.workspace.root, deps.fs, deps.dependencyInstallTarget);
      if (!projectNpmConfigApproved(deps.workspace.root, deps.fs, deps.onFailure)) {
        throw new InstallInspectionError("DEPENDENCY_PROJECT_NPM_CONFIG_UNSAFE");
      }
      if (deps.windowsWorkbenchHost !== undefined && !deps.windowsWorkbenchHost()) {
        throw new CommandDeniedError("Windows Workbench execution is no longer authorized", "npm");
      }
      return deps.spawn(command, args, options);
    },
    processEnv: deps.processEnv,
    now: deps.now,
    fs: deps.fs,
    ...(deps.resolveExecutable === undefined ? {} : { resolveExecutable: deps.resolveExecutable }),
    ...(deps.sandboxAvailability === undefined
      ? {}
      : { sandboxAvailability: deps.sandboxAvailability }),
    ...(deps.platform === undefined ? {} : { platform: deps.platform }),
  };
}

function installState(result: CommandResult, aborted: boolean): VerificationDependencyState {
  if (result.timedOut) return "timed-out";
  if (aborted) return "cancelled";
  return result.exitCode === 0 ? "installed" : "failed";
}

// The command boundary REJECTS on its own wall-time ceiling and on an abort; it does not resolve
// with a timed-out result. Both are named for what they are, never collapsed into a generic failure.
function rejectedInstallState(error: unknown): VerificationDependencyState {
  if (error instanceof CommandTimeoutError) return "timed-out";
  return error instanceof CommandCancelledError ? "cancelled" : "failed";
}

function installOutcome(
  result: CommandResult,
  lockfileBefore: VerificationLockfileState,
  lockfileAfter: VerificationLockfileState,
  aborted: boolean,
): DependencyBootstrapOutcome {
  const state = installState(result, aborted);
  const lockfile: VerificationLockfileState =
    lockfileBefore === "absent" && lockfileAfter === "present" ? "created" : lockfileBefore;
  const summary: VerificationDependencySummary = {
    state,
    lockfile,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    ...(state === "installed"
      ? {}
      : {
          detail: `npm install ${state} (exit ${String(result.exitCode ?? "none")})`,
        }),
  };
  return state === "installed" ? { summary } : { summary, excerpt: outputExcerpt(result) };
}

// The plans that settle without running npm.
function settledWithoutInstall(
  plan: Exclude<DependencyBootstrapPlan, { readonly kind: "install" }>,
): DependencyBootstrapOutcome {
  switch (plan.kind) {
    case "none":
      return settled("none", "absent");
    // Left alone: the line names a tree without this process's receipt, so a check that later
    // fails in the shell can be read back to the person's own tree rather than to a skipped install.
    case "foreign-tree": {
      const left = settled("none", plan.lockfile);
      const summary = {
        ...left.summary,
        completionReceipt: plan.receipt,
        completionRecorded: plan.receipt === "changed",
      };
      return { ...left, summary };
    }
    case "current":
      return settled("current", plan.lockfile);
    case "refused":
      return settled("refused", plan.lockfile, REFUSAL_DETAIL[plan.reason], plan.reason);
  }
}

async function executeDependencyBootstrap(
  plan: DependencyBootstrapPlan,
  deps: DependencyBootstrapDeps,
): Promise<DependencyBootstrapOutcome> {
  if (plan.kind !== "install") return settledWithoutInstall(plan);
  const startedAt = deps.now();
  completedInstalls.delete(deps.workspace.root);
  markInstallPending(deps.workspace.root);
  let proxy: RegistryEgressProxy;
  try {
    proxy = await (
      deps.startEgressProxy ??
      ((): Promise<RegistryEgressProxy> => startApprovedRegistryProxy(deps))
    )();
  } catch (error) {
    // No proxy, no install: npm never runs with an unconfined network.
    reportDependencyBootstrapFailure(deps, "proxy-start", error);
    return {
      summary: {
        state: "failed",
        lockfile: plan.lockfile,
        exitCode: null,
        durationMs: deps.now() - startedAt,
        detail: EGRESS_UNAVAILABLE_DETAIL,
      },
    };
  }
  try {
    assertInstallDirectory(deps.workspace.root, deps.fs);
    const outcome = await installWithProxyCredential(plan.lockfile, deps, proxy, startedAt);
    const checked = withEgress(outcome, proxy.counts(), proxy.fault());
    if (checked.summary.state === "installed")
      recordCompletedInstall(deps.workspace.root, deps.fs, deps.dependencyInstallTarget);
    return checked;
  } catch (error) {
    reportDependencyBootstrapFailure(deps, "post-proxy", error);
    return {
      summary: {
        state: "failed",
        lockfile: plan.lockfile,
        exitCode: null,
        durationMs: deps.now() - startedAt,
        detail: "dependency install completion could not be recorded",
        egress: proxy.counts(),
      },
    };
  } finally {
    await proxy.close();
  }
}

function startApprovedRegistryProxy(deps: DependencyBootstrapDeps): Promise<RegistryEgressProxy> {
  const registry = registryOf(deps.registry);
  return startRegistryEgressProxy({
    registry: registry.url,
    ...(registry.upstreamProxy === undefined
      ? {}
      : {
          connectUpstream: proxiedUpstreamConnector(registry.upstreamProxy),
          forwardUpstream: proxiedPlainForwarder(registry.upstreamProxy),
        }),
  });
}

// The install's egress on its record. Any refused destination refuses the bootstrap, whether npm
// then failed or carried on: npm tolerates an optional dependency it could not fetch and prunes it,
// so exit 0 does not mean nothing reached out (PR #3452 review). A proxy that faulted mid-install
// fails it: its egress was cut, not confined.
function withEgress(
  outcome: DependencyBootstrapOutcome,
  egress: RegistryEgressCounts,
  fault: string | undefined,
): DependencyBootstrapOutcome {
  const summary = { ...outcome.summary, egress };
  if (fault !== undefined) {
    // A refusal reason belongs to a refused summary only; the fault supersedes an earlier refusal.
    const { refusalReason: _superseded, ...faulted } = summary;
    return {
      ...outcome,
      summary: { ...faulted, state: "failed", detail: EGRESS_FAULT_DETAIL },
    };
  }
  const state = outcome.summary.state;
  const reachedOut = egress.refused > 0 && (state === "installed" || state === "failed");
  return {
    ...outcome,
    summary: reachedOut
      ? {
          ...summary,
          state: "refused",
          detail: EGRESS_REFUSAL_DETAIL,
          refusalReason: "egress-destination-refused",
        }
      : summary,
  };
}

// The proxy credential reaches npm in an owner-only user configuration inside the execution root,
// which exists for this install only (registryEgress.ts).
async function installWithProxyCredential(
  lockfile: VerificationLockfileState,
  deps: DependencyBootstrapDeps,
  proxy: RegistryEgressProxy,
  startedAt: number,
): Promise<DependencyBootstrapOutcome> {
  const registry = registryOf(deps.registry);
  const userconfig = writeRegistryEgressUserconfig(deps.workspace.root, proxy, {
    ...(registry.credential === undefined
      ? {}
      : { registryAuth: { registry: registry.url, credential: registry.credential } }),
    platform: deps.platform,
    securityLogSink: deps.securityLogSink,
  });
  let outcome: DependencyBootstrapOutcome;
  try {
    outcome = await installBehindProxy(lockfile, deps, userconfig.path, startedAt);
  } catch (error) {
    removeUserconfigAfterFailure(userconfig, error);
    throw error;
  }
  userconfig.remove();
  return outcome;
}

// The folder is removed only while it is still the one that was made; a removal that fails is
// reported beside the install's failure, never in its place.
function removeUserconfigAfterFailure(userconfig: RegistryEgressUserconfig, error: unknown): void {
  try {
    userconfig.remove();
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], "registry-egress-userconfig-cleanup-failed", {
      cause: cleanupError,
    });
  }
}

async function installBehindProxy(
  lockfile: VerificationLockfileState,
  deps: DependencyBootstrapDeps,
  egressUserconfig: string,
  startedAt: number,
): Promise<DependencyBootstrapOutcome> {
  try {
    const result = await runCommand(
      {
        command: "npm",
        args: dependencyInstallArgs(deps.dependencyInstallTarget),
        cwd: undefined,
        timeoutMs: DEPENDENCY_INSTALL_LIMITS.wallTimeMs,
        signal: deps.signal ?? new AbortController().signal,
      },
      {
        ...installDeps(deps, egressUserconfig),
        // Named at the call site, so this file alone proves the termination-evidence wiring
        // (scripts/__tests__/run-command-evidence-wiring.test.mjs): an install the boundary kills
        // leaves the same evidence as every governed step.
        ...(deps.onTerminated === undefined ? {} : { onTerminated: deps.onTerminated }),
      },
    );
    return checkedInstall(
      installOutcome(
        result,
        lockfile,
        lockfileState(deps.workspace.root, deps.fs),
        deps.signal?.aborted === true,
      ),
      deps,
    );
  } catch (error) {
    reportDependencyBootstrapFailure(deps, "command", error);
    // A refusal by the command boundary (rule, containment, host) is a failed bootstrap with its
    // already-redacted reason; the report never carries the raw error.
    const detail =
      error instanceof Error ? redact(error.message) : "dependency installation failed";
    return {
      summary: {
        state: rejectedInstallState(error),
        lockfile,
        exitCode: null,
        durationMs: deps.now() - startedAt,
        detail,
      },
    };
  }
}

async function resolveBootstrapDeps(
  deps: DependencyBootstrapDeps,
): Promise<DependencyBootstrapDeps> {
  let target = deps.dependencyInstallTarget;
  if (deps.resolveDependencyInstallTarget !== undefined) {
    try {
      target = await deps.resolveDependencyInstallTarget();
    } catch (error) {
      const host = deps.windowsHostAfterProbe?.(error);
      if (host?.windowsWorkbenchHost === undefined) throw error;
      // Use the ordinary host target and receipt. The probe still counts as a wait, so
      // admittedBootstrapPlan must recheck the project before any installation starts.
      return { ...deps, ...host, dependencyInstallTarget: undefined };
    }
  }
  return {
    ...deps,
    dependencyInstallTarget: snapshotInstallTarget(
      target,
      deps.resolveDependencyInstallTarget !== undefined,
    ),
  };
}

function targetResolutionFailure(
  plan: Extract<DependencyBootstrapPlan, { kind: "install" | "current" }>,
  deps: DependencyBootstrapDeps,
  error: unknown,
): DependencyBootstrapOutcome {
  completedInstalls.delete(deps.workspace.root);
  if (
    error instanceof CommandDeniedError &&
    error.message.startsWith(ISOLATION_UNAVAILABLE_DENIAL_PREFIX)
  ) {
    return settled(
      "refused",
      plan.lockfile,
      ISOLATION_UNAVAILABLE_DENIAL_PREFIX + "the dependency target probe could not start",
      "install-target-invalid",
    );
  }
  return settled(
    error instanceof DependencyTargetError ? "refused" : rejectedInstallState(error),
    plan.lockfile,
    REFUSAL_DETAIL["install-target-invalid"],
    "install-target-invalid",
  );
}

function admittedBootstrapPlan(
  plan: DependencyBootstrapPlan,
  deps: DependencyBootstrapDeps,
): DependencyBootstrapPlan {
  if (
    plan.kind !== "current" &&
    deps.resolveDependencyInstallTarget === undefined &&
    deps.dependencyInstallTarget === undefined
  )
    return plan;
  return planDependencyBootstrap(
    deps.workspace,
    deps.fs,
    deps.onFailure,
    deps.dependencyInstallTarget,
    deps.consumer,
    deps.registry,
  );
}

/** An install the shared host consumer could not use is refused before npm writes the tree. */
function foreignTargetRefusal(
  plan: DependencyBootstrapPlan,
  deps: DependencyBootstrapDeps,
): DependencyBootstrapPlan {
  const host = deps.sharedHostPlatform;
  const target = deps.dependencyInstallTarget;
  if (plan.kind !== "install" || host === undefined || target === undefined) return plan;
  return target.os === host.os && target.cpu === host.cpu
    ? plan
    : { kind: "refused", reason: "install-target-foreign", lockfile: plan.lockfile };
}

/**
 * The host shell's refusal of a project whose tree belongs to Yarn or pnpm and is not installed
 * (#4522): this bootstrap installs with npm only, and the shell has no other way to that tree below
 * Full access. A manifest that declares no dependency needs no tree and is not refused.
 */
export function otherManagerBootstrapRefusal(
  deps: Pick<DependencyBootstrapDeps, "workspace" | "fs" | "consumer">,
): DependencyBootstrapOutcome | undefined {
  const manifest = readManifest(deps.workspace.root, deps.fs);
  if (manifest === "absent") return undefined;
  if (manifest !== "unreadable" && declaredDependencyCount(manifest) === 0) return undefined;
  return refusedDependencyBootstrap(deps, "package-manager-unsupported");
}

function refusedDependencyBootstrap(
  deps: Pick<DependencyBootstrapDeps, "workspace" | "fs" | "consumer">,
  reason: DependencyBootstrapRefusal,
): DependencyBootstrapOutcome {
  completedInstalls.delete(deps.workspace.root);
  return withConsumer(
    settled("refused", lockfileState(deps.workspace.root, deps.fs), REFUSAL_DETAIL[reason], reason),
    deps,
  );
}

function withConsumer(
  outcome: DependencyBootstrapOutcome,
  deps: Pick<DependencyBootstrapDeps, "consumer">,
): DependencyBootstrapOutcome {
  return deps.consumer === "host-shell"
    ? { ...outcome, summary: { ...outcome.summary, consumer: deps.consumer } }
    : outcome;
}

export async function runDependencyBootstrap(
  plan: DependencyBootstrapPlan,
  deps: DependencyBootstrapDeps,
): Promise<DependencyBootstrapOutcome> {
  return withConsumer(await runPlannedDependencyBootstrap(plan, deps), deps);
}

type PlanSettledWithoutTarget = Extract<
  DependencyBootstrapPlan,
  { readonly kind: "none" | "foreign-tree" | "refused" }
>;

// The plans no install target can change: nothing to install, a tree left alone, a refusal.
function settlesWithoutTarget(plan: DependencyBootstrapPlan): plan is PlanSettledWithoutTarget {
  return plan.kind === "none" || plan.kind === "foreign-tree" || plan.kind === "refused";
}

async function runPlannedDependencyBootstrap(
  plan: DependencyBootstrapPlan,
  deps: DependencyBootstrapDeps,
): Promise<DependencyBootstrapOutcome> {
  if (plan.kind === "refused") completedInstalls.delete(deps.workspace.root);
  if (settlesWithoutTarget(plan)) return executeDependencyBootstrap(plan, deps);
  let effectiveDeps: DependencyBootstrapDeps;
  try {
    effectiveDeps = await resolveBootstrapDeps(deps);
  } catch (error) {
    reportDependencyBootstrapFailure(deps, "target-probe", error);
    return targetResolutionFailure(plan, deps, error);
  }
  const admitted = foreignTargetRefusal(admittedBootstrapPlan(plan, effectiveDeps), effectiveDeps);
  const priorReceipt = completedInstalls.has(deps.workspace.root) ? "changed" : "missing";
  const receipt = admitted.kind === "current" ? "current" : priorReceipt;
  if (admitted.kind === "refused") completedInstalls.delete(deps.workspace.root);
  const outcome = await executeDependencyBootstrap(admitted, effectiveDeps);
  if (admitted.kind === "none" || admitted.kind === "refused" || admitted.kind === "foreign-tree")
    return outcome;
  return {
    ...outcome,
    summary: {
      ...outcome.summary,
      completionReceipt: receipt,
      completionRecorded: completedInstalls.has(deps.workspace.root),
    },
  };
}
