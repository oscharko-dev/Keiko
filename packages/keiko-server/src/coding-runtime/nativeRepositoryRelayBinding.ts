import {
  everyMavenRepositoryElement,
  normalizedMavenRepositoryUrl,
  resolveMavenRepositories,
} from "../repository-relay/mavenRepositoryCredentials.js";
import { resolveNpmRegistries } from "../repository-relay/npmRepositoryCredentials.js";
import type {
  PythonIndex,
  PythonIndexResolution,
  PythonToolIndexes,
} from "../repository-relay/pythonPackageSources.js";
import {
  repositoryRelayBaseUrl,
  type RepositoryCredentialRelay,
} from "../repository-relay/repositoryCredentialRelay.js";
import { decodeXmlText, parseXmlElements } from "../repository-relay/repositoryRelayXml.js";
import {
  REPOSITORY_REFUSAL_REASONS,
  type RepositoryResolution,
  type ResolvedRepository,
} from "../repository-relay/repositoryRelayTargets.js";

// A native run builds with Maven or npm against the person's internal repository (#4522). The
// person's credential for it lives in a file the run never reads, so Keiko binds the repository to
// its credential relay instead: the build settings of the run name the relay's loopback address and
// carry a capability for this run and this repository, and the relay adds the credential outside the
// run. Everything here runs on the host, before the run starts; the resolved credential is only
// ever handed to the relay and is never written to a file of the run.

/** The user name every relayed Maven repository is given; the password is the run's capability. */
export const RELAY_MAVEN_USERNAME = "keiko-relay";

/** Why a repository was left out of the binding: a resolution refusal, or one of the binding's own. */
export const NATIVE_RELAY_REFUSAL_REASONS = [
  ...REPOSITORY_REFUSAL_REASONS,
  "bind-refused",
  "id-missing",
  "id-ambiguous",
  "rewrite-missed",
] as const;
export type NativeRelayRefusalReason = (typeof NATIVE_RELAY_REFUSAL_REASONS)[number];

export interface NativeRepositoryRelayInput {
  readonly relay: RepositoryCredentialRelay;
  /** The run's attested loopback origin: the gateway's, which the native sandbox admits. */
  readonly origin: string;
  /** The environment `${env.NAME}` placeholders of the person's files are read from. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface BoundMavenRepository {
  readonly id: string;
  /** The normalised upstream URL, which names the settings elements this binding rewrites. */
  readonly url: string;
  /** Mirrors only: the `mirrorOf` pattern, as written. */
  readonly mirrorOf?: string;
  readonly relayId: string;
  readonly capability: string;
}

export interface BoundNpmRegistry {
  /** `registry`, or the lower-cased `@scope:registry` key. */
  readonly key: string;
  /** The normalised upstream URL of the registry. */
  readonly url: string;
  readonly relayId: string;
  readonly capability: string;
}

/** A Python index on the relay (#4877): one binding per distinct index URL. */
export interface BoundPythonIndex {
  /** The normalised index URL of the person's configuration. */
  readonly url: string;
  /** The index folder below the binding's base, such as `simple/`. */
  readonly indexPath: string;
  readonly relayId: string;
  readonly capability: string;
}

export interface BoundRepositories {
  readonly maven: readonly BoundMavenRepository[];
  readonly npm: readonly BoundNpmRegistry[];
  readonly pypi: readonly BoundPythonIndex[];
  /** One entry per repository left out, with duplicates. */
  readonly refusals: readonly NativeRelayRefusalReason[];
}

export interface RepositoryRelaySources {
  readonly runId: string;
  readonly mavenSettings: string | undefined;
  readonly mavenSecurity: string | undefined;
  readonly npmrc: string | undefined;
  /** The person's pip and uv indexes, resolved by the central package-source resolution. */
  readonly python?: PythonIndexResolution | undefined;
  /** The run's signal: an aborted run revokes its bindings before `releaseRun` is reached. */
  readonly signal?: AbortSignal | undefined;
}

function expandedRefusals(resolution: RepositoryResolution): NativeRelayRefusalReason[] {
  return Object.entries(resolution.refusals).flatMap(([reason, count]) =>
    Array.from({ length: count }, () => reason as NativeRelayRefusalReason),
  );
}

