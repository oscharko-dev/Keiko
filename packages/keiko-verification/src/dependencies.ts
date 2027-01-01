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
import { join, posix } from "node:path";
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
import {
  hostShellRefusal,
  isLockfileInstallLocation,
  lockfileMatchesManifests,
} from "./dependencyProject.js";
import { builtForAnotherSystem } from "./installedPlatform.js";
import { keepInstalledRecord } from "./installedRecord.js";
import {
  proxiedPlainForwarder,
  proxiedUpstreamConnector,
  registryEgressEnv,
  type DependencyRegistry,
  startRegistryEgressProxy,
  HTTPS_REQUIRED_SCOPE_REGISTRY,
  UNUSABLE_SCOPE_REGISTRY,
  type RegistryEgressWatch,
  type RegistryRoute,
  type ScopedDependencyRegistry,
  type UnreachableRegistry,
  type RegistryEgressProxy,
} from "./registryEgress.js";
import {
  writeRegistryEgressUserconfig,
  type RegistryEgressUserconfig,
} from "./registryEgressUserconfig.js";
import {
  namedWorkspaceMembers,
  workspaceMemberCandidates,
  workspaceMemberRoots,
} from "./workspaceMembers.js";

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

/**
 * The origins a lockfile entry may name: the default registry's and npm's public one, or, for a
 * package of a scope with a registry of its own, that registry's alone, because npm fetches such a
 * package from nowhere else. A scope whose registry cannot be used has none.
 */
interface ApprovedOrigins {
  /** npm fetches an address on its public registry there (`keepsPublicAddresses`). */
  readonly publicKept: boolean;
  readonly unscoped: ReadonlySet<string>;
  readonly scopes: ReadonlyMap<string, string | DependencyRegistry["onLogin"]>;
}

function registryOrigins(
  resolution: DependencyRegistryResolution | undefined,
  root: string,
  fs: WorkspaceFs,
): ApprovedOrigins {
  const registry = registryOf(resolution);
  return {
    publicKept: keepsPublicAddresses(registry, root, fs),
    unscoped: new Set([PUBLIC_REGISTRY_ORIGIN, new URL(registry.url).origin]),
    scopes: new Map(
      (registry.scopes ?? []).map(({ scope, url, onLogin }) => [
        scope,
        url === HTTPS_REQUIRED_SCOPE_REGISTRY ? onLogin : routeOrigin(url),
      ]),
    ),
  };
}

function routeOrigin(url: string): string | undefined {
  return unusableScope(url) ? undefined : new URL(url).origin;
}

function unusableScope(url: string): boolean {
  return url === UNUSABLE_SCOPE_REGISTRY || url === HTTPS_REQUIRED_SCOPE_REGISTRY;
}

function usableScopes(registry: DependencyRegistry): readonly ScopedDependencyRegistry[] {
  return (registry.scopes ?? []).filter(({ url }) => !unusableScope(url));
}

/**
 * Whether the install needs a package of a scope that reads from npm's public registry while the
 * default one is another. npm then must not move public addresses to the default registry, so the
 * lockfile may name the public one only for such a scope. Without a lockfile the need is not known
 * and assumed; with one that has no such package, npm moves the addresses as it always does.
 */
function keepsPublicAddresses(
  registry: DependencyRegistry,
  root: string,
  fs: WorkspaceFs,
): boolean {
  if (new URL(registry.url).origin === PUBLIC_REGISTRY_ORIGIN) return false;
  const scopes = usableScopes(registry)
    .filter(({ url }) => new URL(url).origin === PUBLIC_REGISTRY_ORIGIN)
    .map(({ scope }) => scope);
  if (scopes.length === 0) return false;
  const present = LOCKFILES.map((name) => join(root, name)).filter(
    (path) => statOrUndefined(fs, path) !== undefined,
  );
  return present.length === 0 || present.some((path) => lockfileHasScope(path, scopes, fs));
}

