import { packageSourceEnvValue, type PackageSourceEnv } from "./packageSourceFiles.js";
import {
  admitRepositoryUrl,
  isInterpolated,
  RefusalTally,
  REPOSITORY_SECRET_MIN_CHARS,
  type RepositoryCredential,
  type RepositoryRefusalCounts,
} from "./repositoryRelayTargets.js";

/**
 * The Python package indexes of the person's pip and uv configuration (#4877), resolved host-side
 * like the Maven and npm repositories of ADR-0184. pip and uv name an index by URL and carry its
 * credential in the URL's user info (`https://user:token@nexus/.../simple/`) or, for uv, in
 * `UV_INDEX_<NAME>_USERNAME` / `_PASSWORD`. The credential is moved out of the URL here: the URL a
 * run is given never carries the person's credential, only the relay capability.
 *
 * Covered: pip's `index-url` and `extra-index-url` (`[global]`, overridden by `[install]`), the
 * `PIP_INDEX_URL` / `PIP_EXTRA_INDEX_URL` environment; uv's `[[index]]` tables, its pip-compatible
 * `index-url` / `extra-index-url` (top level or `[pip]`), and `UV_DEFAULT_INDEX`, `UV_INDEX`,
 * `UV_INDEX_URL`, `UV_EXTRA_INDEX_URL`. A `${...}` in a URL is refused, as for every relay target.
 */

export interface PythonIndex {
  /** The normalised index URL without user info, with a trailing slash. */
  readonly url: string;
  readonly credential?: RepositoryCredential;
  /** uv only: the index name, which a project's `[tool.uv.sources]` may refer to. */
  readonly name?: string;
  /** uv only: an index used only for packages that name it. */
  readonly explicit?: boolean;
}

export interface PythonToolIndexes {
  /** The default index; undefined when the tool's own default (PyPI) applies. */
  readonly index?: PythonIndex;
  readonly extras: readonly PythonIndex[];
  /**
   * The person configured a default index that cannot be used (its URL or credential was refused,
   * or a configuration file that may name it was refused). The tool must then reach no index
   * rather than fall back to its public default around the gateway the person chose.
   */
  readonly defaultUnusable?: true;
  /** A further index the person configured was refused: it cannot be asked as they meant it. */
  readonly extraUnusable?: true;
}

const UNUSABLE_INDEXES: PythonToolIndexes = Object.freeze({ extras: [], defaultUnusable: true });

/** Whose own configuration named an index; the other tool borrows it. */
export const PYTHON_INDEX_OWNERS = ["pip", "uv", "pip-and-uv"] as const;
export type PythonIndexOwner = (typeof PYTHON_INDEX_OWNERS)[number];

export interface PythonIndexResolution {
  readonly pip: PythonToolIndexes;
  readonly uv: PythonToolIndexes;
  /** Absent when neither tool names an index, or a refused file leaves it open. */
  readonly configuredBy?: PythonIndexOwner;
  readonly refusals: RepositoryRefusalCounts;
}

interface RawIndex {
  readonly url: string;
  readonly name?: string;
  readonly explicit?: boolean;
  readonly isDefault?: boolean;
}

// ---- pip: ini ----------------------------------------------------------------------------------

type IniSections = Map<string, Map<string, string>>;

function iniKey(raw: string): string {
  return raw.trim().toLowerCase().replaceAll("_", "-");
}

function iniAssignment(line: string): { readonly key: string; readonly value: string } | undefined {
  const separator = /[=:]/u.exec(line);
  if (separator === null || separator.index === 0) return undefined;
  return {
    key: iniKey(line.slice(0, separator.index)),
    value: line.slice(separator.index + 1).trim(),
  };
}

interface IniCursor {
  section?: Map<string, string>;
  lastKey?: string;
}

function isIniComment(trimmed: string): boolean {
  return trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";");
}

/** One line of a pip configuration file: a section header, a continuation or an assignment. */
function readIniLine(raw: string, sections: IniSections, cursor: IniCursor): void {
  const trimmed = raw.trim();
  const header = /^\[([^\]]+)\]$/u.exec(trimmed)?.[1];
  if (header !== undefined) {
    const name = header.trim().toLowerCase();
    cursor.section = sections.get(name) ?? new Map<string, string>();
    sections.set(name, cursor.section);
    delete cursor.lastKey;
    return;
  }
  const { section, lastKey } = cursor;
  if (section === undefined) return;
  if (/^\s/u.test(raw) && lastKey !== undefined) {
    section.set(lastKey, `${section.get(lastKey) ?? ""} ${trimmed}`.trim());
    return;
  }
  const assignment = iniAssignment(trimmed);
  if (assignment === undefined) return;
  section.set(assignment.key, assignment.value);
  cursor.lastKey = assignment.key;
}

