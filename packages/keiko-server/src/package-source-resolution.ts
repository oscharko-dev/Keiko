import { homedir } from "node:os";
import { CommandDeniedError } from "@oscharko-dev/keiko-security/errors/tools";
import type { OutboundHttpEgressConfig } from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  mergedNpmConfig,
  PUBLIC_NPM_REGISTRY,
  resolveNpmPackageSource,
  type NpmPackageSource,
} from "./repository-relay/npmPackageSource.js";
import {
  type NpmConfigFiles,
  readNpmConfigFiles,
  readPackageSourceFile,
  type PackageSourceEnv,
  type PackageSourceFileReader,
  type PackageSourceLocation,
  readPythonConfigFiles,
} from "./repository-relay/packageSourceFiles.js";
import {
  npmTrustEnvironment,
  type PythonPackageSource,
  type ScopedDependencyRegistry,
} from "@oscharko-dev/keiko-verification";
import {
  resolvePythonIndexes,
  type PythonIndex,
  type PythonToolIndexes,
} from "./repository-relay/pythonPackageSources.js";
import { npmEveryAuthorityFile, npmExtraCaFile, npmNamesAuthorities } from "./npm-extra-ca.js";
import {
  npmScopeRegistries,
  registryRouteResolution,
  type RegistryRouteResolution,
} from "./npm-scope-registries.js";
import {
  namesUnknownNpmScope,
  npmConfigValue,
} from "./repository-relay/npmRepositoryCredentials.js";
import type { RepositoryCredential } from "./repository-relay/repositoryRelayTargets.js";

/** The verifier's registry decision, as `@oscharko-dev/keiko-verification` takes it. */
export type DependencyRegistryResolution =
  | (RegistryRouteResolution & {
      readonly extraCaFile?: string;
      readonly scopes?: readonly ScopedDependencyRegistry[];
    })
  | "unusable";

/**
 * The one place Keiko decides where its own package reads and installs go (#4877). Every consumer
 * reads its source from here: the update check (Keiko's scope), the in-app update (npm's own
 * configuration and Keiko's egress), the verifier's dependency install (the default registry) and,
 * through the repository relay's resolution, a native coding run's npm, Maven and Python indexes.
 * The answer is the registry the person's own tool would use, never a hardcoded public origin when
 * a different one is configured.
 */

export interface UpdatePackageSourceOptions {
  /** The person's real home; the process owner's when absent. */
  readonly realHome?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly execPath?: string | undefined;
  readonly read?: PackageSourceFileReader | undefined;
}

function packageSourceLocation(
  env: PackageSourceEnv,
  options: UpdatePackageSourceOptions,
): PackageSourceLocation {
  return {
    realHome: options.realHome ?? homedir(),
    env,
    platform: options.platform ?? process.platform,
    execPath: options.execPath ?? process.execPath,
  };
}

function npmFiles(env: PackageSourceEnv, options: UpdatePackageSourceOptions): NpmConfigFiles {
  return readNpmConfigFiles(
    packageSourceLocation(env, options),
    options.read ?? readPackageSourceFile,
  );
}

/** The merged npm configuration, or undefined when one of its files exists but was refused. */
function mergedNpmText(env: PackageSourceEnv, files: NpmConfigFiles): string | undefined {
  return files.refused > 0 ? undefined : mergedNpmConfig(files, env);
}

// A configuration file that exists but could not be read may name the registry: its source is
// refused, never replaced by the public registry.
const REFUSED_CONFIG: NpmPackageSource = { status: "refused", refusals: { "document-refused": 1 } };

const NPM_AUTH_ACTION =
  "The npm settings for this registry use an environment variable. Update Keiko with your package manager in a terminal configured for that registry, then restart Keiko.";

export class NpmUpdateAuthDeniedError extends CommandDeniedError {
  constructor() {
    super(NPM_AUTH_ACTION, "npm");
  }
}

/** The npm registry and credential the update check reads Keiko's latest version from. */
export function updateNpmPackageSource(
  env: PackageSourceEnv,
  options: UpdatePackageSourceOptions = {},
): NpmPackageSource & { readonly manualUpdateReason?: string } {
  return updateSourceFromFiles(env, npmFiles(env, options));
}

function updateSourceFromFiles(
  env: PackageSourceEnv,
  files: NpmConfigFiles,
): NpmPackageSource & { readonly manualUpdateReason?: string } {
  const text = mergedNpmText(env, files);
  if (text === undefined) return REFUSED_CONFIG;
  const source = keikoScopeSource(text, env);
  return sourceNeedsEnvironment(text, env)
    ? { ...source, manualUpdateReason: NPM_AUTH_ACTION }
    : source;
}