function bindOne(
  input: NativeRepositoryRelayInput,
  sources: Pick<RepositoryRelaySources, "runId" | "signal">,
  repository: ResolvedRepository,
  rewritePackumentTarballs?: boolean,
  pypiIndexPath?: string,
): { readonly relayId: string; readonly capability: string } | undefined {
  const { runId, signal } = sources;
  return input.relay.bind({
    ...(pypiIndexPath === undefined ? {} : { pypiIndexPath }),
    runId,
    ecosystem: repository.ecosystem,
    upstreamBaseUrl: repository.url,
    ...(repository.credential === undefined ? {} : { credential: repository.credential }),
    ...(repository.unusable === undefined ? {} : { unusableCredential: repository.unusable }),
    secrets: [],
    ownOrigin: input.origin,
    ...(signal === undefined ? {} : { signal }),
    ...(rewritePackumentTarballs === undefined ? {} : { rewritePackumentTarballs }),
  });
}

/** The ids that two resolved repositories declare with different URLs. */
function ambiguousIds(repositories: readonly ResolvedRepository[]): ReadonlySet<string> {
  const urls = new Map<string, Set<string>>();
  for (const repository of repositories) {
    if (repository.id === undefined || repository.id === "") continue;
    const known = urls.get(repository.id) ?? new Set<string>();
    known.add(repository.url);
    urls.set(repository.id, known);
  }
  return new Set([...urls].filter(([, known]) => known.size > 1).map(([id]) => id));
}

/**
 * One binding per Maven repository id: a `<server>` is per id, so a second URL cannot share it. An
 * id that two repositories declare with different URLs is bound for none of them: a shared `<server>`
 * would send the capability to whichever host the run's Maven asked, and a capability is for one
 * repository. Each distinct URL of such an id is counted once as `id-ambiguous`.
 */
function bindMaven(
  input: NativeRepositoryRelayInput,
  sources: RepositoryRelaySources,
  resolution: RepositoryResolution,
  refusals: NativeRelayRefusalReason[],
): BoundMavenRepository[] {
  const bound: BoundMavenRepository[] = [];
  const ambiguous = ambiguousIds(resolution.repositories);
  const counted = new Set<string>();
  for (const repository of resolution.repositories) {
    const id = repository.id;
    if (id === undefined || id === "") {
      refusals.push("id-missing");
      continue;
    }
    if (ambiguous.has(id)) {
      const key = JSON.stringify([id, repository.url]);
      if (!counted.has(key)) refusals.push("id-ambiguous");
      counted.add(key);
      continue;
    }
    if (bound.some((entry) => entry.id === id)) continue;
    const entry = boundMaven(input, sources, repository, id);
    if (entry === undefined) refusals.push("bind-refused");
    else bound.push(entry);
  }
  return bound;
}

function boundMaven(
  input: NativeRepositoryRelayInput,
  sources: RepositoryRelaySources,
  repository: ResolvedRepository,
  id: string,
): BoundMavenRepository | undefined {
  const binding = bindOne(input, sources, repository);
  if (binding === undefined) return undefined;
  const mirrorOf = repository.mirrorOf === undefined ? {} : { mirrorOf: repository.mirrorOf };
  return { id, url: repository.url, ...mirrorOf, ...binding };
}

function npmKey(repository: ResolvedRepository): string {
  return repository.scope === undefined ? "registry" : `${repository.scope}:registry`;
}

function bindNpm(
  input: NativeRepositoryRelayInput,
  sources: RepositoryRelaySources,
  resolution: RepositoryResolution,
  refusals: NativeRelayRefusalReason[],
): BoundNpmRegistry[] {
  const keyed = resolution.repositories.map((repository) => ({
    key: npmKey(repository),
    url: repository.url,
    repository,
  }));
  const npmRoutes = npmRoutesTarballs(keyed);
  const fallback = keyed.find((entry) => entry.key === "registry");
  const fallbackBinding =
    fallback === undefined ? undefined : bindOne(input, sources, fallback.repository, !npmRoutes);
  // A default registry the relay refused leaves npm nothing to move a tarball onto: every other
  // registry of the run keeps the relay's packument rewrite.
  const routes = npmRoutes && fallbackBinding !== undefined;
  const bound: BoundNpmRegistry[] = [];
  for (const entry of keyed) {
    const binding =
      entry === fallback ? fallbackBinding : bindOne(input, sources, entry.repository, !routes);
    if (binding === undefined) refusals.push("bind-refused");
    else bound.push({ key: entry.key, url: entry.url, ...binding });
  }
  return bound;
}

