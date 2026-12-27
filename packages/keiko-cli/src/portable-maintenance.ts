import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep, win32 as win32Path } from "node:path";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import {
  WINDOWS_SHORTCUT_MAX_BYTES,
  WindowsSystemBinaryMissingError,
  WindowsSystemDirectoryError,
  equivalentWindowsShortcutPath,
  readWindowsShortcutDefinition,
  resolveWindowsPowerShellExecutable,
  type SecurityLogSink,
  writeWindowsShortcutDefinition,
} from "@oscharko-dev/keiko-security";
import {
  parseWindowsLauncherContent,
  type WindowsLauncherParseOptions,
  windowsLauncherContentMatches,
  windowsLauncherNeedsPowerShell,
} from "./launcher-platforms.js";
import type { CliIo } from "./runner.js";
import { emitCliWindowsSystemFailure } from "./security-log.js";
import { defaultManagedRoot, type PortableLayout, type PortableTarget } from "./portable-shared.js";
import { portableAppEntries } from "./portable-app-record.js";
import {
  portableRuntimeRecordEntries,
  RUNTIME_ACTIVATION_RECORD_PATH,
} from "./portable-runtime-record.js";

export type ManagedRootMode = "default" | "custom";
export type NativeRegistrationKind = "windows-start-menu" | "macos-system-applications";

export interface PortableRegistrationOptions {
  readonly onAttestationError?: ((error: unknown) => void) | undefined;
  readonly securityLogSink?: SecurityLogSink | undefined;
  readonly resolveWindowsPowerShell?: ((env: EnvSource) => string) | undefined;
}

export interface PortableRegistrationRemovalInput {
  readonly layout: PortableLayout;
  readonly target: PortableTarget;
  readonly managedRoot: string;
  readonly env: EnvSource;
  readonly home: string;
  readonly dryRun: boolean;
  readonly io: CliIo;
  readonly options?: PortableRegistrationOptions | undefined;
}

interface RegistrationPlan {
  readonly kind: NativeRegistrationKind;
  readonly path: string;
  readonly artifact: RegistrationArtifact;
  // The environment that resolved this plan's path. The Windows shortcut host resolves
  // cscript.exe against the same source, so one operation never mixes two trust inputs.
  readonly env: EnvSource;
  readonly securityLogSink?: SecurityLogSink | undefined;
}

interface TextFileRegistrationArtifact {
  readonly type: "text-file";
  readonly expectedContent: string;
  readonly fileMode: number;
}

interface WindowsShortcutRegistrationArtifact {
  readonly type: "windows-shortcut";
  readonly targetPath: string;
  readonly workingDirectory: string;
  readonly iconPath: string;
}

interface DirectoryRegistrationArtifact {
  readonly type: "directory";
}

type RegistrationArtifact =
  | TextFileRegistrationArtifact
  | WindowsShortcutRegistrationArtifact
  | DirectoryRegistrationArtifact;

export interface ManagedInstallScan {
  readonly files: readonly string[];
  readonly directories: readonly string[];
  readonly issues: readonly string[];
}

const MANAGED_INSTALL_RULES: Readonly<
  Record<
    PortableLayout["rootKind"],
    {
      readonly exactFiles: readonly string[];
      readonly recursivePrefixes: readonly string[];
    }
  >
> = {
  "linux-root": {
    exactFiles: [
      "Keiko",
      ".portable/setup-manifest.json",
      "app/package.json",
      "app/release-impact.catalog.json",
      "support/keiko-support.sh",
      "runtime/native/keiko-runtime-supervisor",
    ],
    recursivePrefixes: ["app/dist/", "app/node_modules/", "runtime/node/"],
  },
  "windows-root": {
    exactFiles: [
      "Keiko.exe",
      ".portable/setup-manifest.json",
      "app/package.json",
      "app/release-impact.catalog.json",
      "support/keiko-support.cmd",
    ],
    recursivePrefixes: ["app/dist/", "app/node_modules/", "runtime/node/"],
  },
  "macos-app": {
    exactFiles: [
      "Contents/Info.plist",
      "Contents/PkgInfo",
      "Contents/MacOS/Keiko",
      "Contents/Resources/.portable/setup-manifest.json",
      "Contents/Resources/app/package.json",
      "Contents/Resources/app/release-impact.catalog.json",
    ],
    recursivePrefixes: [
      "Contents/Resources/app/dist/",
      "Contents/Resources/app/node_modules/",
      "Contents/Resources/runtime/node/",
      "Contents/_CodeSignature/",
      "Contents/Frameworks/",
      "Contents/Helpers/",
      "Contents/Library/",
      "Contents/PlugIns/",
      "Contents/SharedSupport/",
    ],
  },
};
const WINDOWS_LAUNCHER_MAX_BYTES = 64 * 1024;
const WINDOWS_GENERATION_ROOT_FILES: ReadonlySet<string> = new Set([
  "Keiko.exe",
  ".portable/setup-manifest.json",
  "support/keiko-support.cmd",
]);
const WINDOWS_GENERATION_PAYLOAD_EXACT_FILES: readonly string[] = [
  "app/package.json",
  "app/release-impact.catalog.json",
  ".portable/runtime-activation.json",
  "runtime/native/keiko-runtime-attestation.exe",
  "runtime/native/keiko-runtime-supervisor.exe",
  "runtime/native/keiko-secure-workspace-read.exe",
  "runtime/native/usearch.node",
  "runtime/licenses/usearch/LICENSE",
  // The pinned ripgrep executable and its MIT text (Epic #3897). The paths are pinned to the
  // coding-runtime owner (ripgrepRuntime.ts) by scripts/__tests__/stage-portable-ripgrep.test.mjs.
  "runtime/native/rg.exe",
  "runtime/licenses/ripgrep/LICENSE-MIT",
  // The patched step Node.js of the Windows Coding Workbench and its MIT text (#4492). The paths
  // are pinned to the producer (scripts/lib/portable-step-node.mjs) by
  // scripts/__tests__/stage-portable-step-node.test.mjs.
  "runtime/step-node/node.exe",
  "runtime/licenses/node-step/LICENSE",
];
const WINDOWS_GENERATION_PAYLOAD_PREFIXES: readonly string[] = [
  "app/dist/",
  "app/node_modules/",
  "runtime/node/",
  "runtime/sidecars/",
];