function lockfileHasScope(path: string, scopes: readonly string[], fs: WorkspaceFs): boolean {
  const packages = parsedJsonObject(path, fs, LOCKFILE_MAX_BYTES)?.packages;
  return (
    isPlainObject(packages) &&
    Object.entries(packages).some(
      ([location, entry]) => isPlainObject(entry) && scopes.includes(packageScope(location, entry)),
    )
  );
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
// One Subresource Integrity hash in an algorithm npm verifies; an entry may list several.
const INTEGRITY_HASH = /^sha(?:1|256|384|512)-[A-Za-z0-9+/]+={0,2}$/u;

// The plan's own refusals; the contract's closed vocabulary adds the egress and installed-tree ones.
// `installed-platform-foreign` is both: of a tree found in the folder and of one an install left.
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

/** `registry` is the failure the check of the registry saw, when it ended npm (#4885). */
type DependencyBootstrapFailureStage =
  "proxy-start" | "post-proxy" | "command" | "registry" | "inspection" | "target-probe";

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
   * (`dependencyProject.ts`). Absent is the governed verifier's own steps, as before.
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
  readonly startEgressProxy?:
    ((watch: RegistryEgressWatch) => Promise<RegistryEgressProxy>) | undefined;
  /** The registry the install reads from; npm's public registry when absent (#4877). */
  readonly registry?: DependencyRegistryResolution | undefined;
  readonly onFailure?:
    | ((failure: {
        readonly stage: DependencyBootstrapFailureStage;
        readonly error: unknown;
      }) => void)
    | undefined;
}

export function reportDependencyBootstrapFailure(
  deps: Pick<DependencyBootstrapDeps, "onFailure">,
  stage: DependencyBootstrapFailureStage,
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
type LockfileEntryVerdict =
  "approved" | "unapproved-source" | "registry-scope-unusable" | "lockfile-registry-mismatch";
type LockfileVerdict = LockfileEntryVerdict | "lockfile-unreadable";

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

// The origin of a credential-free URL; undefined for anything else.
function sourceOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.username === "" && url.password === "" ? url.origin : undefined;
}

// The package's scope in lower case: of the name an alias stands for, or of its folder.
function packageScope(location: string, entry: Readonly<Record<string, unknown>>): string {
  const folder = location.slice(location.lastIndexOf("node_modules/") + "node_modules/".length);
  const name = typeof entry.name === "string" ? entry.name : folder;
  return name.startsWith("@") ? name.slice(0, name.indexOf("/")).toLowerCase() : "";
}

function refuseRegistryScope(onLogin: DependencyRegistry["onLogin"]): LockfileEntryVerdict {
  onLogin?.("https-required");
  return "registry-scope-unusable";
}

function registrySourceVerdict(
  location: string,
  entry: Readonly<Record<string, unknown>>,
  approvedOrigins: ApprovedOrigins,
): LockfileEntryVerdict {
  const scope = packageScope(location, entry);
  const own = approvedOrigins.scopes.has(scope);
  const origin = approvedOrigins.scopes.get(scope);
  if (own && typeof origin !== "string") return refuseRegistryScope(origin);
  if (entry.resolved === undefined) return "approved";
  const source = sourceOrigin(entry.resolved);
  if (source === undefined) return "unapproved-source";
  if (own) return source === origin ? "approved" : "lockfile-registry-mismatch";
  // A lockfile written against npm's public registry stays installable behind a gateway: npm's
  // default `replace-registry-host` moves such a URL onto the configured registry, and the egress
  // proxy still reaches only that registry's origin, so nothing reaches the public one. A
  // configured registry's own origin carries its own scheme (an internal `http` gateway).
  if (approvedOrigins.publicKept && source === PUBLIC_REGISTRY_ORIGIN) {
    return "lockfile-registry-mismatch";
  }
  return approvedOrigins.unscoped.has(source) ? "approved" : "unapproved-source";
}

function isIntegrity(value: unknown): boolean {
  return typeof value === "string" && value.split(" ").every((hash) => INTEGRITY_HASH.test(hash));
}

function approvedWhen(approved: boolean): LockfileEntryVerdict {
  return approved ? "approved" : "unapproved-source";
}

// An installed package is a link into the workspace, bundled inside its parent's verified tarball,
// or fetched from the approved registry against its integrity hash.
function installedEntryVerdict(
  location: string,
  entry: Readonly<Record<string, unknown>>,
  approvedOrigins: ApprovedOrigins,
): LockfileEntryVerdict {
  if (entry.link === true) return approvedWhen(isContainedPath(entry.resolved));
  if (entry.inBundle === true) return "approved";
  if (!isIntegrity(entry.integrity)) return "unapproved-source";
  return registrySourceVerdict(location, entry, approvedOrigins);
}

// A location is the workspace root (""), a folder inside it (a workspace member, which has no source
// of its own), or an install location under node_modules; none may leave the workspace.
function lockfileEntryVerdict(
  location: string,
  entry: unknown,
  approvedOrigins: ApprovedOrigins,
): LockfileEntryVerdict {
  if (!isPlainObject(entry)) return "unapproved-source";
  if (location !== "" && !isContainedPath(location)) return "unapproved-source";
  return isLockfileInstallLocation(location)
    ? installedEntryVerdict(location, entry, approvedOrigins)
    : approvedWhen(entry.resolved === undefined);
}