const EMPTY_RESOLUTION: RepositoryResolution = { repositories: [], refusals: {} };

/**
 * Resolves the repositories of the person's own files and binds each one to the relay for this run.
 * A file the caller did not pass (absent, refused or not modelled by the sanitizer) binds nothing.
 */
export function bindRepositoryRelays(
  input: NativeRepositoryRelayInput,
  sources: RepositoryRelaySources,
): BoundRepositories {
  const mavenResolution =
    sources.mavenSettings === undefined
      ? EMPTY_RESOLUTION
      : resolveMavenRepositories(
          sources.mavenSettings,
          sources.mavenSecurity,
          input.env,
          input.origin,
        );
  const npmResolution =
    sources.npmrc === undefined
      ? EMPTY_RESOLUTION
      : resolveNpmRegistries(sources.npmrc, input.env, input.origin);
  const refusals = [
    ...expandedRefusals(mavenResolution),
    ...expandedRefusals(npmResolution),
    ...expandedRefusals({ repositories: [], refusals: sources.python?.refusals ?? {} }),
  ];
  return {
    maven: bindMaven(input, sources, mavenResolution, refusals),
    npm: bindNpm(input, sources, npmResolution, refusals),
    pypi: bindPython(input, sources, refusals),
    refusals,
  };
}

// ---- Python ---------------------------------------------------------------------------------

/**
 * The folder that holds an index and the index's own folder below it: `https://nexus/r/pypi/simple/`
 * is `https://nexus/r/pypi/` and `simple/`. The binding's base is the outer folder, so the relative
 * file links of an index page (`../../packages/...`) stay below the binding.
 */
export function pythonIndexBase(url: string): {
  readonly base: string;
  readonly indexPath: string;
} {
  const parsed = new URL(url);
  if (parsed.pathname === "/") return { base: parsed.href, indexPath: "" };
  const base = new URL("../", parsed).href;
  return { base, indexPath: parsed.href.slice(base.length) };
}

/** Every index of both tools once, by URL; one URL with two different credentials binds neither. */
function distinctPythonIndexes(
  python: PythonIndexResolution,
  refusals: NativeRelayRefusalReason[],
): readonly PythonIndex[] {
  const all = [python.pip, python.uv].flatMap((tool) => [
    ...(tool.index === undefined ? [] : [tool.index]),
    ...tool.extras,
  ]);
  const byUrl = new Map<string, PythonIndex[]>();
  for (const index of all) byUrl.set(index.url, [...(byUrl.get(index.url) ?? []), index]);
  return [...byUrl.values()].flatMap((entries) => {
    const credentials = new Set(entries.map((entry) => JSON.stringify(entry.credential ?? null)));
    if (credentials.size === 1) return entries.slice(0, 1);
    refusals.push("id-ambiguous");
    return [];
  });
}

function bindPython(
  input: NativeRepositoryRelayInput,
  sources: RepositoryRelaySources,
  refusals: NativeRelayRefusalReason[],
): BoundPythonIndex[] {
  if (sources.python === undefined) return [];
  return distinctPythonIndexes(sources.python, refusals).flatMap((index) => {
    const { base, indexPath } = pythonIndexBase(index.url);
    const repository: ResolvedRepository = {
      ecosystem: "pypi",
      source: "index",
      url: base,
      ...(index.credential === undefined ? {} : { credential: index.credential }),
    };
    const binding = bindOne(input, sources, repository, undefined, indexPath);
    if (binding === undefined) {
      refusals.push("bind-refused");
      return [];
    }
    return [{ url: index.url, indexPath, ...binding }];
  });
}

/** The relay URL a run's pip or uv names for an index, with the run's capability as its password. */
export function relayPythonIndexUrl(origin: string, bound: BoundPythonIndex): string {
  const url = new URL(`${repositoryRelayBaseUrl(origin, bound.relayId)}${bound.indexPath}`);
  url.username = RELAY_MAVEN_USERNAME;
  url.password = bound.capability;
  return url.href;
}

function relayedIndex(
  index: PythonIndex | undefined,
  bound: readonly BoundPythonIndex[],
  origin: string,
): string | undefined {
  const match = index === undefined ? undefined : bound.find((entry) => entry.url === index.url);
  return match === undefined ? undefined : relayPythonIndexUrl(origin, match);
}