/** One pip configuration file into `sections`; a later file's key replaces an earlier one's. */
function readIni(text: string, sections: IniSections): void {
  const cursor: IniCursor = {};
  for (const raw of text.split(/\r?\n/u)) {
    if (!isIniComment(raw.trim())) readIniLine(raw, sections, cursor);
  }
}

function urlList(value: string | undefined): readonly string[] {
  return (value ?? "").split(/\s+/u).filter((entry) => entry !== "");
}

function pipSetting(sections: IniSections, key: string): string | undefined {
  return sections.get("install")?.get(key) ?? sections.get("global")?.get(key);
}

function pipRawIndexes(
  texts: readonly string[],
  env: PackageSourceEnv,
): { readonly index?: RawIndex; readonly extras: readonly RawIndex[] } {
  const sections: IniSections = new Map();
  for (const text of texts) readIni(text, sections);
  const index = packageSourceEnvValue(env, "PIP_INDEX_URL") ?? pipSetting(sections, "index-url");
  const extras =
    packageSourceEnvValue(env, "PIP_EXTRA_INDEX_URL") ?? pipSetting(sections, "extra-index-url");
  return {
    ...(index === undefined ? {} : { index: { url: index } }),
    extras: urlList(extras).map((url) => ({ url })),
  };
}

// ---- uv: the subset of TOML uv's index settings use ---------------------------------------------

type TomlValue = string | boolean | readonly string[];

interface UvDocument {
  readonly top: Map<string, TomlValue>;
  readonly pip: Map<string, TomlValue>;
  readonly indexes: Map<string, TomlValue>[];
}