// The host can authenticate one registry request. Giving npm the variables would make them
// available for interpolation in every config entry, including unrelated registries. So a source
// that is another one without them, in its registry, its scope or its login, is not npm's own. The
// install asks two registries: the one of Keiko's scope and the default one, where the packages
// Keiko depends on come from. The public registry is named here, so that its login is read as well.
function sourceNeedsEnvironment(text: string, env: PackageSourceEnv): boolean {
  const explicit = `registry=${PUBLIC_NPM_REGISTRY}\n${text}`;
  const named = npmRegistryEnvironment(env);
  return [keikoScopeSource, defaultScopeSource].some((resolve) => {
    const alone = resolve(explicit, named);
    return (
      namesMissingVariable(alone) ||
      JSON.stringify(alone) !== JSON.stringify(resolve(explicit, env))
    );
  });
}

function namesMissingVariable(source: NpmPackageSource): boolean {
  if (source.status !== "refused") return false;
  const { refusals } = source;
  return [
    refusals["env-unavailable"],
    refusals["interpolation-unsupported"],
    refusals["url-interpolated"],
  ].some((count) => (count ?? 0) > 0);
}

// npm reads a scope without a registry of its own from the default one, `scope` setting included.
function keikoScopeSource(text: string, env: PackageSourceEnv): NpmPackageSource {
  const source = resolveNpmPackageSource(text, env);
  const scoped = source.status === "configured" && source.via === "scoped";
  const defaultScope = npmDefaultScope(text, env);
  if (scoped || defaultScope === null || source.status === "refused") return source;
  return resolveNpmPackageSource(text, env, { scope: defaultScope });
}

// The default registry: the one any unscoped package comes from. When the configuration names a scope
// that cannot be told, nothing says which packages must not come from there.
function verifierSource(text: string, env: PackageSourceEnv): NpmPackageSource {
  return namesUnknownNpmScope(text, env) ? REFUSED_CONFIG : defaultScopeSource(text, env);
}

function defaultScopeSource(text: string, env: PackageSourceEnv): NpmPackageSource {
  return resolveNpmPackageSource(text, env, { scope: npmDefaultScope(text, env) });
}

// npm's `scope` setting: an unscoped package then comes from that scope's registry, if it has one.
function npmDefaultScope(text: string, env: PackageSourceEnv): string | null {
  const scope = npmConfigValue(text, env, "scope");
  if (scope === undefined) return null;
  return scope.startsWith("@") ? scope : `@${scope}`;
}

/**
 * How a Python check's fetch reaches its packages (#4931): pip's default index of the person's
 * configuration with its login, Keiko's proxy, and every certificate file pip, the administrator and
 * the environment name, joined as they are for npm. A certificate is still verified, never skipped.
 */
export function verifierPythonSource(
  env: PackageSourceEnv,
  egress: OutboundHttpEgressConfig | undefined,
  options: UpdatePackageSourceOptions = {},
): PythonPackageSource {
  const files = readPythonConfigFiles(
    packageSourceLocation(env, options),
    options.read ?? readPackageSourceFile,
  );
  const extraCaFile = npmExtraCaFile(env, egress, {
    ...options,
    certificateFile: pipCertificate(files.pip, env),
  });
  return {
    ...pythonIndexes(resolvePythonIndexes(files, env).pip),
    ...(extraCaFile === undefined ? {} : { extraCaFile }),
    proxyEnv: pythonProxyEnvironment(egress),
  };
}

// pip takes a login in the URL only; a bare token has no user name to carry it.
function pipIndexUrl({ url: address, credential }: PythonIndex): string | undefined {
  if (credential === undefined) return address;
  if (credential.kind !== "basic") return undefined;
  const url = new URL(address);
  url.username = encodeURIComponent(credential.username);
  url.password = encodeURIComponent(credential.password);
  return url.toString();
}

/**
 * pip's indexes as the person's own pip asks them: the default one and every further one. A further
 * one that cannot be handed over stops the fetch, because a private name would then be looked up
 * elsewhere, where anyone may have published a package under it. uv's `explicit` indexes are only
 * asked for packages that name them, so pip never sees them.
 */