/**
 * The index a tool's default points at when the person configured one that is not on the relay
 * (refused or unbound): a relay path no binding owns, which the relay refuses. The tool then fails
 * visibly instead of reaching its public default around the gateway the person chose.
 */
export function closedPythonIndexUrl(origin: string): string {
  return repositoryRelayBaseUrl(origin, "unbound-index");
}

function relayedDefault(
  tool: PythonToolIndexes,
  bound: readonly BoundPythonIndex[],
  origin: string,
): string | undefined {
  const relayed = relayedIndex(tool.index, bound, origin);
  if (relayed !== undefined) return relayed;
  return tool.index !== undefined || tool.defaultUnusable === true
    ? closedPythonIndexUrl(origin)
    : undefined;
}

/**
 * pip's configuration for a run: the bound default index and extra indexes on the relay. An extra
 * index that is not bound is left out, so pip never reaches it around the relay with the run's
 * settings; a configured default that is not bound becomes the closed index, never PyPI.
 */
export function relayPipConfig(
  python: PythonIndexResolution,
  bound: readonly BoundPythonIndex[],
  origin: string,
): string | undefined {
  const index = relayedDefault(python.pip, bound, origin);
  const extras = python.pip.extras.flatMap((entry) => relayedIndex(entry, bound, origin) ?? []);
  if (index === undefined && extras.length === 0) return undefined;
  const lines = ["[global]"];
  if (index !== undefined) lines.push(`index-url = ${index}`);
  if (extras.length > 0) lines.push(`extra-index-url = ${extras.join(" ")}`);
  return `${lines.join("\n")}\n`;
}

