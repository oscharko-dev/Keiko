import {
  admitRepositoryUrl,
  interpolateEnvironment,
  isInterpolated,
  RefusalTally,
  repositoryResolutionEnvironment,
  REPOSITORY_SECRET_MIN_CHARS,
  type RepositoryCredential,
  type RepositoryRefusalReason,
  type RepositoryResolution,
  type ResolvedRepository,
} from "./repositoryRelayTargets.js";
import { npmConfigEntries, npmEnvironmentText } from "./npmConfigText.js";

/**
 * The registries of an npm user config and the credentials npm itself would send to them (#4522).
 * Host-side and pure, like the Maven resolution: the sanitized `.npmrc` a run receives carries no
 * token, so the credential is resolved here and held by the relay.
 *
 * Covered: `registry`, `@scope:registry`, and the auth keys scoped by a registry path as npm scopes
 * them (`//host[:port]/path/:_authToken`, `:_auth`, `:username` with `:_password`), found for a
 * registry at its own path or at the nearest parent path, as npm walks up; npm also takes the path
 * without its last slash (`//host/path:_authToken`). `${NAME}` takes its value
 * from the given environment; any other `${...}` form is refused.
 */
const NPM_ENV = /^([A-Za-z_]\w*)$/u;
// The characters npm admits in a scope name.
const SCOPE_REGISTRY = /^(@[\w.!~*'()-]+):registry$/u;
// A key npm may read as a scope's registry, whatever stands for the scope.
const SCOPE_REGISTRY_LIKE = /^(?:@.*|.*\$\{.*):registry$/su;
const AUTH_KEY = /^(\/\/.+):(_authToken|_auth|username|_password)$/u;

type ConfigEntries = ReturnType<typeof npmConfigEntries>;
type AuthField = "_authToken" | "_auth" | "username" | "_password";
type AuthFields = Partial<Record<AuthField, string>>;

/**
 * One setting of the merged npm configuration `npmrc`, or of its `npm_config_*` variable, which
 * npm lets win; `${NAME}` in a file is read from the environment as npm does, and a name the
 * environment does not have leaves the setting unknown.
 */
export function npmConfigValue(
  npmrc: string,
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const variable = `npm_config_${key}`;
  const fromEnv = Object.entries(env).find(([name]) => name.toLowerCase() === variable)?.[1];
  if (fromEnv !== undefined && fromEnv.trim() !== "") return configured(fromEnv.trim());
  const value = new Map(npmConfigEntries(npmrc, env)).get(key) ?? "";
  return configured(npmEnvironmentText(value, env));
}

// npm's way to say that a setting is not set.
function configured(value: string | undefined): string | undefined {
  return value === "" || value === "null" ? undefined : value;
}

/** `//host[:port]/path/` normalised the way a registry URL's own host is (default ports dropped). */
function nerfDart(url: URL): string {
  return `//${url.host}${url.pathname}`;
}

// npm compares the key's own text with the registry's address. A spelling that a URL reader would
// change (a default port, a query, `..`, capitals in the host) names no registry for npm either.
function isAuthPrefix(prefix: string, protocol: string): boolean {
  const candidate = `${protocol}${prefix}`;
  return URL.canParse(candidate) && nerfDart(new URL(candidate)) === prefix;
}

type AuthByPrefix = ReadonlyMap<string, AuthFields>;

// npm passes over a place that holds only a part of a login, such as a user name alone.
function isWholeLogin(auth: AuthFields): boolean {
  const given = (field: AuthField): boolean => (auth[field] ?? "") !== "";
  return given("_authToken") || given("_auth") || (given("username") && given("_password"));
}

// Of the two spellings of one path npm reads the one with the slash, and the other only without a
// login there.
function wholeLogins(entries: ConfigEntries, protocol: string): AuthByPrefix {
  const spellings = [false, true].flatMap((slash) => [...authBySpelling(entries, protocol, slash)]);
  return new Map(spellings.filter(([, auth]) => isWholeLogin(auth)));
}

function authBySpelling(entries: ConfigEntries, protocol: string, slash: boolean): AuthByPrefix {
  const byPrefix = new Map<string, AuthFields>();
  for (const [key, value] of entries) {
    const match = AUTH_KEY.exec(key);
    const path = match?.[1];
    if (path?.endsWith("/") !== slash) continue;
    const prefix = slash ? path : `${path}/`;
    if (!isAuthPrefix(prefix, protocol) || match?.[2] === undefined) continue;
    byPrefix.set(prefix, { ...byPrefix.get(prefix), [match[2]]: value });
  }
  return byPrefix;
}

/**
 * The login npm sends to a registry. Without a whole one, a part of a login still refuses the
 * registry, so that the person learns what is missing instead of reading it without a login. An
 * empty field is no login at all, as for npm.
 */
function authForRegistry(entries: ConfigEntries, url: URL): AuthFields | undefined {
  return (
    nearestAuth(wholeLogins(entries, url.protocol), url) ??
    nearestAuth(authBySpelling(entries, url.protocol, true), url)
  );
}

/** The auth entry at the registry's own path or, failing that, the nearest parent path. */
function nearestAuth(byPrefix: AuthByPrefix, url: URL): AuthFields | undefined {
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  for (let depth = segments.length; depth >= 0; depth -= 1) {
    const path = `/${segments.slice(0, depth).join("/")}${depth === 0 ? "" : "/"}`;
    const found = byPrefix.get(`//${url.host}${path}`);
    if (found !== undefined) return found;
  }
  return undefined;
}

type FieldResolution =
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false; readonly reason: RepositoryRefusalReason };

function authField(
  auth: AuthFields,
  field: AuthField,
  env: Readonly<Record<string, string | undefined>>,
): FieldResolution {
  const raw = auth[field];
  if (raw === undefined) return { ok: true, value: undefined };
  const interpolated = interpolateEnvironment(raw, env, NPM_ENV);
  return interpolated.ok ? { ok: true, value: interpolated.value } : interpolated;
}

function decodedBase64(value: string): string | undefined {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/u.test(value)) return undefined;
  const decoded = Buffer.from(value, "base64").toString("utf8");
  // A replacement character means the bytes were not UTF-8: not a credential.
  return decoded.includes("\uFFFD") ? undefined : decoded;
}

type CredentialResolution =
  | { readonly ok: true; readonly credential?: RepositoryCredential }
  | { readonly ok: false; readonly reason: RepositoryRefusalReason };

function basicCredential(username: string, password: string): CredentialResolution {
  return username === "" || password.length < REPOSITORY_SECRET_MIN_CHARS
    ? { ok: false, reason: "credential-too-short" }
    : { ok: true, credential: { kind: "basic", username, password } };
}

function tokenCredential(token: string): CredentialResolution {
  return token.length < REPOSITORY_SECRET_MIN_CHARS
    ? { ok: false, reason: "credential-too-short" }
    : { ok: true, credential: { kind: "bearer", token } };
}

// `_auth` is base64 of `username:password`.
function authCredential(auth: string): CredentialResolution {
  const decoded = decodedBase64(auth);
  const separator = decoded?.indexOf(":") ?? -1;
  return decoded === undefined || separator <= 0
    ? { ok: false, reason: "credential-incomplete" }
    : basicCredential(decoded.slice(0, separator), decoded.slice(separator + 1));
}

// `username` with `_password`, which is base64 of the password.
function passwordCredential(
  username: string | undefined,
  encoded: string | undefined,
): CredentialResolution {
  if (username === undefined && encoded === undefined) return { ok: true };
  const password = encoded === undefined ? undefined : decodedBase64(encoded);
  return username === undefined || password === undefined
    ? { ok: false, reason: "credential-incomplete" }
    : basicCredential(username, password);
}

function credentialFromFields(
  fields: Readonly<Record<AuthField, string | undefined>>,
): CredentialResolution {
  // An empty field is no login: npm then reads the next one.
  if ((fields._authToken ?? "") !== "") return tokenCredential(fields._authToken ?? "");
  if ((fields._auth ?? "") !== "") return authCredential(fields._auth ?? "");
  return passwordCredential(fields.username, fields._password);
}

function resolveCredential(
  auth: AuthFields | undefined,
  env: Readonly<Record<string, string | undefined>>,
): CredentialResolution {
  if (auth === undefined) return { ok: true };
  const fields: Record<AuthField, string | undefined> = {
    _authToken: undefined,
    _auth: undefined,
    username: undefined,
    _password: undefined,
  };
  for (const field of Object.keys(fields) as AuthField[]) {
    const resolved = authField(auth, field, env);
    if (!resolved.ok) return resolved;
    fields[field] = resolved.value;
  }
  return credentialFromFields(fields);
}

interface Declared {
  readonly source: "registry" | "scoped-registry";
  readonly scope?: string;
  readonly url: string;
  readonly spellings?: ReadonlyMap<string, string>;
}

/**
 * The registries npm would use: the last `registry`, and one for each scope. A scope's name is in
 * lower case, so that spelling of the key wins over another one; without it another spelling
 * still names the scope's registry here, because its packages must not be looked up elsewhere. npm
 * compares the spelling, so each one is kept for the install's own configuration.
 */
function declaredRegistries(entries: ConfigEntries): readonly Declared[] {
  let registry: Declared | undefined;
  const scopes = new Map<string, DeclaredScope>();
  for (const [key, url] of entries) {
    if (key === "registry") registry = { source: "registry", url };
    const name = SCOPE_REGISTRY.exec(key)?.[1];
    if (name !== undefined) {
      const scope = name.toLowerCase();
      scopes.set(scope, declaredScope(scope, name, url, scopes.get(scope)));
    }
  }
  return [...(registry === undefined ? [] : [registry]), ...scopes.values()];
}

type DeclaredScope = Declared & { readonly exact: boolean };

function declaredScope(
  scope: string,
  name: string,
  url: string,
  known: DeclaredScope | undefined,
): DeclaredScope {
  const spellings = new Map([...(known?.spellings ?? []), [name, url] as const]);
  const exact = name === scope;
  return known?.exact === true && !exact
    ? { ...known, spellings }
    : { source: "scoped-registry", scope, url, exact, spellings };
}

/** The scopes the merged configuration names a registry for, in lower case, usable or not. */
export function declaredNpmScopes(
  npmrc: string,
  env: Readonly<Record<string, string | undefined>> = {},
): readonly string[] {
  const entries = npmConfigEntries(npmrc, repositoryResolutionEnvironment(env));
  return declaredRegistries(entries).flatMap(({ scope }) => scope ?? []);
}

/** How the configuration spells `scope` in its keys, each spelling with the address it names. */
export function npmScopeSpellings(
  npmrc: string,
  env: Readonly<Record<string, string | undefined>>,
  scope: string,
): ReadonlyMap<string, string> {
  const entries = npmConfigEntries(npmrc, repositoryResolutionEnvironment(env));
  const declared = declaredRegistries(entries).find((registry) => registry.scope === scope);
  return declared?.spellings ?? new Map();
}

/**
 * Whether the configuration names a registry for a scope that cannot be told (an unresolved
 * `${NAME}` in the key). Which packages must not come from the default registry is then unknown.
 */
export function namesUnknownNpmScope(
  npmrc: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return npmConfigEntries(npmrc, repositoryResolutionEnvironment(env)).some(
    ([key]) => SCOPE_REGISTRY_LIKE.test(key) && !SCOPE_REGISTRY.test(key),
  );
}

/**
 * Every relayable registry of `npmrc` with the credential npm would send, and a count of what was
 * left out by closed reason. `ownOrigin` is Keiko's own server origin, which is never a target;
 * `wanted` limits the answer, refusals included, to the registries it accepts; a scope that cannot
 * be told is counted in any case, because it may be a wanted one.
 */
export function resolveNpmRegistries(
  npmrc: string,
  env: Readonly<Record<string, string | undefined>>,
  ownOrigin?: string,
  wanted: (registry: Pick<Declared, "source" | "scope">) => boolean = () => true,
): RepositoryResolution {
  const tally = new RefusalTally();
  const allowedEnv = repositoryResolutionEnvironment(env);
  const entries = npmConfigEntries(npmrc, allowedEnv);
  // A scope that cannot be told is left out, and counted like a registry that cannot be.
  if (namesUnknownNpmScope(npmrc, env)) tally.add("url-interpolated");
  const repositories: ResolvedRepository[] = [];
  for (const declared of declaredRegistries(entries).filter(wanted)) {
    if (isInterpolated(declared.url)) {
      tally.add("url-interpolated");
      continue;
    }
    const admitted = admitRepositoryUrl(declared.url, ownOrigin);
    if (!admitted.ok) {
      tally.add(admitted.reason);
      continue;
    }
    const auth = authForRegistry(entries, admitted.url);
    const credential = resolveCredential(auth, allowedEnv);
    if (!credential.ok) {
      tally.add(credential.reason);
      continue;
    }
    repositories.push({
      ecosystem: "npm",
      source: declared.source,
      ...(declared.scope === undefined ? {} : { scope: declared.scope }),
      url: admitted.url.href,
      ...(credential.credential === undefined ? {} : { credential: credential.credential }),
    });
  }
  return { repositories, refusals: tally.toCounts() };
}