function appDataDir(env: EnvSource, home: string): string {
  // Absolute-only: an empty or relative APPDATA must not re-anchor registration paths at the
  // process working directory — fall back to the canonical profile location instead.
  const configured = env.APPDATA;
  return configured !== undefined && win32Path.isAbsolute(configured)
    ? configured
    : join(home, "AppData", "Roaming");
}

export function windowsStartMenuRegistrationPath(env: EnvSource, home: string): string {
  return join(appDataDir(env, home), "Microsoft", "Windows", "Start Menu", "Programs", "Keiko.lnk");
}

export function windowsLegacyStartMenuRegistrationPath(env: EnvSource, home: string): string {
  return join(appDataDir(env, home), "Microsoft", "Windows", "Start Menu", "Programs", "Keiko.bat");
}

// A trust-boundary refusal or an unavailable System32 binary must never collapse into the SAME
// "this candidate is absent" signal an ordinary missing/unreadable registration produces below.
// The shared reader emits a body-free, correlation-bound event before this frame sees either typed
// error. Current callers then surface it through their existing nonzero/error path
// (`launchPortable`/`setupPortable`'s own `io.err`, `uninstall.ts`'s top-level catch, and repair's
// action result). Split out so `parseWindowsStartMenuRegistration` stays inside the complexity bar.
function shortcutRegistrationReadFailure(
  error: unknown,
  options: PortableRegistrationOptions | undefined,
): void {
  if (
    error instanceof WindowsSystemDirectoryError ||
    error instanceof WindowsSystemBinaryMissingError
  ) {
    throw error;
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== undefined && code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") {
    options?.onAttestationError?.(error);
  }
}

export function parseWindowsStartMenuRegistration(
  path: string,
  env: EnvSource = process.env,
  options?: PortableRegistrationOptions,
): string | undefined {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry === undefined) return undefined;
    assertNoSymlinkAncestor(path);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) return undefined;
    if (path.toLowerCase().endsWith(".lnk"))
      return parseWindowsShortcutRegistration(
        path,
        stat.size,
        env,
        registrationSecurityLogSink(options),
      );
    if (stat.size <= 0 || stat.size > WINDOWS_LAUNCHER_MAX_BYTES) return undefined;
    return parseWindowsLauncherContent(
      readFileSync(path, "utf8"),
      windowsLauncherParseOptions(env, options),
    );
  } catch (error) {
    shortcutRegistrationReadFailure(error, options);
    return undefined;
  }
}

function registrationSecurityLogSink(
  options: PortableRegistrationOptions | undefined,
): SecurityLogSink | undefined {
  return options === undefined ? undefined : options.securityLogSink;
}

function resolveWindowsPowerShell(
  env: EnvSource,
  options: PortableRegistrationOptions | undefined,
): string {
  return options?.resolveWindowsPowerShell?.(env) ?? resolveWindowsPowerShellExecutable(env);
}

function windowsLauncherParseOptions(
  env: EnvSource,
  options: PortableRegistrationOptions | undefined,
): WindowsLauncherParseOptions {
  return { resolveTrustedWindowsPowerShell: () => resolveWindowsPowerShell(env, options) };
}

function parseWindowsShortcutRegistration(
  path: string,
  size: number,
  env: EnvSource,
  securityLogSink?: SecurityLogSink,
): string | undefined {
  if (size <= 0 || size > WINDOWS_SHORTCUT_MAX_BYTES) return undefined;
  const shortcut = readWindowsShortcut(path, env, securityLogSink);
  return shortcut?.targetPath;
}

function resolvedDefaultManagedRoot(target: PortableTarget, env: EnvSource, home: string): string {
  return resolve(defaultManagedRoot(target, env, home));
}

export function portableManagedRootMode(
  target: PortableTarget,
  managedRoot: string,
  env: EnvSource,
  home: string,
): ManagedRootMode {
  return resolve(managedRoot) === resolvedDefaultManagedRoot(target, env, home)
    ? "default"
    : "custom";
}