function tomlQuoted(value: string): string {
  const escaped = value.replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`);
  return `"${escaped}"`;
}

function uvIndexTable(index: PythonIndex | undefined, url: string, isDefault: boolean): string {
  const lines = ["[[index]]", `url = ${tomlQuoted(url)}`];
  if (index?.name !== undefined) lines.push(`name = ${tomlQuoted(index.name)}`);
  if (index?.explicit === true) lines.push("explicit = true");
  if (isDefault) lines.push("default = true");
  return lines.join("\n");
}

/** uv's user configuration for a run: the bound indexes on the relay, the default one last. */
export function relayUvConfig(
  python: PythonIndexResolution,
  bound: readonly BoundPythonIndex[],
  origin: string,
): string | undefined {
  const tables = python.uv.extras.flatMap((entry) => {
    const url = relayedIndex(entry, bound, origin);
    return url === undefined ? [] : [uvIndexTable(entry, url, false)];
  });
  const index = python.uv.index;
  const defaultUrl = relayedDefault(python.uv, bound, origin);
  if (defaultUrl !== undefined) tables.push(uvIndexTable(index, defaultUrl, true));
  return tables.length === 0 ? undefined : `${tables.join("\n\n")}\n`;
}

// ---- Maven ----------------------------------------------------------------------------------

// An element may carry attributes (`<repository xmlns="...">`); the pattern's name group is closed
// so `<repositories>` never matches. Whatever the pattern misses, `relayMavenSettings` finds out.
const MAVEN_REPOSITORY_ELEMENT =
  /<(mirror|repository|pluginRepository)((?:\s[^<>]*)?)>([\s\S]*?)<\/\1>/gu;
const MAVEN_ID_ELEMENT = /<id(?:\s[^<>]*)?>([^<]*)<\/id>/u;
const MAVEN_URL_ELEMENT = /(<url(?:\s[^<>]*)?>)([^<]*)<\/url>/u;
const PROXY_ELEMENT = /<proxy>([\s\S]*?)<\/proxy>/gu;
const LOOPBACK_NON_PROXY_HOSTS = "127.0.0.1|localhost";

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * The element's `<url>` pointed at the relay when its id and URL are a bound repository's. Id and
 * URL are decoded by the parser's own decoder, so the rewrite and the resolution that produced the
 * binding read one identity (`x&#121;z` is `xyz` for both).
 */
function relayedElement(
  inner: string,
  bound: readonly BoundMavenRepository[],
  input: NativeRepositoryRelayInput,
): string {
  const id = MAVEN_ID_ELEMENT.exec(inner)?.[1];
  const url = MAVEN_URL_ELEMENT.exec(inner)?.[2];
  if (id === undefined || url === undefined) return inner;
  const decodedId = decodeXmlText(id)?.trim();
  const decodedUrl = decodeXmlText(url)?.trim();
  if (decodedId === undefined || decodedUrl === undefined) return inner;
  const normalized = normalizedMavenRepositoryUrl(decodedUrl, input.origin);
  const match = bound.find((entry) => entry.id === decodedId && entry.url === normalized);
  if (match === undefined) return inner;
  const relayed = escapeXml(repositoryRelayBaseUrl(input.origin, match.relayId));
  return inner.replace(MAVEN_URL_ELEMENT, (_whole, open: string) => `${open}${relayed}</url>`);
}

/** A proxy never carries loopback: the relay answers on it. */
function loopbackNonProxy(inner: string): string {
  const existing = /<nonProxyHosts>([^<]*)<\/nonProxyHosts>/u.exec(inner);
  if (existing === null) {
    return `${inner}<nonProxyHosts>${LOOPBACK_NON_PROXY_HOSTS}</nonProxyHosts>`;
  }
  const hosts = (existing[1] ?? "").trim();
  const next = hosts === "" ? LOOPBACK_NON_PROXY_HOSTS : `${hosts}|${LOOPBACK_NON_PROXY_HOSTS}`;
  return inner.replace(existing[0], () => `<nonProxyHosts>${next}</nonProxyHosts>`);
}

function serverElements(bound: readonly BoundMavenRepository[]): string {
  const servers = bound.map(
    (entry) =>
      `<server><id>${escapeXml(entry.id)}</id><username>${RELAY_MAVEN_USERNAME}</username>` +
      `<password>${entry.capability}</password></server>`,
  );
  return `<servers>\n${servers.join("\n")}\n</servers>\n`;
}

function rewriteMavenSettings(
  sanitizedXml: string,
  bound: readonly BoundMavenRepository[],
  input: NativeRepositoryRelayInput,
): string {
  const rewritten = sanitizedXml
    .replace(
      MAVEN_REPOSITORY_ELEMENT,
      (_block, name: string, attributes: string, inner: string) =>
        `<${name}${attributes}>${relayedElement(inner, bound, input)}</${name}>`,
    )
    .replace(PROXY_ELEMENT, (_block, inner: string) => `<proxy>${loopbackNonProxy(inner)}</proxy>`);
  return rewritten.replace(/<\/settings>\s*$/u, () => `${serverElements(bound)}</settings>\n`);
}

type UnrelayedReason = "id-ambiguous" | "rewrite-missed";

/**
 * Why a bound entry is not safe to carry, read from the settings as the run's Maven will read them:
 * an element of its id that is not on its relay URL would send the entry's capability to that
 * element's host (`id-ambiguous` when it names another repository) or means the rewrite did not
 * recognise an element the resolution did (`rewrite-missed`). Every mirror and profile repository
 * counts, active or not: a profile the person activates on the command line reads the same server.
 */
function unrelayedReason(
  entry: BoundMavenRepository,
  elements: ReturnType<typeof everyMavenRepositoryElement>,
  input: NativeRepositoryRelayInput,
): UnrelayedReason | undefined {
  const relayUrl = repositoryRelayBaseUrl(input.origin, entry.relayId);
  const mine = elements.filter((element) => element.id === entry.id);
  const stray = mine.filter((element) => element.url !== relayUrl);
  if (mine.length > 0 && stray.length === 0) return undefined;
  const foreign = stray.some(
    (element) =>
      element.url === undefined ||
      normalizedMavenRepositoryUrl(element.url, input.origin) !== entry.url,
  );
  return foreign ? "id-ambiguous" : "rewrite-missed";
}

/** The settings of a run with its Maven repositories on the relay, and what that kept or dropped. */
export interface RelayedMavenSettings {
  readonly xml: string;
  /** The entries whose repositories are all on the relay; the only ones that have a `<server>`. */
  readonly bound: readonly BoundMavenRepository[];
  /** One closed reason per entry that was dropped and revoked. */
  readonly dropped: readonly NativeRelayRefusalReason[];
}

/**
 * The sanitized settings with every bound repository's URL on the relay, a `<server>` per id whose
 * password is the run's capability, and loopback exempt from every proxy. The credential the person
 * keeps is not in the output; the capability opens one repository for this run only.
 *
 * The result is read back the way Maven reads it. An entry whose id still names an element that is
 * not on its relay URL is revoked and rewritten away (no `<server>`, the real URL restored for
 * every element), so a capability can never reach a host other than the one it was minted for.
 */
export function relayMavenSettings(
  sanitizedXml: string,
  bound: readonly BoundMavenRepository[],
  input: NativeRepositoryRelayInput,
  dropped: readonly NativeRelayRefusalReason[] = [],
): RelayedMavenSettings {
  const xml = rewriteMavenSettings(sanitizedXml, bound, input);
  const root = parseXmlElements(xml);
  const elements = root === undefined ? [] : everyMavenRepositoryElement(root);
  const verdicts = bound.map((entry) => ({
    entry,
    reason: unrelayedReason(entry, elements, input),
  }));
  const missed = verdicts.filter((verdict) => verdict.reason !== undefined);
  if (missed.length === 0) return { xml, bound, dropped };
  for (const { entry } of missed) input.relay.revoke(entry.relayId);
  return relayMavenSettings(
    sanitizedXml,
    verdicts.filter((verdict) => verdict.reason === undefined).map((verdict) => verdict.entry),
    input,
    [
      ...dropped,
      ...missed.flatMap((verdict) => (verdict.reason === undefined ? [] : [verdict.reason])),
    ],
  );
}

/**
 * The JVM properties that make Maven send its first request with the Basic credential. The relay
 * answers an unauthenticated request without a challenge Maven could answer, so the credential must
 * go with the first request. `aether.transport.http.preemptiveAuth` is Maven 3.10's resolver 2
 * property, `aether.connector.http.preemptiveAuth` Maven 3.9's resolver 1.9 one; each Maven ignores
 * the other.
 */
export const MAVEN_PREEMPTIVE_AUTH_PROPERTIES: Readonly<Record<string, string>> = {
  "aether.transport.http.preemptiveAuth": "true",
  "aether.connector.http.preemptiveAuth": "true",
};

// ---- npm ------------------------------------------------------------------------------------

function npmLineKey(line: string): string {
  const index = line.indexOf("=");
  return (index < 0 ? line : line.slice(0, index)).trim().toLowerCase();
}

/**
 * How a run's npm reaches the tarballs of its bound registries (#4491), a closed value for the
 * admission line: npm moves them onto the relay itself, `always` or for the default registry's host
 * (`registry-host`) or by its own default for the public registry (`npm-default`); or the relay moves
 * a packument's tarball URLs onto itself (`relay-url`), when npm cannot. `npm-default` also stands
 * for a run with no npm registry bound.
 */
export const NPM_TARBALL_ROUTINGS = [
  "always",
  "registry-host",
  "npm-default",
  "relay-url",
] as const;
export type NpmTarballRouting = (typeof NPM_TARBALL_ROUTINGS)[number];

const PUBLIC_NPM_REGISTRY_HOST = "registry.npmjs.org";

/**
 * npm reads its environment before its user config, and npm exports a configured `registry` as
 * `npm_config_registry` to every process it starts: a Keiko started through `npx` or `npm run`
 * hands the person's registry down, and the native profile inherits that name on purpose (#4271).
 * With the default registry on the relay, an inherited name is replaced by the relay, so the run's
 * npm never reaches that registry around the relay (#4491) (`relay`). Without an inherited name
 * the environment sets none and npm's own precedence stands, a project `.npmrc` included (`none`);
 * with the default registry not bound, an inherited name passes unchanged (`inherited`).
 */
export const NPM_REGISTRY_ENVIRONMENTS = ["relay", "inherited", "none"] as const;
export type NpmRegistryEnvironment = (typeof NPM_REGISTRY_ENVIRONMENTS)[number];

/** How the run's environment names npm's registry, given whether the run inherits one. */
export function npmRegistryEnvironmentKind(
  bound: readonly BoundNpmRegistry[],
  inherited: boolean,
): NpmRegistryEnvironment {
  if (!inherited) return "none";
  return bound.some((entry) => entry.key === "registry") ? "relay" : "inherited";
}

/** The relay as npm's registry, replacing an inherited name only: never a new precedence. */
export function npmRegistryEnvironment(
  origin: string,
  bound: readonly BoundNpmRegistry[],
  inherited: boolean,
): Record<string, string> {
  const registry = bound.find((entry) => entry.key === "registry");
  if (!inherited || registry === undefined) return {};
  const url = repositoryRelayBaseUrl(origin, registry.relayId);
  return { npm_config_registry: url, NPM_CONFIG_REGISTRY: url };
}

/**
 * Whether the run's npm moves the tarballs of its registries onto the relay itself (#4491): a default
 * registry is bound and every bound registry is that one URL, as when a scope names the same Nexus
 * group. npm moves a tarball URL only onto the default registry, so then the relay leaves each
 * packument's tarball URLs on the person's registry, and a lockfile the run writes pins that registry
 * as the person's own npm would, never Keiko's relay, whose address and binding last one run. A scope
 * bound to another URL keeps the relay's packument rewrite and npm's default for the whole run: a
 * tarball moved onto the default registry would reach the wrong binding there.
 */
export function npmRoutesTarballs(
  bound: readonly { readonly key: string; readonly url: string }[],
): boolean {
  const registry = bound.find((entry) => entry.key === "registry");
  return registry !== undefined && bound.every((entry) => entry.url === registry.url);
}

/**
 * The `replace-registry-host` that moves the tarballs of a run whose npm routes them itself onto the
 * relay: a lockfile pins each tarball on the registry's own URL, which npm by default moves only from
 * `registry.npmjs.org`. Below Full access every registry tarball moves (`always`; the run has no other
 * way out, and a git or URL dependency fails there anyway). With Full access only the default
 * registry's host moves, so a git, URL or public-registry tarball keeps its own host, which Full
 * access may reach. Undefined leaves npm's default: for the public registry, or when the relay
 * rewrites the packuments instead.
 */
export function npmLockfileRegistryHost(
  bound: readonly BoundNpmRegistry[],
  networkless: boolean,
): string | undefined {
  const registry = bound.find((entry) => entry.key === "registry");
  if (registry === undefined || !npmRoutesTarballs(bound)) return undefined;
  if (networkless) return "always";
  const host = new URL(registry.url).hostname;
  return host === PUBLIC_NPM_REGISTRY_HOST ? undefined : host;
}

export function npmTarballRouting(
  bound: readonly BoundNpmRegistry[],
  host: string | undefined,
): NpmTarballRouting {
  if (bound.length > 0 && !npmRoutesTarballs(bound)) return "relay-url";
  if (host === undefined) return "npm-default";
  return host === "always" ? "always" : "registry-host";
}

/**
 * The sanitized `.npmrc` with each bound registry on the relay and the run's capability as its
 * token under the key npm derives from the relay's address. The relay refuses a POST, so the audit
 * request is switched off; npm's update check is too, since it reads npm's own packument (tens of
 * megabytes) through the relay from the person's registry on every run (#4491). `lockfileHost` is
 * the run's `npmLockfileRegistryHost`.
 */
export function relayNpmConfig(
  sanitizedText: string,
  bound: readonly BoundNpmRegistry[],
  input: NativeRepositoryRelayInput,
  lockfileHost?: string,
): string {
  const lockfile = lockfileHost === undefined ? [] : [`replace-registry-host=${lockfileHost}`];
  const replaced = new Set([
    ...bound.map((entry) => entry.key.toLowerCase()),
    "audit",
    "update-notifier",
  ]);
  const kept = sanitizedText
    .split("\n")
    .filter((line) => line.trim() !== "" && !replaced.has(npmLineKey(line)));
  const host = new URL(input.origin).host;
  const relayed = bound.flatMap((entry) => {
    const base = repositoryRelayBaseUrl(input.origin, entry.relayId);
    return [
      `${entry.key}=${base}`,
      `//${host}${new URL(base).pathname}:_authToken=${entry.capability}`,
    ];
  });
  const quiet = ["audit=false", "update-notifier=false"];
  return `${[...kept, ...quiet, ...relayed, ...lockfile].join("\n")}\n`;
}

/** A proxy list the run's tools consult, with loopback added so the relay is never proxied. */
export function withLoopbackNoProxy(inherited: string | undefined): string {
  const names = (inherited ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return [...names, ...["127.0.0.1", "localhost"].filter((name) => !names.includes(name))].join(
    ",",
  );
}