function pythonIndexes(pip: PythonToolIndexes): {
  readonly indexUrl?: string;
  readonly extraIndexUrls?: readonly string[];
} {
  if (pip.defaultUnusable === true || pip.extraUnusable === true) return { indexUrl: "unusable" };
  const indexUrl = pip.index === undefined ? undefined : pipIndexUrl(pip.index);
  const extras = pip.extras.filter((extra) => extra.explicit !== true).map(pipIndexUrl);
  const carried = extras.filter((url) => url !== undefined);
  if ((pip.index !== undefined && indexUrl === undefined) || carried.length < extras.length)
    return { indexUrl: "unusable" };
  return {
    ...(indexUrl === undefined ? {} : { indexUrl }),
    ...(carried.length === 0 ? {} : { extraIndexUrls: carried }),
  };
}

// The value of a `cert = <file>` line, when it names a file.
function pipCertificateSetting(line: string): string | undefined {
  const setting = /^\s*cert\s*[=:](.*)$/u.exec(line)?.[1]?.trim();
  return setting === "" ? undefined : setting;
}

// pip's own `cert` setting, which the fetch's pip does not read for itself. The last file wins, as
// in pip, and the variable wins over every file.
function pipCertificate(files: readonly string[], env: PackageSourceEnv): string | undefined {
  if (env.PIP_CERT !== undefined && env.PIP_CERT !== "") return env.PIP_CERT;
  const settings = files.flatMap((text) => text.split(/\r?\n/u));
  let certificate: string | undefined;
  for (const line of settings) certificate = pipCertificateSetting(line) ?? certificate;
  return certificate;
}

function pythonProxyEnvironment(
  egress: OutboundHttpEgressConfig | undefined,
): Readonly<Record<string, string>> {
  const noProxy = egress?.noProxy;
  const httpsProxy = egress?.httpsProxy ?? egress?.httpProxy;
  return {
    // pip picks its proxy by the URL's scheme: an https index must not go around an http-only one.
    ...(httpsProxy === undefined ? {} : { HTTPS_PROXY: httpsProxy }),
    ...(egress?.httpProxy === undefined ? {} : { HTTP_PROXY: egress.httpProxy }),
    ...(noProxy === undefined ? {} : { NO_PROXY: noProxy.join(",") }),
  };
}

/**
 * The registry the verifier's dependency install reads from (#4877): the default registry of the
 * person's npm configuration with its host-side credential, reached through Keiko's forward proxy
 * unless `NO_PROXY` exempts its host. A configured registry the install cannot use (its URL or
 * credential refused) is `unusable`, never replaced by the public one. A scope's own registry is
 * read the same way (#4885). Undefined is npm's public registry alone.
 */
export function verifierDependencyRegistry(
  env: PackageSourceEnv,
  egress: OutboundHttpEgressConfig | undefined,
  options: UpdatePackageSourceOptions = {},
): DependencyRegistryResolution | undefined {
  const text = mergedNpmText(env, npmFiles(env, options));
  if (text === undefined) return "unusable";
  const source = verifierSource(text, env);
  if (source.status === "refused") return "unusable";
  const credential = source.status === "configured" ? source.credential : undefined;
  const route = registryRouteResolution(source.registryUrl, credential, egress);
  if (route === undefined) return "unusable";
  // npm's own user configuration is replaced for this install, so its `cafile` is carried over.
  const extraCaFile = npmExtraCaFile(env, egress, { ...options, npmConfig: text });
  const scopes = npmScopeRegistries(text, env, egress);
  const registry = {
    ...route,
    ...(extraCaFile === undefined ? {} : { extraCaFile }),
    ...(scopes.length === 0 ? {} : { scopes }),
  };
  return source.status === "default" && Object.keys(registry).length === 1 ? undefined : registry;
}

/**
 * Keiko's egress for an update read. Behind a forward proxy a host name is sent only once its
 * address is vetted: Keiko resolves and checks it and pins the proxy's tunnel to that address, as
 * the repository relay does, unless the administrator acknowledged that the proxy applies the
 * address policy itself, in which case the proxy keeps the host name. Without that pin every update
 * read behind a proxy was refused as an undelegated host name (#4877).
 */
export function updateEgress(
  egress: OutboundHttpEgressConfig | undefined,
): OutboundHttpEgressConfig {
  return {
    ...egress,
    pinProxiedConnectTarget: egress?.acknowledgeProxiedHostnamePolicy !== true,
  };
}

/**
 * The egress for a read from a registry the person or administrator configured: an internal
 * artifact gateway is a private-network address by its nature, so that class is admitted for it,
 * as it is for a repository relay target (ADR-0184 D2). The public default keeps Keiko's policy.
 */