export function nativeRegistrationKinds(
  target: PortableTarget,
  managedRoot: string,
  env: EnvSource,
  home: string,
): readonly NativeRegistrationKind[] {
  if (target === "windows-x64") return ["windows-start-menu"];
  if (target === "linux-x64") return [];
  return portableManagedRootMode(target, managedRoot, env, home) === "default"
    ? ["macos-system-applications"]
    : [];
}

function registrationPlans(
  layout: PortableLayout,
  target: PortableTarget,
  managedRoot: string,
  env: EnvSource,
  home: string,
  options: PortableRegistrationOptions,
): readonly RegistrationPlan[] {
  return nativeRegistrationKinds(target, managedRoot, env, home).map((kind) =>
    kind === "windows-start-menu"
      ? {
          kind,
          path: windowsStartMenuRegistrationPath(env, home),
          artifact: {
            type: "windows-shortcut",
            targetPath: layout.primaryLauncherPath,
            workingDirectory: layout.installRoot,
            iconPath: layout.primaryLauncherPath,
          },
          env,
          securityLogSink: options.securityLogSink,
        }
      : {
          kind,
          path: resolvedDefaultManagedRoot(target, env, home),
          artifact: { type: "directory" },
          env,
          securityLogSink: options.securityLogSink,
        },
  );
}

function isUnsafeHardlink(path: string): boolean {
  try {
    return lstatSync(path).nlink > 1;
  } catch {
    return false;
  }
}

function assertNoSymlinkAncestor(path: string): void {
  let cursor = dirname(resolve(path));
  for (;;) {
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
      throw new Error(`portable registration refused symlinked ancestor at ${cursor}`);
    }
    const parent = dirname(cursor);
    if (parent === cursor) return;
    cursor = parent;
  }
}

function ensureTextFileArtifactSafe(
  path: string,
  artifact: TextFileRegistrationArtifact,
): "missing" | "managed" {
  const status = ensureRegularUnlinkedArtifact(path, WINDOWS_LAUNCHER_MAX_BYTES);
  if (status === "missing") return "missing";
  if (readFileSync(path, "utf8") !== artifact.expectedContent) {
    throw new Error(`portable registration refused unknown artifact at ${path}`);
  }
  return "managed";
}

function ensureRegularUnlinkedArtifact(path: string, maxBytes: number): "missing" | "managed" {
  assertNoSymlinkAncestor(path);
  if (!existsSync(path)) return "missing";
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    throw new Error(`portable registration refused symlink at ${path}`);
  }
  if (!stat.isFile()) {
    throw new Error(`portable registration refused unknown artifact at ${path}`);
  }
  if (stat.nlink > 1) {
    throw new Error(`portable registration refused hardlink at ${path}`);
  }
  if (stat.size <= 0 || stat.size > maxBytes) {
    throw new Error(`portable registration refused unknown artifact at ${path}`);
  }
  return "managed";
}

function ensureWindowsShortcutArtifactSafe(
  path: string,
  artifact: WindowsShortcutRegistrationArtifact,
  env: EnvSource,
  securityLogSink?: SecurityLogSink,
): "missing" | "managed" {
  const status = ensureRegularUnlinkedArtifact(path, WINDOWS_SHORTCUT_MAX_BYTES);
  if (status === "missing") return "missing";
  const shortcut = readWindowsShortcut(path, env, securityLogSink);
  if (shortcut === undefined || !windowsShortcutMatches(shortcut, artifact)) {
    throw new Error(`portable registration refused unknown artifact at ${path}`);
  }
  return "managed";
}