// Undefined when the file is absent. Versions 2 and 3 carry the `packages` map npm 7+ installs
// from; version 1 would make npm re-resolve every package, so it is refused as unreadable.
function lockfileVerdict(
  path: string,
  fs: WorkspaceFs,
  approvedOrigins: ApprovedOrigins,
): LockfileVerdict | undefined {
  if (statOrUndefined(fs, path) === undefined) return undefined;
  const lockfile = parsedJsonObject(path, fs, LOCKFILE_MAX_BYTES);
  if (lockfile === undefined || !LOCKFILE_VERSIONS.has(lockfile.lockfileVersion)) {
    return "lockfile-unreadable";
  }
  const packages = lockfile.packages;
  if (!isPlainObject(packages)) return "lockfile-unreadable";
  for (const [location, entry] of Object.entries(packages)) {
    const verdict = lockfileEntryVerdict(location, entry, approvedOrigins);
    if (verdict !== "approved") return verdict;
  }
  return "approved";
}

// npm installs what each workspace member's own manifest declares, so the rule that holds for the
// root holds there (npm reads only the root's `overrides`). A member folder without a manifest is
// not a package npm installs.
function memberSourceRefusal(
  input: DependencyProjectInputs,
  workspaces: readonly string[],
): DependencyBootstrapRefusal | undefined {
  const { root, fs } = input;
  const members = workspaceMemberRoots(root, workspaces, fs, undefined, inspectionReporter(input));
  if (members === undefined) return "workspaces-unresolved";
  for (const member of members) {
    const manifest = readManifest(member, fs);
    if (manifest === "unreadable") return "manifest-unreadable";
    if (manifest !== "absent" && !declaredSourcesApproved(manifest)) return "unapproved-source";
  }
  return undefined;
}

function inspectionReporter(input: DependencyProjectInputs): (error: unknown) => void {
  return (error): void => {
    reportDependencyBootstrapFailure(input, "inspection", error);
  };
}

function sourceRefusal(
  input: DependencyProjectInputs,
  approvedOrigins: ApprovedOrigins,
): DependencyBootstrapRefusal | undefined {
  const { root, manifest, fs } = input;
  if (!manifestSourcesApproved(manifest)) return "unapproved-source";
  const workspaces = manifest.workspaces;
  const memberRefusal = workspacesContained(workspaces)
    ? memberSourceRefusal(input, workspaces)
    : undefined;
  if (memberRefusal !== undefined) return memberRefusal;
  for (const name of SOURCE_LOCKFILES) {
    const verdict = lockfileVerdict(join(root, name), fs, approvedOrigins);
    if (verdict !== undefined && verdict !== "approved") return verdict;
  }
  return undefined;
}

// npm's hidden lockfile describes exactly the tree an install left; an install that left none cannot
// be shown to have used approved sources. npm may also exit 0 and leave the packages an earlier
// install for another operating system put there.
function installedTreeRefusal(
  root: string,
  fs: WorkspaceFs,
  approvedOrigins: ApprovedOrigins,
  target: DependencyInstallTarget | undefined,
): keyof typeof INSTALLED_TREE_REFUSALS | undefined {
  const verdict =
    lockfileVerdict(join(root, INSTALLED_TREE_MARKER), fs, approvedOrigins) ??
    "lockfile-unreadable";
  if (verdict === "approved") {
    return installedPlatformForeign(root, fs, target) ? "installed-platform-foreign" : undefined;
  }
  return verdict === "lockfile-unreadable"
    ? "installed-lockfile-unreadable"
    : "installed-unapproved-source";
}