export function registryEgress(
  egress: OutboundHttpEgressConfig | undefined,
  source: NpmPackageSource,
): OutboundHttpEgressConfig {
  const configured = source.status === "configured" && source.registryUrl !== PUBLIC_NPM_REGISTRY;
  return { ...updateEgress(egress), ...(configured ? { allowPrivateNetwork: true } : {}) };
}

/** The `Authorization` header a registry credential is sent as; nothing for an anonymous registry. */
export function registryAuthorization(
  credential: RepositoryCredential | undefined,
): Record<string, string> {
  if (credential === undefined) return {};
  if (credential.kind === "bearer") return { Authorization: `Bearer ${credential.token}` };
  const pair = Buffer.from(`${credential.username}:${credential.password}`, "utf8");
  return { Authorization: `Basic ${pair.toString("base64")}` };
}

const NPM_REGISTRY_ENV = /^npm_config_(?:registry|@.+:registry)$/iu;

/**
 * The environment the in-app `npm install --global` runs with (#4877). The command runs with an
 * empty private home, so without this npm saw neither the person's user configuration (its registry,
 * scope registries and their tokens) nor Keiko's proxy and certificate authority, and went to the
 * public registry. The update is Keiko's own fixed command (`--ignore-scripts`, no workspace input),
 * so its npm reads the same configuration the person's own `npm install -g` reads: the user config
 * and global config by the same paths used at preflight, the `npm_config_*` registry names of
 * Keiko's environment, Keiko's proxy settings and its certificate authority, plus the operating
 * system's trust store, which Keiko's own egress trusts as well.
 */
export function updateCommandEnvironment(
  env: PackageSourceEnv,
  egress: OutboundHttpEgressConfig | undefined,
  options: UpdatePackageSourceOptions = {},
): Readonly<Record<string, string>> {
  // Recheck the candidate and pin the paths from that same read for the private install.
  const files = npmFiles(env, options);
  const source = updateSourceFromFiles(env, files);
  if (source.manualUpdateReason !== undefined) throw new NpmUpdateAuthDeniedError();
  if (
    files.userPath === undefined ||
    files.globalPath === undefined ||
    source.status === "refused"
  ) {
    throw new CommandDeniedError("The npm configuration cannot be resolved safely.", "npm");
  }
  const npmConfig = mergedNpmConfig(files, env);
  const extraCaFile = npmExtraCaFile(env, egress, { ...options, npmConfig });
  return {
    npm_config_userconfig: files.userPath,
    npm_config_globalconfig: files.globalPath,
    ...npmRegistryEnvironment(env),
    ...npmProxyEnvironment(egress),
    ...npmTrustEnvironment(extraCaFile),
    ...npmCafileEnvironment(npmConfig, env, extraCaFile),
  };
}

// npm trusts a `cafile` of its own instead of every other authority, Node's included, so a company
// proxy's would no longer count. The file's authorities are in Keiko's extra file already, and npm
// gets a file name that does not exist, which it passes over. A `ca` of its own cannot be unset from
// here (npm reads `null` as a certificate), but a `cafile` wins over it: one with every authority.
function npmCafileEnvironment(
  npmConfig: string,
  env: PackageSourceEnv,
  extraCaFile: string | undefined,
): Record<string, string> {
  if (npmNamesAuthorities(npmConfig, env)) {
    const everyAuthority = npmEveryAuthorityFile(env, extraCaFile);
    if (everyAuthority !== undefined) return { npm_config_cafile: everyAuthority };
  }
  return npmConfigValue(npmConfig, env, "cafile") === undefined
    ? {}
    : { npm_config_cafile: "null" };
}

function npmRegistryEnvironment(env: PackageSourceEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    const trimmed = value?.trim() ?? "";
    if (trimmed !== "" && NPM_REGISTRY_ENV.test(name)) out[name] = trimmed;
  }
  return out;
}

function npmProxyEnvironment(egress: OutboundHttpEgressConfig | undefined): Record<string, string> {
  const noProxy = egress?.noProxy ?? [];
  return {
    ...(egress?.httpsProxy === undefined ? {} : { npm_config_https_proxy: egress.httpsProxy }),
    ...(egress?.httpProxy === undefined ? {} : { npm_config_proxy: egress.httpProxy }),
    ...(noProxy.length === 0 ? {} : { npm_config_noproxy: noProxy.join(",") }),
  };
}