function ensureDirectoryArtifactSafe(path: string): "missing" | "managed" {
  assertNoSymlinkAncestor(path);
  if (!existsSync(path)) return "missing";
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    throw new Error(`portable registration refused symlink at ${path}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`portable registration refused unknown artifact at ${path}`);
  }
  return "managed";
}

function ensureRegistrationArtifactSafe(plan: RegistrationPlan): "missing" | "managed" {
  if (plan.artifact.type === "directory") return ensureDirectoryArtifactSafe(plan.path);
  if (plan.artifact.type === "windows-shortcut") {
    return ensureWindowsShortcutArtifactSafe(
      plan.path,
      plan.artifact,
      plan.env,
      plan.securityLogSink,
    );
  }
  return ensureTextFileArtifactSafe(plan.path, plan.artifact);
}

function writeTextFileArtifact(path: string, artifact: TextFileRegistrationArtifact): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  writeFileSync(path, artifact.expectedContent, {
    encoding: "utf8",
    mode: artifact.fileMode,
  });
  try {
    chmodSync(path, artifact.fileMode);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
}

function writeWindowsShortcutArtifact(
  path: string,
  artifact: WindowsShortcutRegistrationArtifact,
  env: EnvSource,
  securityLogSink?: SecurityLogSink,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  writeWindowsShortcutDefinition(path, artifact, env, SHORTCUT_FAILURE_PREFIX, {
    sink: securityLogSink,
  });
}

function writeRegistrationArtifact(plan: RegistrationPlan): void {
  if (plan.artifact.type === "directory") {
    // The directory registration artifact is the managed-root anchor itself: repairing a
    // missing registration recreates the anchor directory (contents are the setup flow's job).
    if (ensureRegistrationArtifactSafe(plan) === "missing") {
      mkdirSync(plan.path, { recursive: true, mode: 0o755 });
    }
    return;
  }
  const status = ensureRegistrationArtifactSafe(plan);
  if (status === "managed") return;
  if (plan.artifact.type === "windows-shortcut") {
    writeWindowsShortcutArtifact(plan.path, plan.artifact, plan.env, plan.securityLogSink);
  } else {
    writeTextFileArtifact(plan.path, plan.artifact);
  }
  ensureRegistrationArtifactSafe(plan);
}

const SHORTCUT_FAILURE_PREFIX = "portable registration shortcut command failed";

function readWindowsShortcut(
  path: string,
  env: EnvSource,
  securityLogSink?: SecurityLogSink,
): WindowsShortcutRegistrationArtifact | undefined {
  const definition = readWindowsShortcutDefinition(path, env, SHORTCUT_FAILURE_PREFIX, {
    sink: securityLogSink,
  });
  return definition === undefined ? undefined : { type: "windows-shortcut", ...definition };
}

function windowsShortcutMatches(
  actual: WindowsShortcutRegistrationArtifact,
  expected: WindowsShortcutRegistrationArtifact,
): boolean {
  return (
    equivalentWindowsShortcutPath(actual.targetPath, expected.targetPath) &&
    equivalentWindowsShortcutPath(actual.workingDirectory, expected.workingDirectory)
  );
}

function legacyWindowsParseOptions(
  layout: PortableLayout,
  env: EnvSource,
  options: PortableRegistrationOptions,
): WindowsLauncherParseOptions | undefined {
  if (!windowsLauncherNeedsPowerShell(layout.primaryLauncherPath)) return undefined;
  const trustedPowerShell = resolveWindowsPowerShell(env, options);
  return { resolveTrustedWindowsPowerShell: () => trustedPowerShell };
}

function removeManagedLegacyWindowsLauncher(
  path: string,
  executablePath: string,
  parseOptions: WindowsLauncherParseOptions | undefined,
  dryRun: boolean,
  io: CliIo,
): boolean {
  const status = ensureRegularUnlinkedArtifact(path, WINDOWS_LAUNCHER_MAX_BYTES);
  if (status === "missing") return false;
  const content = readFileSync(path, "utf8");
  if (
    !windowsLauncherContentMatches(content, { exe: executablePath, port: undefined }, parseOptions)
  ) {
    throw new Error(`portable registration refused unknown artifact at ${path}`);
  }
  if (dryRun) {
    io.out(`would-remove: ${path}\n`);
    return true;
  }
  unlinkSync(path);
  io.out(`removed: ${path}\n`);
  return true;
}

function removeLegacyWindowsRegistration(
  layout: PortableLayout,
  env: EnvSource,
  home: string,
  dryRun: boolean,
  io: CliIo,
  options: PortableRegistrationOptions,
): boolean {
  try {
    const parseOptions = legacyWindowsParseOptions(layout, env, options);
    return removeManagedLegacyWindowsLauncher(
      windowsLegacyStartMenuRegistrationPath(env, home),
      layout.primaryLauncherPath,
      parseOptions,
      dryRun,
      io,
    );
  } catch (error) {
    const systemFailure = emitCliWindowsSystemFailure(
      error,
      options.securityLogSink,
      "legacy-start-menu-cleanup",
    );
    const refusalReason = error instanceof Error ? error.message : "removal was refused";
    io.err(
      systemFailure
        ? "keiko portable: legacy Start Menu launcher was left in place because the trusted Windows launch helper is unavailable.\n"
        : `keiko portable: legacy Start Menu launcher was left in place: ${refusalReason}\n`,
    );
    return false;
  }
}

export function installNativeRegistration(
  layout: PortableLayout,
  target: PortableTarget,
  managedRoot: string,
  env: EnvSource,
  home: string,
  io: CliIo,
  options: PortableRegistrationOptions = {},
): void {
  for (const plan of registrationPlans(layout, target, managedRoot, env, home, options)) {
    writeRegistrationArtifact(plan);
    if (plan.artifact.type === "windows-shortcut") {
      // Migration from the pre-.lnk release: once the shortcut registration is verified, a
      // legacy `Keiko.bat` whose content exactly matches the managed launcher contract is
      // retired so users do not keep two Start Menu entries. Foreign or edited files are left
      // untouched (the removal path is content-verified and fails soft, reporting the refusal
      // through the installing CLI's own io).
      removeLegacyWindowsRegistration(layout, env, home, false, io, options);
    }
  }
}

function fileRegistrationStatus(plan: RegistrationPlan): "ok" | "missing" | "action-required" {
  try {
    return ensureRegistrationArtifactSafe(plan) === "managed" ? "ok" : "missing";
  } catch {
    return "action-required";
  }
}

export function portableRegistrationHealth(
  layout: PortableLayout,
  target: PortableTarget,
  managedRoot: string,
  env: EnvSource,
  home: string,
  options: PortableRegistrationOptions = {},
): {
  readonly ok: number;
  readonly missing: number;
  readonly actionRequired: number;
} {
  let ok = 0;
  let missing = 0;
  let actionRequired = 0;
  for (const plan of registrationPlans(layout, target, managedRoot, env, home, options)) {
    const status = fileRegistrationStatus(plan);
    if (status === "ok") ok += 1;
    else if (status === "missing") missing += 1;
    else actionRequired += 1;
  }
  return { ok, missing, actionRequired };
}

export function repairUserLocalRegistration(
  layout: PortableLayout,
  target: PortableTarget,
  managedRoot: string,
  env: EnvSource,
  home: string,
  io: CliIo,
  options: PortableRegistrationOptions = {},
): number {
  let repaired = 0;
  for (const plan of registrationPlans(layout, target, managedRoot, env, home, options)) {
    if (fileRegistrationStatus(plan) === "missing") {
      writeRegistrationArtifact(plan);
      repaired += 1;
    }
    // Same migration as setup: once the shortcut registration verifies, a legacy `Keiko.bat`
    // whose content exactly matches the managed launcher contract is retired — a repair that
    // recreates the `.lnk` must not leave the user with two Start Menu entries.
    if (plan.artifact.type === "windows-shortcut" && fileRegistrationStatus(plan) === "ok") {
      removeLegacyWindowsRegistration(layout, env, home, false, io, options);
    }
  }
  return repaired;
}

function removeVerifiedFileArtifact(plan: RegistrationPlan, dryRun: boolean, io: CliIo): boolean {
  if (plan.artifact.type === "directory") return false;
  const status = ensureRegistrationArtifactSafe(plan);
  if (status === "missing") return false;
  if (dryRun) {
    io.out(`would-remove: ${plan.path}\n`);
    return true;
  }
  unlinkSync(plan.path);
  io.out(`removed: ${plan.path}\n`);
  return true;
}

function topLevelUnknown(relPath: string): string {
  return `portable managed install contains unknown entry: ${relPath}`;
}

function normalizedRelativePath(root: string, absPath: string): string {
  return relative(root, absPath).replaceAll("\\", "/");
}

function pathMatchesRecursivePrefix(path: string, prefix: string): boolean {
  return path.startsWith(prefix);
}

function allowlistedDirectory(
  relPath: string,
  layout: PortableLayout,
  windowsGenerationRoots?: readonly string[],
): boolean {
  if (windowsGenerationRoots !== undefined) {
    return (
      relPath === ".portable" ||
      relPath === ".portable/generations" ||
      relPath === "support" ||
      windowsGenerationRoots.some(
        (generationRoot) =>
          relPath === generationRoot ||
          selectedWindowsGenerationDirectoryAllowed(relPath, generationRoot),
      )
    );
  }
  const rules = MANAGED_INSTALL_RULES[layout.rootKind];
  return (
    rules.exactFiles.some((path) => path.startsWith(`${relPath}/`)) ||
    rules.recursivePrefixes.some(
      (prefix) =>
        prefix === `${relPath}/` || prefix.startsWith(`${relPath}/`) || relPath.startsWith(prefix),
    )
  );
}

function allowlistedFile(
  relPath: string,
  layout: PortableLayout,
  windowsGenerationRoots?: readonly string[],
): boolean {
  if (windowsGenerationRoots !== undefined) {
    return windowsGenerationRoots.some((generationRoot) =>
      allowlistedSelectedWindowsGenerationFile(relPath, generationRoot),
    );
  }
  const rules = MANAGED_INSTALL_RULES[layout.rootKind];
  return (
    rules.exactFiles.includes(relPath) ||
    rules.recursivePrefixes.some((prefix) => pathMatchesRecursivePrefix(relPath, prefix))
  );
}

function allowlistedSelectedWindowsGenerationFile(
  relPath: string,
  generationRoot: string,
): boolean {
  if (WINDOWS_GENERATION_ROOT_FILES.has(relPath)) return true;
  if (!relPath.startsWith(`${generationRoot}/`)) return false;
  const selected = relPath.slice(generationRoot.length + 1);
  return (
    WINDOWS_GENERATION_PAYLOAD_EXACT_FILES.includes(selected) ||
    WINDOWS_GENERATION_PAYLOAD_PREFIXES.some((prefix) => selected.startsWith(prefix))
  );
}

function selectedWindowsGenerationDirectoryAllowed(
  relPath: string,
  generationRoot: string,
): boolean {
  if (!relPath.startsWith(`${generationRoot}/`)) return false;
  const selected = relPath.slice(generationRoot.length + 1);
  return (
    WINDOWS_GENERATION_PAYLOAD_EXACT_FILES.some((path) => path.startsWith(`${selected}/`)) ||
    WINDOWS_GENERATION_PAYLOAD_PREFIXES.some(
      (prefix) => prefix.startsWith(`${selected}/`) || selected.startsWith(prefix),
    )
  );
}

function selectedWindowsGenerationRoot(layout: PortableLayout): string | undefined {
  if (layout.rootKind !== "windows-root" || layout.resourceRoot === layout.installRoot) {
    return undefined;
  }
  const relativeRoot = normalizedRelativePath(layout.installRoot, layout.resourceRoot);
  return /^\.portable\/generations\/[a-f0-9]{64}$/u.test(relativeRoot) ? relativeRoot : undefined;
}

// The runtime files the selected payload's own record names and the app files its own package
// names, as paths below the install root. A first installation is a flat copy of the payload and an
// updated one a generation folder; both carry the record their staging wrote and the package npm
// packed, so neither needs a hand-kept list of these files (#4358).
interface InstalledRuntimeEntries {
  readonly files: ReadonlySet<string>;
  readonly prefixes: readonly string[];
}

function installedRuntimeEntries(layout: PortableLayout): InstalledRuntimeEntries {
  const base = normalizedRelativePath(layout.installRoot, layout.resourceRoot);
  const prefix = base === "" ? "" : `${base}/`;
  const runtime = portableRuntimeRecordEntries(layout.resourceRoot);
  const app = portableAppEntries(layout.resourceRoot);
  return {
    files: new Set([...runtime.files, ...app.files].map((file) => `${prefix}${file}`)),
    prefixes: [...runtime.prefixes, ...app.prefixes].map((folder) => `${prefix}${folder}`),
  };
}

function recordedRuntimeFile(relPath: string, runtime: InstalledRuntimeEntries): boolean {
  return (
    runtime.files.has(relPath) || runtime.prefixes.some((folder) => relPath.startsWith(folder))
  );
}

function recordedRuntimeDirectory(relPath: string, runtime: InstalledRuntimeEntries): boolean {
  const folder = `${relPath}/`;
  return (
    [...runtime.files].some((file) => file.startsWith(folder)) ||
    runtime.prefixes.some((root) => root.startsWith(folder) || folder.startsWith(root))
  );
}

interface ManagedScanRules {
  readonly layout: PortableLayout;
  readonly windowsGenerationRoots: readonly string[] | undefined;
  readonly runtime: InstalledRuntimeEntries;
}

function knownManagedDirectory(relPath: string, rules: ManagedScanRules): boolean {
  return (
    allowlistedDirectory(relPath, rules.layout, rules.windowsGenerationRoots) ||
    recordedRuntimeDirectory(relPath, rules.runtime)
  );
}

function knownManagedFile(relPath: string, rules: ManagedScanRules): boolean {
  return (
    allowlistedFile(relPath, rules.layout, rules.windowsGenerationRoots) ||
    recordedRuntimeFile(relPath, rules.runtime)
  );
}

function scanManagedTree(
  absPath: string,
  rules: ManagedScanRules,
  files: string[],
  directories: string[],
  issues: string[],
): void {
  const { layout } = rules;
  directories.push(absPath);
  for (const name of readdirSync(absPath)) {
    const entryPath = join(absPath, name);
    const stat = lstatSync(entryPath);
    if (stat.isSymbolicLink()) {
      issues.push(`portable managed install refused symlink at ${entryPath}`);
      continue;
    }
    const relPath = normalizedRelativePath(layout.installRoot, entryPath);
    if (stat.isDirectory()) {
      if (!knownManagedDirectory(relPath, rules)) {
        issues.push(topLevelUnknown(relPath));
        continue;
      }
      scanManagedTree(entryPath, rules, files, directories, issues);
      continue;
    }
    if (!stat.isFile()) {
      issues.push(`portable managed install refused unsupported filesystem entry at ${entryPath}`);
      continue;
    }
    if (isUnsafeHardlink(entryPath)) {
      issues.push(`portable managed install refused hardlink at ${entryPath}`);
      continue;
    }
    if (!knownManagedFile(relPath, rules)) {
      issues.push(topLevelUnknown(relPath));
      continue;
    }
    files.push(entryPath);
  }
}

function inspectPortableManagedInstallWithWindowsGenerationRoots(
  layout: PortableLayout,
  windowsGenerationRoots: readonly string[] | undefined,
): ManagedInstallScan {
  const files: string[] = [];
  const directories: string[] = [];
  const issues: string[] = [];
  if (
    layout.rootKind === "windows-root" &&
    layout.resourceRoot !== layout.installRoot &&
    selectedWindowsGenerationRoot(layout) === undefined
  ) {
    return {
      files,
      directories,
      issues: ["portable managed install refused malformed Windows generation layout"],
    };
  }
  const rules = { layout, windowsGenerationRoots, runtime: installedRuntimeEntries(layout) };
  scanManagedTree(layout.installRoot, rules, files, directories, issues);
  return { files, directories, issues };
}

export function inspectPortableManagedInstallWithAllowedWindowsGenerationRoots(
  layout: PortableLayout,
  allowedResourceRoots: readonly string[],
): ManagedInstallScan {
  return inspectPortableManagedInstallWithWindowsGenerationRoots(layout, allowedResourceRoots);
}

export function inspectPortableManagedInstall(layout: PortableLayout): ManagedInstallScan {
  const selectedGenerationRoot = selectedWindowsGenerationRoot(layout);
  return inspectPortableManagedInstallWithWindowsGenerationRoots(
    layout,
    selectedGenerationRoot === undefined ? undefined : [selectedGenerationRoot],
  );
}

export function portableManagedInstallHealth(layout: PortableLayout): {
  readonly issueCount: number;
} {
  return { issueCount: inspectPortableManagedInstall(layout).issues.length };
}

export function removePortableManagedInstall(
  layout: PortableLayout,
  io: CliIo,
  dryRun: boolean,
): void {
  const scan = inspectPortableManagedInstall(layout);
  if (scan.issues.length > 0) {
    throw new Error(scan.issues[0]);
  }
  for (const file of scan.files) {
    if (dryRun) {
      io.out(`would-remove: ${file}\n`);
      continue;
    }
    unlinkSync(file);
    io.out(`removed: ${file}\n`);
  }
  for (const directory of [...scan.directories].reverse()) {
    if (dryRun) {
      io.out(`would-remove: ${directory}\n`);
      continue;
    }
    rmdirSync(directory);
    io.out(`removed: ${directory}\n`);
  }
}

// A file or folder another program holds open cannot be removed on Windows, and the running
// program's own files are held by that very program (#4358). These codes name such a refusal; any
// other error is a real failure and stops the removal where it is.
const LOCKED_ENTRY_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

export interface ManagedRemovalOptions {
  /**
   * Leave the launcher and the setup manifest, which identify the installation to a second run,
   * to the caller: the removal reports them as remaining without touching them.
   */
  readonly deferIdentity: boolean;
  readonly unlink?: ((path: string) => void) | undefined;
  readonly rmdir?: ((path: string) => void) | undefined;
}

export interface ManagedRemovalOutcome {
  readonly removedCount: number;
  /** Files that could not be removed or were deferred, in removal order. */
  readonly residueFiles: readonly string[];
  /** The part of `residueFiles` that identifies the installation; always the last entries. */
  readonly identityResidue: readonly string[];
  /** Folders still holding something, deepest first. */
  readonly residueDirectories: readonly string[];
}

// The files a second run needs to find and judge an interrupted removal go last: the record that
// names the runtime files and the package.json that names the app files (inspection reads both),
// then the launcher the registration binds and the setup manifest that identifies the installation.
function identityLast(
  layout: PortableLayout,
  files: readonly string[],
): { readonly payload: readonly string[]; readonly identity: readonly string[] } {
  const identityPaths = [
    join(layout.resourceRoot, ...RUNTIME_ACTIVATION_RECORD_PATH.split("/")),
    layout.packageJsonPath,
    layout.primaryLauncherPath,
    layout.setupManifestPath,
  ];
  return {
    payload: files.filter((file) => !identityPaths.includes(file)),
    identity: identityPaths.filter((path) => files.includes(path)),
  };
}

// What `keiko uninstall` needs to run once more from this copy: the Node runtime, the CLI entry and the
// packages it loads. These go after every other payload file, and before only the identity files, so
// that a removal that is interrupted (a logoff, a restart) leaves a copy whose own command still runs
// and finishes the removal, as long as only the other files were gone.
//
// The set is `app/dist` (the CLI and the workspace packages it imports), `app/node_modules` (their
// dependencies, native add-ons that sit there included) and `runtime/node` (the Node binary). The
// version `uninstall` reads from `app/package.json` is an identity file and goes after this set, and
// the registration, journal and state files it reads go last. It does not load `runtime/native`
// (helpers, vector add-on, search tool), `runtime/sidecars`, `runtime/licenses`, the package's
// notices, `release-impact.catalog.json` or `scripts/`: those go earlier. The classification of the
// real package and runtime payload is pinned in portable-maintenance.app-payload.test.ts; the
// completeness of the closure itself is measured on Windows.
function splitRunSet(
  layout: PortableLayout,
  payload: readonly string[],
): { readonly rest: readonly string[]; readonly runSet: readonly string[] } {
  const prefixes = [
    join(layout.resourceRoot, "app", "dist"),
    join(layout.resourceRoot, "app", "node_modules"),
    join(layout.resourceRoot, "runtime", "node"),
  ].map((path) => `${path}${sep}`);
  const inRunSet = (file: string): boolean => prefixes.some((prefix) => file.startsWith(prefix));
  return {
    rest: payload.filter((file) => !inRunSet(file)),
    runSet: payload.filter(inRunSet),
  };
}

function removeEntryTolerant(path: string, remove: (path: string) => void): "removed" | "locked" {
  try {
    remove(path);
    return "removed";
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return "removed";
    if (code !== undefined && LOCKED_ENTRY_CODES.has(code)) return "locked";
    throw error;
  }
}

interface FileRemovalState {
  removedCount: number;
  readonly residueFiles: string[];
  readonly identityResidue: string[];
}

// Removes `paths` in order; what cannot be removed joins the residue.
function removeFilesTolerant(
  paths: readonly string[],
  state: FileRemovalState,
  io: CliIo,
  unlink: (path: string) => void,
): void {
  for (const file of paths) {
    if (removeEntryTolerant(file, unlink) === "removed") {
      state.removedCount += 1;
      io.out(`removed: ${file}\n`);
    } else state.residueFiles.push(file);
  }
}

function removeFilesInOrder(
  layout: PortableLayout,
  files: readonly string[],
  io: CliIo,
  options: ManagedRemovalOptions,
): FileRemovalState {
  const unlink = options.unlink ?? unlinkSync;
  const { payload, identity } = identityLast(layout, files);
  const { rest, runSet } = splitRunSet(layout, payload);
  const state: FileRemovalState = { removedCount: 0, residueFiles: [], identityResidue: [] };
  removeFilesTolerant(rest, state, io, unlink);
  // The run set and then the identity files are touched only when nothing before them is left: a
  // second run needs them to find the installation, and the run set to run at all. A caller that
  // hands the rest to a helper takes both over, in this order.
  const keepIdentity = (): void => {
    state.residueFiles.push(...identity);
    state.identityResidue.push(...identity);
  };
  if (options.deferIdentity || state.residueFiles.length > 0) {
    state.residueFiles.push(...runSet);
    keepIdentity();
    return state;
  }
  removeFilesTolerant(runSet, state, io, unlink);
  if (state.residueFiles.length > 0) {
    keepIdentity();
    return state;
  }
  removeFilesTolerant(identity, state, io, unlink);
  state.identityResidue.push(...state.residueFiles);
  return state;
}

/**
 * Removes a managed installation file by file and keeps going past an entry that cannot be removed,
 * instead of stopping at the first refusal and leaving the rest to chance. The caller learns exactly
 * what remains. Only entries the inspection accepted are touched, so a foreign file is never
 * removed; a folder that still holds one stays.
 */
export function removePortableManagedInstallTolerant(
  layout: PortableLayout,
  io: CliIo,
  options: ManagedRemovalOptions,
): ManagedRemovalOutcome {
  if (!existsSync(layout.installRoot)) {
    return { removedCount: 0, residueFiles: [], identityResidue: [], residueDirectories: [] };
  }
  const scan = inspectPortableManagedInstall(layout);
  if (scan.issues.length > 0) throw new Error(scan.issues[0]);
  const rmdir = options.rmdir ?? rmdirSync;
  const { removedCount, residueFiles, identityResidue } = removeFilesInOrder(
    layout,
    scan.files,
    io,
    options,
  );
  const residueDirectories: string[] = [];
  for (const directory of [...scan.directories].reverse()) {
    const holdsResidue = [...residueFiles, ...residueDirectories].some((entry) =>
      entry.startsWith(`${directory}${sep}`),
    );
    if (!holdsResidue && removeEntryTolerant(directory, rmdir) === "removed") {
      io.out(`removed: ${directory}\n`);
    } else residueDirectories.push(directory);
  }
  return { removedCount, residueFiles, identityResidue, residueDirectories };
}

export function removePortableRegistrationArtifacts({
  layout,
  target,
  managedRoot,
  env,
  home,
  dryRun,
  io,
  options = {},
}: PortableRegistrationRemovalInput): number {
  let removed = 0;
  for (const plan of registrationPlans(layout, target, managedRoot, env, home, options)) {
    removed += removeVerifiedFileArtifact(plan, dryRun, io) ? 1 : 0;
  }
  if (target === "windows-x64") {
    removed += removeLegacyWindowsRegistration(layout, env, home, dryRun, io, options) ? 1 : 0;
  }
  return removed;
}

function emptyTreeDirectories(root: string, directories: string[]): void {
  directories.push(root);
  for (const name of readdirSync(root)) {
    const entry = join(root, name);
    const stat = lstatSync(entry);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(topLevelUnknown(normalizedRelativePath(directories[0] ?? root, entry)));
    }
    emptyTreeDirectories(entry, directories);
  }
}

/**
 * Removes what is left of an installation that an interrupted removal reduced to folders: the
 * folders, deepest first, each without its content. It holds no file; any entry that is not a
 * folder is a foreign one and refuses the whole removal, so nothing is deleted through it. A folder
 * another program holds open stays and is reported, as in the file-by-file removal.
 */
export function removeEmptyInstallTree(
  root: string,
  io: CliIo,
  rmdir: (path: string) => void = rmdirSync,
): ManagedRemovalOutcome {
  if (!existsSync(root)) {
    return { removedCount: 0, residueFiles: [], identityResidue: [], residueDirectories: [] };
  }
  const directories: string[] = [];
  emptyTreeDirectories(root, directories);
  const residueDirectories: string[] = [];
  let removedCount = 0;
  for (const directory of [...directories].reverse()) {
    const holdsResidue = residueDirectories.some((entry) => entry.startsWith(`${directory}${sep}`));
    if (!holdsResidue && removeEntryTolerant(directory, rmdir) === "removed") {
      removedCount += 1;
      io.out(`removed: ${directory}\n`);
    } else residueDirectories.push(directory);
  }
  return { removedCount, residueFiles: [], identityResidue: [], residueDirectories };
}

const WOULD_REMOVE_PREFIX = "would-remove: ";

/**
 * The registration artifacts (the Windows Start-menu entry and its legacy launcher) a removal would
 * delete, each already verified as Keiko's own by the same checks the removal runs. Nothing is
 * deleted; a caller that hands the deletion to a helper learns the exact paths through this.
 */
export function portableRegistrationArtifactPaths(
  input: Omit<PortableRegistrationRemovalInput, "dryRun" | "io">,
): readonly string[] {
  const paths: string[] = [];
  removePortableRegistrationArtifacts({
    ...input,
    dryRun: true,
    io: {
      out: (text: string): void => {
        for (const line of text.split("\n")) {
          if (line.startsWith(WOULD_REMOVE_PREFIX))
            paths.push(line.slice(WOULD_REMOVE_PREFIX.length));
        }
      },
      err: (_text: string): void => undefined,
    },
  });
  return paths;
}