// The one platform check of an installed tree, for the system its checks run on: the measured target,
// or this host. An unreadable record proves nothing here.
function installedPlatformForeign(
  root: string,
  fs: WorkspaceFs,
  target: DependencyInstallTarget | undefined,
): boolean {
  return builtForAnotherSystem(
    parsedJsonObject(join(root, INSTALLED_TREE_MARKER), fs, LOCKFILE_MAX_BYTES),
    target?.os ?? process.platform,
  );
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

// npm's own currency heuristic: its hidden lockfile was written after the manifest, the lockfiles and
// the manifest of every workspace member, whose dependencies live in the same tree.
function treeNewerThanInputs(root: string, fs: WorkspaceFs): boolean {
  const installed = optionalInspectionStat(fs, join(root, INSTALLED_TREE_MARKER))?.mtimeMs;
  if (installed === undefined) return false;
  const inputs = [
    ...[MANIFEST, ...LOCKFILES].map((name) => join(root, name)),
    ...[...memberFolders(root, fs)].map((member) => join(member, MANIFEST)),
  ]
    .map((path) => optionalInspectionStat(fs, path)?.mtimeMs)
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

// The members npm keeps in this folder's one tree; none when the list cannot be resolved.
function memberFolders(root: string, fs: WorkspaceFs): ReadonlySet<string> {
  const manifest = readManifest(root, fs);
  if (typeof manifest !== "object" || !workspacesContained(manifest.workspaces)) return new Set();
  return namedWorkspaceMembers(root, manifest.workspaces, fs) ?? new Set();
}

// A workspace root often declares nothing itself; npm still installs what its members declare.
function membersDeclareDependencies(root: string, fs: WorkspaceFs): boolean {
  return [...memberFolders(root, fs)].some((member) => {
    const declared = readManifest(member, fs);
    return typeof declared === "object" && declaredDependencyCount(declared) > 0;
  });
}

/**
 * Where npm installs what the package in `packageDir` needs: at the nearest folder above it, up to
 * the workspace root, whose `workspaces` name it, because npm keeps one tree for all members there;
 * otherwise in the package folder itself. A list Keiko cannot resolve does not move the install, nor
 * does a package folder that cannot be read, which is reported.
 */
export function npmInstallRoot(
  workspaceRoot: string,
  packageDir: string,
  fs: WorkspaceFs,
  onFailure?: DependencyBootstrapDeps["onFailure"],
): string {
  const packageRoot = join(workspaceRoot, packageDir);
  let target: string;
  try {
    target = fs.realPath(packageRoot);
  } catch (error) {
    reportDependencyBootstrapFailure({ onFailure }, "inspection", error);
    return packageRoot;
  }
  let folder = posix.normalize(packageDir);
  while (folder !== ".") {
    folder = posix.dirname(folder);
    const root = join(workspaceRoot, folder);
    if (memberFolders(root, fs).has(target)) return root;
  }
  return packageRoot;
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
  if (declaredDependencyCount(manifest) === 0 && !membersDeclareDependencies(root, fs)) {
    return { kind: "none" };
  }
  const refusal =
    registry === "unusable"
      ? "registry-unusable"
      : planRefusal(
          { root, manifest, fs, onFailure, consumer },
          registryOrigins(registry, root, fs),
        );
  if (refusal !== undefined) return { kind: "refused", reason: refusal, lockfile };
  return currentOrInstall(root, fs, lockfile, onFailure, dependencyInstallTarget);
}

// All governed npm installs check configuration, sources and lockfile consistency. A new
// host-shell tree also needs to work without any project install scripts.
function planRefusal(
  input: DependencyProjectInputs,
  approvedOrigins: ApprovedOrigins,
): DependencyBootstrapRefusal | undefined {
  const { root, fs, onFailure } = input;
  if (!projectNpmConfigApproved(root, fs, onFailure)) return "project-npm-config";
  return sourceRefusal(input, approvedOrigins) ?? dependencyProjectRefusal(input);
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
// does a tree this process installed for another target. A finished tree that was built for another
// operating system (an install inside a Linux container over this folder) serves no check here: it is
// refused by name, and still left alone, because that container may be using it (FU-1219-52.3).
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
    const target = snapshotInstallTarget(dependencyInstallTarget);
    if (receipt === undefined) return unownedTreePlan(root, fs, target, "missing");
    if (receipt.targetIdentity !== effectiveTargetIdentity(target)) return undefined;
    const marker = markerIdentity(root, fs);
    return marker !== undefined && marker === receipt.marker
      ? { kind: "current", lockfile }
      : unownedTreePlan(root, fs, target, "changed");
  } catch (error) {
    reportDependencyBootstrapFailure({ onFailure }, "inspection", error);
    return inspectionRefusal(error, lockfile);
  }
}

// A finished tree this process did not install, or that npm rewrote since.
function unownedTreePlan(
  root: string,
  fs: WorkspaceFs,
  target: DependencyInstallTarget | undefined,
  receipt: "missing" | "changed",
): DependencyBootstrapPlan {
  const lockfile = lockfileState(root, fs);
  return installedPlatformForeign(root, fs, target)
    ? { kind: "refused", reason: "installed-platform-foreign", lockfile }
    : { kind: "foreign-tree", lockfile, receipt };
}

// npm installs from `npm-shrinkwrap.json` when both lockfiles are present.
function rootLockfile(
  root: string,
  fs: WorkspaceFs,
  required: boolean,
): Readonly<Record<string, unknown>> | "lockfile-mismatch" | "lockfile-unreadable" | undefined {
  for (const name of ["npm-shrinkwrap.json", "package-lock.json"]) {
    const path = join(root, name);
    if (optionalInspectionStat(fs, path) === undefined) continue;
    const lockfile = parsedJsonObject(path, fs, LOCKFILE_MAX_BYTES);
    return lockfile !== undefined &&
      LOCKFILE_VERSIONS.has(lockfile.lockfileVersion) &&
      isPlainObject(lockfile.packages)
      ? lockfile
      : "lockfile-unreadable";
  }
  return required ? "lockfile-mismatch" : undefined;
}

interface ProjectPackage {
  readonly root: string;
  readonly manifest: Readonly<Record<string, unknown>>;
}

// The root package under "" and each member package under its npm lockfile location.
function projectPackages(
  input: DependencyProjectInputs,
): ReadonlyMap<string, ProjectPackage> | DependencyBootstrapRefusal {
  const { root, manifest, fs } = input;
  const packages = new Map<string, ProjectPackage>([["", { root, manifest }]]);
  const workspaces = manifest.workspaces;
  if (workspaces === undefined) return packages;
  if (!workspacesContained(workspaces)) return "unapproved-source";
  const members = workspaceMemberCandidates(root, workspaces, fs, inspectionReporter(input));
  if (members === undefined) return "workspaces-unresolved";
  for (const member of members) {
    const read = readManifest(member.root, fs);
    if (read === "unreadable") return "manifest-unreadable";
    if (read !== "absent") packages.set(member.location, { root: member.root, manifest: read });
  }
  return packages;
}

function shellInstallScriptRefusal(
  root: string,
  fs: WorkspaceFs,
  packages: ReadonlyMap<string, ProjectPackage>,
  manifests: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
): DependencyBootstrapRefusal | undefined {
  const gypfiles = new Set<string>();
  for (const [location, project] of packages) {
    if (optionalInspectionStat(fs, join(project.root, "binding.gyp"))?.isFile === true) {
      gypfiles.add(location);
    }
  }
  return hostShellRefusal({ manifests, gypfiles, treePresent: installedTreePresent(root, fs) });
}

interface DependencyProjectInputs {
  readonly root: string;
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly fs: WorkspaceFs;
  readonly consumer?: VerificationDependencyConsumer | undefined;
  readonly onFailure?: DependencyBootstrapDeps["onFailure"];
  readonly requireLockfile?: boolean;
}

function dependencyProjectRefusal(
  input: DependencyProjectInputs,
): DependencyBootstrapRefusal | undefined {
  const { root, fs, consumer, onFailure, requireLockfile = false } = input;
  try {
    const lockfile = rootLockfile(root, fs, requireLockfile);
    if (typeof lockfile === "string") return lockfile;
    if (lockfile === undefined && consumer !== "host-shell") return undefined;
    const packages = projectPackages(input);
    if (typeof packages === "string") return packages;
    const manifests = new Map([...packages].map(([location, pkg]) => [location, pkg.manifest]));
    if (!lockfileMatchesManifests(lockfile, manifests)) return "lockfile-mismatch";
    return consumer === "host-shell"
      ? shellInstallScriptRefusal(root, fs, packages, manifests)
      : undefined;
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

const INSTALLED_PLATFORM_FOREIGN_DETAIL =
  "node_modules holds packages installed for another operating system than the one the checks run on, for example by an install inside a container, so no check was run with them. Remove node_modules and install the project's dependencies again on this computer";
const REFUSAL_DETAIL: Readonly<Record<DependencyBootstrapRefusal, string>> = {
  "install-target-invalid": "dependency execution target unavailable; verification refused",
  "install-target-foreign":
    "verification runs on another platform than the native runtime sharing this workspace; installing would replace its native dependencies, so it is refused. Run the project's own checks in the native shell instead.",
  "installed-platform-foreign": INSTALLED_PLATFORM_FOREIGN_DETAIL,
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
  "registry-certificate-untrusted":
    "this computer does not trust the certificate that the npm registry or the company proxy presented, so nothing was installed. Add the company's certificate authority to the operating system's trust store, or name its PEM file in NODE_EXTRA_CA_CERTS or in Keiko's CA bundle setting, then restart Keiko and run the check again",
  "registry-proxy-refused":
    "the company proxy refused the connection to the npm registry, so nothing was installed. It may require a sign-in, which Keiko does not send, or not allow the registry's address",
  "registry-proxy-unreachable":
    "the company proxy that leads to the npm registry did not answer, so nothing was installed. Check the proxy address in Keiko's settings and the network connection",
  "registry-unreachable":
    "the npm registry did not answer at its configured address, so nothing was installed. Check the network connection, the registry address and whether this network needs a proxy",
  "registry-certificate-invalid":
    "the certificate that the npm registry or the company proxy presented is not valid: it has expired, is not valid yet, was revoked, names another host or uses a key that is too weak. Nothing was installed. Adding a certificate authority does not help; check this computer's clock and the address, or ask the administrator of that server",
  "registry-tls-mismatch":
    "the npm registry or the company proxy does not speak TLS at the address configured with https, so nothing was installed. Check whether the address or its port belongs to http",
  "registry-scope-unusable":
    "the npm configuration of this computer names a registry for a package scope that the governed install cannot use (its URL or credential was refused, for example because Keiko does not have the variable that holds the token), and the project needs a package of that scope; dependency installation refused",
  "lockfile-registry-mismatch":
    "the lockfile fetches a package from another registry than the npm configuration of this computer names for it, and that configuration has a registry for a package scope; dependency installation refused. Renew the lockfile with this configuration",
  "workspaces-unresolved":
    "a workspaces pattern cannot be resolved to its members; dependency installation refused",
  "install-scripts-required":
    "the project names an install script or builds a native addon from binding.gyp, which the governed install never runs; dependency installation refused",
  "package-manager-unsupported":
    "the project's dependencies belong to a package manager other than npm; dependency installation refused",
  "lockfile-mismatch":
    "The npm lockfile and package.json declarations differ. Restore the matching declarations or update and review the lockfile, then run verification again.",
};
// The egress proxy refused a destination during the install: a package in the tree reached for a
// source other than the approved registry, which is a refusal, not a failure.
const EGRESS_REFUSAL_DETAIL =
  "the install reached for a source other than the approved HTTPS registry; dependency installation refused";
// Which registry the reasons above speak of, when it is not the default one.
const SCOPED_REGISTRY_DETAIL =
  ". This is the registry that the npm configuration names for a single package scope";
const EGRESS_UNAVAILABLE_DETAIL =
  "the registry egress proxy could not start; dependency installation refused";
const EGRESS_FAULT_DETAIL =
  "the registry egress proxy failed during the install; dependency installation refused";

// After an install, the refusal names the tree npm left, not an installation that never ran.
const INSTALLED_TREE_REFUSALS = {
  "installed-lockfile-unreadable":
    "the install left no readable lockfile of its tree; verification refused",
  "installed-unapproved-source":
    "the installed tree names a source other than the approved HTTPS registry; verification refused",
  "installed-platform-foreign": INSTALLED_PLATFORM_FOREIGN_DETAIL,
} as const;

function checkedInstall(
  outcome: DependencyBootstrapOutcome,
  deps: DependencyBootstrapDeps,
): DependencyBootstrapOutcome {
  if (outcome.summary.state !== "installed") return outcome;
  const refusal = installedTreeRefusal(
    deps.workspace.root,
    deps.fs,
    registryOrigins(deps.registry, deps.workspace.root, deps.fs),
    deps.dependencyInstallTarget,
  );
  if (refusal === undefined) return outcome;
  return {
    summary: {
      ...outcome.summary,
      state: "refused",
      detail: INSTALLED_TREE_REFUSALS[refusal],
      refusalReason: refusal,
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

class DependencyProjectRefusedError extends Error {
  public constructor(public readonly reason: DependencyBootstrapRefusal) {
    super(REFUSAL_DETAIL[reason]);
  }
}

function assertInstallProject(
  deps: DependencyBootstrapDeps,
  lockfile: VerificationLockfileState,
): void {
  const { root } = deps.workspace;
  const manifest = readManifest(root, deps.fs);
  if (typeof manifest === "string") throw new DependencyProjectRefusedError("manifest-unreadable");
  const reason = planRefusal(
    {
      root,
      manifest,
      fs: deps.fs,
      consumer: deps.consumer,
      onFailure: deps.onFailure,
      requireLockfile: lockfile === "present",
    },
    registryOrigins(deps.registry, root, deps.fs),
  );
  if (reason === "project-npm-config") {
    throw new InstallInspectionError("DEPENDENCY_PROJECT_NPM_CONFIG_UNSAFE");
  }
  if (reason !== undefined) throw new DependencyProjectRefusedError(reason);
}

function installDeps(
  deps: DependencyBootstrapDeps,
  egressUserconfig: string,
  lockfile: VerificationLockfileState,
): RunCommandDeps {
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
        ...registryEgressEnv(
          egressUserconfig,
          registryOf(deps.registry).url,
          registryOf(deps.registry).extraCaFile,
          keepsPublicAddresses(registryOf(deps.registry), deps.workspace.root, deps.fs),
        ),
      },
    },
    commandRules: DEPENDENCY_INSTALL_COMMAND_RULES,
    spawn: (command, args, options): ReturnType<SpawnFn> => {
      // Recheck after executable/cwd resolution, immediately before handing paths to npm.
      assertInstallDirectory(deps.workspace.root, deps.fs);
      if (optionalInspectionStat(deps.fs, join(deps.workspace.root, "node_modules")) !== undefined)
        installationFingerprint(deps.workspace.root, deps.fs, deps.dependencyInstallTarget);
      assertInstallProject(deps, lockfile);
      if (deps.windowsWorkbenchHost !== undefined && !deps.windowsWorkbenchHost()) {
        throw new CommandDeniedError("Windows Workbench execution is no longer authorized", "npm");
      }
      const child = deps.spawn(command, args, options);
      markInstallPending(deps.workspace.root);
      return child;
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

function unfinished(
  lockfile: VerificationLockfileState,
  durationMs: number,
  detail: string,
): DependencyBootstrapOutcome {
  return { summary: { state: "failed", lockfile, exitCode: null, durationMs, detail } };
}

// npm's record of the sources is renewed for the install only while it is still true, and gets its
// time back when the install does not complete (`installedRecord.ts`).
async function installKeepingRecord(
  lockfile: VerificationLockfileState,
  run: InstallRun,
  proxy: RegistryEgressProxy,
  startedAt: number,
): Promise<DependencyBootstrapOutcome> {
  const record = keepInstalledRecord(run.workspace.root, (error) => {
    reportDependencyBootstrapFailure(run, "inspection", error);
  });
  let completed = false;
  try {
    const outcome = await installWithProxyCredential(lockfile, run, proxy, startedAt);
    completed = outcome.summary.state === "installed";
    if (record === undefined) return outcome;
    return { ...outcome, summary: { ...outcome.summary, recordKept: record.kept } };
  } finally {
    record?.settle(completed);
  }
}

async function executeDependencyBootstrap(
  plan: DependencyBootstrapPlan,
  deps: DependencyBootstrapDeps,
): Promise<DependencyBootstrapOutcome> {
  if (plan.kind !== "install") return settledWithoutInstall(plan);
  const startedAt = deps.now();
  completedInstalls.delete(deps.workspace.root);
  const registry = registryWatch(deps.signal);
  const run = {
    ...deps,
    signal: registry.signal,
    stopped: (): boolean => deps.signal?.aborted === true,
    // npm that the registry's watch ended was not cancelled: the record names what ended it.
    onFailure: registry.withoutEndedCommand(deps.onFailure),
  };
  let proxy: RegistryEgressProxy;
  try {
    proxy = await (deps.startEgressProxy ?? approvedRegistryProxy(deps))(registry);
  } catch (error) {
    // No proxy, no install: npm never runs with an unconfined network.
    reportDependencyBootstrapFailure(deps, "proxy-start", error);
    return unfinished(plan.lockfile, deps.now() - startedAt, EGRESS_UNAVAILABLE_DETAIL);
  }
  try {
    assertInstallDirectory(deps.workspace.root, deps.fs);
    const outcome = await installKeepingRecord(plan.lockfile, run, proxy, startedAt);
    const reached = withRegistryFailure(outcome, registry.failure(), deps);
    const checked = withEgress(reached, proxy);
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

/** An install under way: `signal` also ends it when the registry's watch does. */
interface InstallRun extends DependencyBootstrapDeps {
  /** Whether its run was stopped; npm that the registry's watch ended too late has still finished. */
  readonly stopped: () => boolean;
}

interface RegistryWatch extends RegistryEgressWatch {
  /** Ends the install when its run stops or when the proxy knows that it cannot succeed. */
  readonly signal: AbortSignal;
  readonly failure: () => UnreachableRegistry | undefined;
  readonly withoutEndedCommand: (
    report: DependencyBootstrapDeps["onFailure"],
  ) => DependencyBootstrapDeps["onFailure"];
}

function registryWatch(runSignal: AbortSignal | undefined): RegistryWatch {
  const hopeless = new AbortController();
  let failure: UnreachableRegistry | undefined;
  return {
    signal: AbortSignal.any([...(runSignal === undefined ? [] : [runSignal]), hopeless.signal]),
    onUnreachable: (reported): void => {
      failure = reported;
      hopeless.abort();
    },
    onRefused: (): void => {
      hopeless.abort();
    },
    failure: () => failure,
    withoutEndedCommand:
      (report) =>
      (reported): void => {
        const ended = hopeless.signal.aborted && reported.error instanceof CommandCancelledError;
        if (!ended || runSignal?.aborted === true) report?.(reported);
      },
  };
}

// npm was ended because the registry cannot be reached or a destination was refused: the record
// names that, not a cancelled npm (#4885); `withEgress` adds the refused destination. A run the
// person stopped stays cancelled, and an install that finished stands.
function withRegistryFailure(
  outcome: DependencyBootstrapOutcome,
  failure: UnreachableRegistry | undefined,
  deps: Pick<DependencyBootstrapDeps, "signal" | "onFailure">,
): DependencyBootstrapOutcome {
  const { state } = outcome.summary;
  const stopped = deps.signal?.aborted === true;
  if (stopped || (state !== "cancelled" && state !== "failed")) return outcome;
  if (failure === undefined)
    return { ...outcome, summary: { ...outcome.summary, state: "failed" } };
  const { reason, error, scoped } = failure;
  reportDependencyBootstrapFailure(deps, "registry", error);
  return {
    summary: {
      ...outcome.summary,
      state: "refused",
      detail: `${REFUSAL_DETAIL[reason]}${scoped ? SCOPED_REGISTRY_DETAIL : ""}`,
      refusalReason: reason,
    },
  };
}

function registryRoute(
  { url, upstreamProxy, onLogin }: Pick<DependencyRegistry, "url" | "upstreamProxy" | "onLogin">,
  extraCaFile: string | undefined,
): RegistryRoute {
  if (upstreamProxy === undefined) return { registry: url, onLogin };
  return {
    registry: url,
    onLogin,
    connectUpstream: proxiedUpstreamConnector(upstreamProxy, extraCaFile),
    forwardUpstream: proxiedPlainForwarder(upstreamProxy, extraCaFile),
  };
}

function approvedRegistryProxy(
  deps: DependencyBootstrapDeps,
): (watch: RegistryEgressWatch) => Promise<RegistryEgressProxy> {
  const registry = registryOf(deps.registry);
  const { extraCaFile } = registry;
  return (watch) =>
    startRegistryEgressProxy({
      ...watch,
      ...registryRoute(registry, extraCaFile),
      extraCaFile,
      onUnusableLogin: registry.scopes?.find((scope) => scope.url === HTTPS_REQUIRED_SCOPE_REGISTRY)
        ?.onLogin,
      scopedRoutes: usableScopes(registry).map((scoped) => registryRoute(scoped, extraCaFile)),
    });
}

// The install's egress on its record. Any refused destination refuses the bootstrap, whether npm
// then failed or carried on: npm tolerates an optional dependency it could not fetch and prunes it,
// so exit 0 does not mean nothing reached out (PR #3452 review). A proxy that faulted mid-install
// fails it: its egress was cut, not confined.
function withEgress(
  outcome: DependencyBootstrapOutcome,
  proxy: Pick<RegistryEgressProxy, "counts" | "fault" | "refusedUnusableScope">,
): DependencyBootstrapOutcome {
  const egress = proxy.counts();
  const fault = proxy.fault();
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
  if (!reachedOut) return { ...outcome, summary };
  const refusal = proxy.refusedUnusableScope()
    ? ({
        detail: REFUSAL_DETAIL["registry-scope-unusable"],
        refusalReason: "registry-scope-unusable",
      } as const)
    : ({ detail: EGRESS_REFUSAL_DETAIL, refusalReason: "egress-destination-refused" } as const);
  return { ...outcome, summary: { ...summary, state: "refused", ...refusal } };
}

// The proxy credential reaches npm in an owner-only user configuration inside the execution root,
// which exists for this install only (registryEgress.ts).
async function installWithProxyCredential(
  lockfile: VerificationLockfileState,
  deps: InstallRun,
  proxy: RegistryEgressProxy,
  startedAt: number,
): Promise<DependencyBootstrapOutcome> {
  const registry = registryOf(deps.registry);
  const userconfig = writeRegistryEgressUserconfig(deps.workspace.root, proxy, {
    ...(registry.credential === undefined
      ? {}
      : { registryAuth: { registry: registry.url, credential: registry.credential } }),
    scopes: registry.scopes,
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
  deps: InstallRun,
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
        ...installDeps(deps, egressUserconfig, lockfile),
        // Named at the call site, so this file alone proves the termination-evidence wiring
        // (scripts/__tests__/run-command-evidence-wiring.test.mjs): an install the boundary kills
        // leaves the same evidence as every governed step.
        ...(deps.onTerminated === undefined ? {} : { onTerminated: deps.onTerminated }),
      },
    );
    return checkedInstall(
      installOutcome(result, lockfile, lockfileState(deps.workspace.root, deps.fs), deps.stopped()),
      deps,
    );
  } catch (error) {
    if (error instanceof DependencyProjectRefusedError) {
      return settled("refused", lockfile, REFUSAL_DETAIL[error.reason], error.reason);
    }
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
