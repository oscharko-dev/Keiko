import type { RepositoryEcosystem } from "./repositoryRelayTargets.js";

/**
 * The request paths the repository relay (#4522) forwards. A run asks for a repository file; the
 * relay turns the path into one upstream path, and only for a shape the ecosystem's own clients
 * produce. Nothing is decoded and nothing is normalised: a path either is one of these shapes or is
 * refused, so an encoded slash, a dot segment, an absolute URL or a query cannot move a request
 * outside the repository's base path.
 */
export const REPOSITORY_PATH_MAX_CHARS = 1024;
export const REPOSITORY_PATH_MAX_SEGMENTS = 32;

export type RepositoryPathKind =
  | "maven-text"
  | "maven-binary"
  | "npm-packument"
  | "npm-tarball"
  | "pypi-index"
  | "pypi-metadata"
  | "pypi-file";

/** The kinds whose body streams to the run; every other kind is text, read whole and scanned. */
export const BINARY_REPOSITORY_PATH_KINDS: ReadonlySet<RepositoryPathKind> = new Set([
  "maven-binary",
  "npm-tarball",
  "pypi-file",
]);

export type RepositoryPathRefusal = "path-invalid" | "path-too-long" | "path-unsupported";

export type RepositoryPathAdmission =
  | {
      readonly ok: true;
      readonly kind: RepositoryPathKind;
      /** Relative to the repository's base URL; no leading slash. */
      readonly upstreamPath: string;
    }
  | { readonly ok: false; readonly reason: RepositoryPathRefusal };

const MAVEN_SEGMENT = /^[A-Za-z0-9._+~@-]{1,200}$/u;
const NPM_NAME = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,213}$/u;
const NPM_SCOPE = /^@[A-Za-z0-9][A-Za-z0-9._~-]{0,213}$/u;
const NPM_TARBALL_FILE = /^[A-Za-z0-9][A-Za-z0-9._+~-]{0,200}\.tgz$/u;
const ENCODED_SLASH = /%2f/giu;
// Files a Maven client reads as text: POMs, metadata, Gradle module metadata, checksums, signatures.
const MAVEN_TEXT_FILE = /\.(?:pom|xml|module|json|txt|properties|sha1|sha256|sha512|md5|asc)$/iu;

function isDotOnly(segment: string): boolean {
  return /^\.+$/u.test(segment);
}

function mavenPath(path: string): RepositoryPathAdmission {
  const segments = path.split("/");
  if (segments.some((segment) => !MAVEN_SEGMENT.test(segment) || isDotOnly(segment)))
    return { ok: false, reason: "path-invalid" };
  const file = segments.at(-1) ?? "";
  // A repository file has an extension; a directory request is not one.
  if (!file.includes(".") || segments.length < 2) return { ok: false, reason: "path-unsupported" };
  return {
    ok: true,
    kind: MAVEN_TEXT_FILE.test(file) ? "maven-text" : "maven-binary",
    upstreamPath: path,
  };
}

function npmPackageName(segments: readonly string[]): string | undefined {
  const [first, second] = segments;
  if (first === undefined) return undefined;
  if (first.startsWith("@"))
    return second !== undefined && NPM_SCOPE.test(first) && NPM_NAME.test(second)
      ? `${first}/${second}`
      : undefined;
  return NPM_NAME.test(first) ? first : undefined;
}

// A scoped packument is requested as `@scope%2fname`, the one encoded character npm clients send.
function npmPackument(path: string): RepositoryPathAdmission | undefined {
  const encoded = /^(@[^/%]+)%2f([^/%]+)$/iu.exec(path);
  const name =
    encoded === null
      ? npmPackageName(path.split("/"))
      : npmPackageName([encoded[1] ?? "", encoded[2] ?? ""]);
  // For a plain path the name must be the whole path: `pkg/extra` names `pkg` and is not a packument.
  if (name === undefined || (encoded === null && name !== path)) return undefined;
  return { ok: true, kind: "npm-packument", upstreamPath: name.replaceAll("/", "%2F") };
}

// `name/-/name-1.0.0.tgz`, `@scope/name/-/name-1.0.0.tgz`, and the `@scope/name-1.0.0.tgz` file path
// some registries put after the `-` directory.
function npmTarball(segments: readonly string[]): RepositoryPathAdmission | undefined {
  const marker = segments.indexOf("-");
  if (marker < 1 || marker > 2) return undefined;
  const name = npmPackageName(segments.slice(0, marker));
  // The name is everything before the `-` directory: `pkg/extra/-/pkg-1.0.0.tgz` names no package.
  if (name?.split("/").length !== marker) return undefined;
  return isTarballFile(segments.slice(marker + 1))
    ? { ok: true, kind: "npm-tarball", upstreamPath: segments.join("/") }
    : undefined;
}

// The file after the `-` directory: `name-1.0.0.tgz`, or `@scope/name-1.0.0.tgz`.
function isTarballFile(file: readonly string[]): boolean {
  const last = file.at(-1);
  if (last === undefined || !NPM_TARBALL_FILE.test(last)) return false;
  return file.length === 1 || (file.length === 2 && NPM_SCOPE.test(file[0] ?? ""));
}