function tomlString(raw: string): string | undefined {
  const match = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/u.exec(raw.trim());
  if (match === null) return undefined;
  return match[2] ?? (match[1] ?? "").replaceAll(/\\(["\\])/gu, "$1");
}

function tomlValue(raw: string): TomlValue | undefined {
  const value = raw.trim();
  if (value.startsWith("true")) return true;
  if (value.startsWith("false")) return false;
  if (!value.startsWith("[")) return tomlString(value);
  const items = /^\[(.*)\]/su.exec(value)?.[1] ?? "";
  return [...items.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/gu)].map(
    (match) => match[2] ?? match[1] ?? "",
  );
}

function tomlTable(document: UvDocument, header: string): Map<string, TomlValue> | undefined {
  if (header === "[[index]]") {
    const table = new Map<string, TomlValue>();
    document.indexes.push(table);
    return table;
  }
  if (header === "[pip]") return document.pip;
  return undefined;
}

/** The statements of a TOML text, with a multi-line array joined onto its key's line. */
function tomlStatements(text: string): readonly string[] {
  const statements: string[] = [];
  let pending: string | undefined;
  for (const raw of text.split(/\r?\n/u)) {
    const comment = raw.search(/\s#/u);
    const line = (comment === -1 ? raw : raw.slice(0, comment)).trim();
    if (line === "" || line.startsWith("#")) continue;
    pending = pending === undefined ? line : `${pending} ${line}`;
    const opens = (pending.match(/\[/gu) ?? []).length;
    const closes = (pending.match(/\]/gu) ?? []).length;
    if (pending.startsWith("[") || opens <= closes) {
      statements.push(pending);
      pending = undefined;
    }
  }
  return statements;
}

function readUvToml(text: string): UvDocument {
  const document: UvDocument = { top: new Map(), pip: new Map(), indexes: [] };
  let table: Map<string, TomlValue> | undefined = document.top;
  for (const statement of tomlStatements(text)) {
    if (statement.startsWith("[")) {
      table = tomlTable(document, statement.replaceAll(/\s+/gu, ""));
      continue;
    }
    const separator = statement.indexOf("=");
    const value = separator <= 0 ? undefined : tomlValue(statement.slice(separator + 1));
    if (table !== undefined && value !== undefined)
      table.set(statement.slice(0, separator).trim().replaceAll(/^"|"$/gu, ""), value);
  }
  return document;
}

function stringOf(value: TomlValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function listOf(value: TomlValue | undefined): readonly string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? (value as readonly string[]) : [];
}

function uvTableIndex(table: Map<string, TomlValue>): RawIndex | undefined {
  const url = stringOf(table.get("url"));
  if (url === undefined) return undefined;
  const name = stringOf(table.get("name"));
  return {
    url,
    ...(name === undefined ? {} : { name }),
    ...(table.get("explicit") === true ? { explicit: true } : {}),
    ...(table.get("default") === true ? { isDefault: true } : {}),
  };
}

/** `UV_INDEX` entries: space-separated URLs, each optionally `name=url`. */
function uvEnvironmentIndexes(value: string | undefined): readonly RawIndex[] {
  return urlList(value).map((entry) => {
    const named = /^([A-Za-z0-9_.-]+)=(.+)$/u.exec(entry);
    return named?.[1] !== undefined && named[2] !== undefined && !named[1].includes(":")
      ? { name: named[1], url: named[2] }
      : { url: entry };
  });
}

/** uv's settings of one file, then of the next (a later file replaces an earlier one's values). */
function uvFileIndexes(texts: readonly string[]): {
  index?: RawIndex;
  extras: readonly RawIndex[];
} {
  let index: RawIndex | undefined;
  let extras: readonly RawIndex[] = [];
  for (const text of texts) {
    const document = readUvToml(text);
    const tables = document.indexes.flatMap((table) => uvTableIndex(table) ?? []);
    const compatIndex =
      stringOf(document.pip.get("index-url")) ?? stringOf(document.top.get("index-url"));
    const compatExtras = [
      ...listOf(document.top.get("extra-index-url")),
      ...listOf(document.pip.get("extra-index-url")),
    ];
    const fileDefault =
      tables.find((entry) => entry.isDefault === true) ??
      (compatIndex === undefined ? undefined : { url: compatIndex });
    if (fileDefault !== undefined) index = fileDefault;
    const fileExtras = [
      ...tables.filter((entry) => entry.isDefault !== true),
      ...compatExtras.map((url) => ({ url })),
    ];
    if (fileExtras.length > 0) extras = fileExtras;
  }
  return { ...(index === undefined ? {} : { index }), extras };
}

function uvRawIndexes(
  texts: readonly string[],
  env: PackageSourceEnv,
): { readonly index?: RawIndex; readonly extras: readonly RawIndex[] } {
  const files = uvFileIndexes(texts);
  const envDefault =
    packageSourceEnvValue(env, "UV_DEFAULT_INDEX") ?? packageSourceEnvValue(env, "UV_INDEX_URL");
  const envExtras = [
    ...uvEnvironmentIndexes(packageSourceEnvValue(env, "UV_INDEX")),
    ...urlList(packageSourceEnvValue(env, "UV_EXTRA_INDEX_URL")).map((url) => ({ url })),
  ];
  const index = envDefault === undefined ? files.index : { url: envDefault };
  return {
    ...(index === undefined ? {} : { index }),
    extras: [...envExtras, ...files.extras],
  };
}

// ---- credentials and admission ------------------------------------------------------------------

const PERCENT_ESCAPE = /%[0-9A-Fa-f]{2}/gu;

/**
 * A URL's percent-encoded user info as text, or undefined when it is not a valid encoding of UTF-8
 * (a stray `%`, or bytes that are no UTF-8): such a credential could not be the one meant.
 */
function decoded(value: string): string | undefined {
  if (value.replaceAll(PERCENT_ESCAPE, "").includes("%")) return undefined;
  const parts = value.split(/(%[0-9A-Fa-f]{2})/u);
  const bytes = Buffer.concat(
    parts.map((part) =>
      /^%[0-9A-Fa-f]{2}$/u.test(part)
        ? Buffer.from([Number.parseInt(part.slice(1), 16)])
        : Buffer.from(part, "utf8"),
    ),
  );
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return text.includes("\uFFFD") && !value.includes("\uFFFD") ? undefined : text;
}

/**
 * The uv credential environment of a named index: `UV_INDEX_<NAME>_USERNAME` / `_PASSWORD`. Read
 * from the unfiltered environment: a configuration file chooses only the middle of the name, so it
 * can reach no provider's or Keiko's own key, and the provider filter for `${NAME}` references
 * (`repositoryResolutionEnvironment`) would withhold the login of an index named `aws` or `gateway`.
 */
function uvNamedCredential(
  name: string | undefined,
  env: PackageSourceEnv,
): { readonly username?: string; readonly password?: string } {
  if (name === undefined) return {};
  const key = name.toUpperCase().replaceAll(/[^A-Z0-9]/gu, "_");
  const username = env[`UV_INDEX_${key}_USERNAME`];
  const password = env[`UV_INDEX_${key}_PASSWORD`];
  return {
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
  };
}

type IndexAdmission =
  | { readonly ok: true; readonly index: PythonIndex }
  | { readonly ok: false; readonly reason: Parameters<RefusalTally["add"]>[0] };

function basicCredential(
  username: string,
  password: string,
): IndexAdmission | RepositoryCredential {
  if (username === "" || password === "") return { ok: false, reason: "credential-incomplete" };
  if (password.length < REPOSITORY_SECRET_MIN_CHARS)
    return { ok: false, reason: "credential-too-short" };
  return { kind: "basic", username, password };
}

/** The credential of an index, from its URL's user info or uv's named credential environment. */
function indexCredential(
  url: URL,
  raw: RawIndex,
  env: PackageSourceEnv,
): IndexAdmission | RepositoryCredential | undefined {
  const named = uvNamedCredential(raw.name, env);
  const username = named.username ?? decoded(url.username);
  const password = named.password ?? decoded(url.password);
  if (username === undefined || password === undefined)
    return { ok: false, reason: "credential-incomplete" };
  if (username === "" && password === "") return undefined;
  return basicCredential(username, password);
}

function admitIndex(raw: RawIndex, env: PackageSourceEnv, ownOrigin?: string): IndexAdmission {
  if (isInterpolated(raw.url)) return { ok: false, reason: "url-interpolated" };
  if (!URL.canParse(raw.url.trim())) return { ok: false, reason: "url-unsupported" };
  const parsed = new URL(raw.url.trim());
  const credential = indexCredential(parsed, raw, env);
  if (credential !== undefined && "ok" in credential) return credential;
  parsed.username = "";
  parsed.password = "";
  const admitted = admitRepositoryUrl(parsed.href, ownOrigin);
  if (!admitted.ok) return admitted;
  return {
    ok: true,
    index: {
      url: admitted.url.href,
      ...(credential === undefined ? {} : { credential }),
      ...(raw.name === undefined ? {} : { name: raw.name }),
      ...(raw.explicit === true ? { explicit: true } : {}),
    },
  };
}

function admitTool(
  raw: { readonly index?: RawIndex; readonly extras: readonly RawIndex[] },
  env: PackageSourceEnv,
  tally: RefusalTally,
  ownOrigin: string | undefined,
): PythonToolIndexes {
  const admit = (entry: RawIndex): PythonIndex | undefined => {
    const admitted = admitIndex(entry, env, ownOrigin);
    if (admitted.ok) return admitted.index;
    tally.add(admitted.reason);
    return undefined;
  };
  const index = raw.index === undefined ? undefined : admit(raw.index);
  const extras = raw.extras.flatMap((entry) => admit(entry) ?? []);
  const defaultUnusable = raw.index !== undefined && index === undefined;
  return {
    ...(index === undefined ? {} : { index }),
    extras,
    ...(extras.length < raw.extras.length ? { extraUnusable: true as const } : {}),
    ...(defaultUnusable ? { defaultUnusable: true as const } : {}),
  };
}

function indexConfigured(tool: PythonToolIndexes): boolean {
  return (
    tool.index !== undefined ||
    tool.extras.length > 0 ||
    tool.defaultUnusable === true ||
    tool.extraUnusable === true
  );
}

function indexOwner(pip: boolean, uv: boolean): PythonIndexOwner | undefined {
  if (pip && uv) return "pip-and-uv";
  if (pip) return "pip";
  return uv ? "uv" : undefined;
}

/**
 * The indexes pip and uv use under the person's configuration. A tool with no configured index of
 * its own falls back to the other tool's: in a network that reaches Python packages only through
 * an artifact gateway, a uv that went to the public index because only pip was configured would fail.
 */
export function resolvePythonIndexes(
  files: {
    readonly pip: readonly string[];
    readonly uv: readonly string[];
    readonly refused?: number;
  },
  env: PackageSourceEnv,
  ownOrigin?: string,
): PythonIndexResolution {
  const tally = new RefusalTally();
  // A configuration file that exists but was refused may name the index: none is bound, and the
  // refusal is reported, rather than binding a lower-precedence file's index in its place.
  if ((files.refused ?? 0) > 0) {
    tally.add("document-refused", files.refused);
    return { pip: UNUSABLE_INDEXES, uv: UNUSABLE_INDEXES, refusals: tally.toCounts() };
  }
  const pip = admitTool(pipRawIndexes(files.pip, env), env, tally, ownOrigin);
  const uv = admitTool(uvRawIndexes(files.uv, env), env, tally, ownOrigin);
  const pipConfigured = indexConfigured(pip);
  const uvConfigured = indexConfigured(uv);
  const configuredBy = indexOwner(pipConfigured, uvConfigured);
  return {
    pip: pipConfigured ? pip : uv,
    uv: uvConfigured ? uv : pip,
    ...(configuredBy === undefined ? {} : { configuredBy }),
    refusals: tally.toCounts(),
  };
}
