import { homedir } from "node:os";
import type { OutboundHttpEgressConfig } from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  mergedNpmConfig,
  PUBLIC_NPM_REGISTRY,
  resolveNpmPackageSource,
  type NpmPackageSource,
} from "./repository-relay/npmPackageSource.js";
import {
  npmUserConfigPath,
  readNpmConfigFiles,
  readPackageSourceFile,
  type PackageSourceEnv,
  type PackageSourceFileReader,
  type PackageSourceLocation,
} from "./repository-relay/packageSourceFiles.js";
import type { RepositoryCredential } from "./repository-relay/repositoryRelayTargets.js";

/** The verifier's registry decision, as `@oscharko-dev/keiko-verification` takes it. */
export type DependencyRegistryResolution =
  | {
      readonly url: string;
      readonly credential?: RepositoryCredential;
      readonly upstreamProxy?: string;
    }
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

/** The merged npm configuration, or undefined when one of its files exists but was refused. */
function mergedNpmText(
  env: PackageSourceEnv,
  options: UpdatePackageSourceOptions,
): string | undefined {
  const files = readNpmConfigFiles(
    packageSourceLocation(env, options),
    options.read ?? readPackageSourceFile,
  );
  return files.refused > 0 ? undefined : mergedNpmConfig(files, env);
}

// A configuration file that exists but could not be read may name the registry: its source is
// refused, never replaced by the public registry.
const REFUSED_CONFIG: NpmPackageSource = { status: "refused", refusals: { "document-refused": 1 } };

/** The npm registry and credential the update check reads Keiko's latest version from. */
export function updateNpmPackageSource(
  env: PackageSourceEnv,
  options: UpdatePackageSourceOptions = {},
): NpmPackageSource {
  const text = mergedNpmText(env, options);
  return text === undefined ? REFUSED_CONFIG : resolveNpmPackageSource(text, env);
}

/** The npm registry an unscoped package comes from under the person's configuration. */
export function defaultNpmPackageSource(
  env: PackageSourceEnv,
  options: UpdatePackageSourceOptions = {},
): NpmPackageSource {
  const text = mergedNpmText(env, options);
  return text === undefined ? REFUSED_CONFIG : resolveNpmPackageSource(text, env, { scope: null });
}

function hostMatchesNoProxy(host: string, noProxy: readonly string[] | undefined): boolean {
  return (noProxy ?? []).some((raw) => {
    const rule = raw.trim().toLowerCase().replace(/:\d+$/u, "");
    if (rule === "*") return true;
    const suffix = rule.replace(/^\*?\./u, "");
    return suffix !== "" && (host === suffix || host.endsWith(`.${suffix}`));
  });
}

/**
 * The registry the verifier's dependency install reads from (#4877): the default registry of the
 * person's npm configuration with its host-side credential, reached through Keiko's forward proxy
 * unless `NO_PROXY` exempts its host. A configured registry the install cannot use (its URL or
 * credential refused) is `unusable`, never replaced by the public one. Undefined is npm's public
 * registry.
 */
export function verifierDependencyRegistry(
  env: PackageSourceEnv,
  egress: OutboundHttpEgressConfig | undefined,
  options: UpdatePackageSourceOptions = {},
): DependencyRegistryResolution | undefined {
  const source = defaultNpmPackageSource(env, options);
  if (source.status === "refused") return "unusable";
  const url = new URL(source.registryUrl);
  const upstreamProxy = registryUpstreamProxy(url, egress);
  if (source.status === "default" && upstreamProxy === undefined) return undefined;
  const credential = source.status === "configured" ? source.credential : undefined;
  if (credentialInClearThroughProxy(url, credential, upstreamProxy)) return "unusable";
  return {
    url: source.registryUrl,
    ...(credential === undefined ? {} : { credential }),
    ...(upstreamProxy === undefined ? {} : { upstreamProxy }),
  };
}

/**
 * A plain-http registry's credential would cross the forward proxy in clear text; Keiko's gateway
 * refuses credential headers to a plaintext target through a proxy, and so does the install.
 */
function credentialInClearThroughProxy(
  registry: URL,
  credential: RepositoryCredential | undefined,
  upstreamProxy: string | undefined,
): boolean {
  return registry.protocol === "http:" && credential !== undefined && upstreamProxy !== undefined;
}

/** Keiko's `http://` forward proxy for the registry's host, unless `NO_PROXY` exempts it. */
function registryUpstreamProxy(
  registry: URL,
  egress: OutboundHttpEgressConfig | undefined,
): string | undefined {
  const proxy = egress?.httpsProxy ?? egress?.httpProxy;
  if (proxy === undefined || new URL(proxy).protocol !== "http:") return undefined;
  return hostMatchesNoProxy(registry.hostname.toLowerCase(), egress?.noProxy) ? undefined : proxy;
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

const NPM_REGISTRY_ENV = /^npm_config_(?:registry|@[a-z0-9][\w.-]*:registry)$/iu;

/**
 * The environment the in-app `npm install --global` runs with (#4877). The command runs with an
 * empty private home, so without this npm saw neither the person's user configuration (its registry,
 * scope registries and their tokens) nor Keiko's proxy and certificate authority, and went to the
 * public registry. The update is Keiko's own fixed command (`--ignore-scripts`, no workspace input),
 * so its npm reads the same configuration the person's own `npm install -g` reads: the user config
 * by path (npm finds its global config from its own prefix), the `npm_config_*` registry names of
 * Keiko's environment, Keiko's proxy settings and its certificate authority, plus the operating
 * system's trust store, which Keiko's own egress trusts as well.
 */
export function updateCommandEnvironment(
  env: PackageSourceEnv,
  egress: OutboundHttpEgressConfig | undefined,
  options: UpdatePackageSourceOptions = {},
): Readonly<Record<string, string>> {
  return {
    npm_config_userconfig: npmUserConfigPath(packageSourceLocation(env, options)),
    NODE_USE_SYSTEM_CA: "1",
    ...npmRegistryEnvironment(env),
    ...npmProxyEnvironment(egress),
    ...extraCaEnvironment(env, egress),
  };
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

function extraCaEnvironment(
  env: PackageSourceEnv,
  egress: OutboundHttpEgressConfig | undefined,
): Record<string, string> {
  const ca = egress?.caBundlePath ?? env.NODE_EXTRA_CA_CERTS;
  return ca === undefined || ca.trim() === "" ? {} : { NODE_EXTRA_CA_CERTS: ca };
}