// The one encoded character an npm client sends is the slash of a scoped packument name.
function npmPath(path: string): RepositoryPathAdmission {
  if (path.replaceAll(ENCODED_SLASH, "").includes("%"))
    return { ok: false, reason: "path-invalid" };
  const segments = path.split("/");
  const admitted =
    segments.includes("-") && !path.includes("%") ? npmTarball(segments) : npmPackument(path);
  return admitted ?? { ok: false, reason: "path-unsupported" };
}

/** What every ecosystem refuses first: an empty, absolute, directory, dotted or oversized path. */
function pathShapeRefusal(rawPath: string): RepositoryPathRefusal | undefined {
  if (rawPath === "" || rawPath.startsWith("/") || rawPath.endsWith("/")) return "path-invalid";
  const segments = rawPath.split("/");
  if (segments.length > REPOSITORY_PATH_MAX_SEGMENTS) return "path-too-long";
  return segments.some((segment) => segment === "" || isDotOnly(segment))
    ? "path-invalid"
    : undefined;
}

/**
 * A tarball a lockfile pins on the registry's own URL. Once npm moves such a URL onto the relay
 * (`replace-registry-host`), it keeps the URL's path, so the registry's own base path stands in
 * front of the tarball path (#4491): `repository/npm-group/pkg/-/pkg-1.0.0.tgz` for a registry at
 * `.../repository/npm-group/`. Only a tarball shape right under that base path is admitted.
 */
function lockfileTarball(path: string, basePath: string): RepositoryPathAdmission | undefined {
  if (basePath === "" || !path.startsWith(basePath) || path.includes("%")) return undefined;
  return npmTarball(path.slice(basePath.length).split("/"));
}

// A project name as PEP 503 normalises it, and in the spellings clients send before normalising.
const PYPI_PROJECT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/u;
const PYPI_SEGMENT = /^[A-Za-z0-9._+~@!=-]{1,200}$/u;
// The files an index links to: wheels, source distributions and the legacy formats pip still reads.
const PYPI_DISTRIBUTION = /\.(?:whl|tar\.gz|zip|tar\.bz2|tar\.xz|tgz|egg)$/iu;

/**
 * A Python index request (#4877). The binding's base is the folder that holds the index (for
 * `https://nexus/repository/pypi/simple/` it is `.../pypi/`, `indexPath` is `simple/`), so the
 * relative file links an index page carries (`../../packages/...`) stay below the binding. A page is
 * `<indexPath><project>/`; a file is any path whose last segment is a distribution, or its PEP 658
 * `.metadata` sibling.
 */
function pypiPath(rawPath: string, indexPath: string): RepositoryPathAdmission {
  const trailing = rawPath.endsWith("/");
  const page = trailing ? rawPath.slice(0, -1) : rawPath;
  const refusal = pathShapeRefusal(page);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  const segments = page.split("/");
  if (segments.some((segment) => !PYPI_SEGMENT.test(segment)))
    return { ok: false, reason: "path-invalid" };
  const file = trailing ? undefined : pypiFile(page, segments.at(-1) ?? "");
  if (file !== undefined) return file;
  const project = page.startsWith(indexPath) ? page.slice(indexPath.length) : "";
  return PYPI_PROJECT.test(project)
    ? { ok: true, kind: "pypi-index", upstreamPath: `${indexPath}${project}/` }
    : { ok: false, reason: "path-unsupported" };
}

function pypiFile(page: string, file: string): RepositoryPathAdmission | undefined {
  if (file.endsWith(".metadata") && PYPI_DISTRIBUTION.test(file.slice(0, -".metadata".length)))
    return { ok: true, kind: "pypi-metadata", upstreamPath: page };
  return PYPI_DISTRIBUTION.test(file)
    ? { ok: true, kind: "pypi-file", upstreamPath: page }
    : undefined;
}

/**
 * The upstream path of a repository request, or why it is refused. `rawPath` is the path as it was
 * sent, after the relay's own prefix and without its query: encoded characters are still encoded.
 * `upstreamBasePath` is the repository's own base path as its URL normalises it, without the
 * leading slash (`repository/npm-group/`, or empty for a registry at the root). `pypiIndexPath` is
 * a Python binding's index folder below its base (`simple/`).
 */
export function admitRepositoryPath(
  ecosystem: RepositoryEcosystem,
  rawPath: string,
  upstreamBasePath = "",
  pypiIndexPath = "",
): RepositoryPathAdmission {
  // Count every wire character before PyPI strips the optional index slash.
  if (rawPath.length > REPOSITORY_PATH_MAX_CHARS) return { ok: false, reason: "path-too-long" };
  if (ecosystem === "pypi") return pypiPath(rawPath, pypiIndexPath);
  const refusal = pathShapeRefusal(rawPath);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  if (ecosystem === "maven") return mavenPath(rawPath);
  return lockfileTarball(rawPath, upstreamBasePath) ?? npmPath(rawPath);
}
