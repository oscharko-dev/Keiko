import { registryLoginObserver } from "./registry-login-notice.js";
import { RegistryLoginRefusal } from "@oscharko-dev/keiko-security";
import {
  isStableProductVersion as isStableVersion,
  isProductVersion,
} from "@oscharko-dev/keiko-contracts/runtime/version";
export {
  compareProductVersions as compareSemver,
  isStableProductVersion as isStableVersion,
} from "@oscharko-dev/keiko-contracts/runtime/version";
import {
  GatewayResponseBodyValidationError,
  gatewayFetch,
  OutboundHttpEgressError,
  readJsonCapped,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import type {
  PackageSourceCause,
  UpdatePreflightImpactSummary,
  UpdatePreflightPatchNoteSection,
  UpdatePreflightReleaseSummary,
} from "@oscharko-dev/keiko-contracts";
import type { UiHandlerDeps } from "./deps.js";
import {
  packageSourceCauseForError,
  packageSourceCauseForStatus,
} from "./package-source-failure.js";
import { currentGatewayEgressConfig } from "./redaction-secrets.js";
import {
  portableFetchFailureReason,
  type PortableFetchFailureReason,
} from "./update-fetch-failure.js";
import { processServerLogSink } from "./process-log-sink.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import type { NpmPackageSource } from "./repository-relay/npmPackageSource.js";
import {
  registryAuthorization,
  registryEgress,
  updateEgress,
  updateNpmPackageSource,
} from "./package-source-resolution.js";
import {
  releaseRequestFailure,
  releaseResponseFailure,
  type ReleaseFailure,
} from "./update-preflight-release-failure.js";

export const PACKAGE_NAME = "@oscharko-dev/keiko";
// Only `latest` is read. The dist-tags document stays a few bytes however many versions are
// published; the abbreviated packument outgrew its cap at 1.3.2 and every check then reported an
// unreachable registry, so no installation could see a newer release (#3904). The registry is the
// one the person's own npm uses for Keiko's scope (#4877): an artifact gateway's npm group, or the
// public registry when nothing is configured.
const DIST_TAGS_PATH = `-/package/${encodeURIComponent(PACKAGE_NAME)}/dist-tags`;
const MAX_DIST_TAGS_BYTES = 16_384;
// A gateway that does not serve the dist-tags endpoint answers the abbreviated packument instead;
// only its `dist-tags` is read, under a cap far above Keiko's own packument.
const PACKUMENT_PATH = encodeURIComponent(PACKAGE_NAME);
const MAX_PACKUMENT_BYTES = 32 * 1024 * 1024;
const DIST_TAGS_UNSERVED_STATUSES: ReadonlySet<number> = new Set([400, 404, 405, 501]);
const RELEASE_OWNER = "oscharko-dev";
const RELEASE_REPO = "keiko";
const MAX_METADATA_BYTES = 256_000;
const UPDATE_PREFLIGHT_TIMEOUT_MS = 8_000;
const DEFAULT_RELEASE_TITLE_PREFIX = "Keiko";
// The existing metadata byte cap bounds text. Also bound the number of rows the UI can render.
const MAX_RELEASE_NOTE_ENTRIES = 512;

/** Why a registry check produced no usable latest version; closed, body-free. */
export type RegistryCheckFailure =
  | PortableFetchFailureReason
  | "registry-config-refused"
  | "egress-refused"
  | "http-status"
  | "size-exceeded"
  | "json-invalid"
  | "malformed-version";

/** Which registry a check read: npm's public default, a configured one, or none (refused). */
export type RegistrySourceKind = NpmPackageSource["status"];

export interface RegistryOutcome {
  readonly status: "ok" | "unavailable" | "malformed";
  readonly source?: RegistrySourceKind;
  readonly registryHost?: string;
  readonly manualUpdateReason?: string;
  readonly latestVersion?: string;
  readonly warning?: string;
  readonly failure?: RegistryCheckFailure;
  readonly httpStatus?: number;
  readonly sourceCause?: PackageSourceCause;
  // Presence only, never the address or the path: what the registry read had to go through.
  readonly proxyConfigured?: boolean;
  readonly customCaConfigured?: boolean;
}

export interface GitHubReleaseOutcome {
  readonly failureDetails?: ReleaseFailure;
  readonly status: "live" | "unavailable" | "malformed";
  readonly release?: UpdatePreflightReleaseSummary;
  readonly warning?: string;
}

export interface ValidatedGitHubRelease {
  readonly tag: string;
  readonly title: string;
  readonly summary: string;
  readonly notes: readonly string[];
  readonly noteSections: readonly UpdatePreflightPatchNoteSection[];
  readonly notesTruncated?: true;
  readonly url?: string;
  readonly publishedAt?: string;
}

interface NpmDistTags {
  readonly latest?: unknown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStableVersionString(value: unknown): value is string {
  return typeof value === "string" && isStableVersion(value);
}

export function normalizeText(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

export function uniqueStrings(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const normalized = normalizeText(value);
    if (normalized.length === 0 || seen.has(normalized.toLowerCase())) continue;
    seen.add(normalized.toLowerCase());
    out.push(normalized);
  }
  return out;
}

export function boundedReleaseNotes(entries: readonly string[]): {
  readonly notes: readonly string[];
  readonly truncated: boolean;
} {
  const notes: string[] = [];
  let size = 0;
  for (const note of entries) {
    size += Buffer.byteLength(note);
    if (notes.length === MAX_RELEASE_NOTE_ENTRIES || size > MAX_METADATA_BYTES) break;
    notes.push(note);
  }
  return { notes, truncated: notes.length < entries.length };
}

function extractNotes(body: string): readonly string[] {
  const bullets = body
    .split(/\r?\n/u)
    .map((line) => BULLET_PATTERN.exec(line.trim())?.[1])
    .filter((bullet) => bullet !== undefined);
  return uniqueStrings(bullets.length > 0 ? bullets : body.split(/\r?\n\r?\n/u));
}

// The original /^#{2,6}\s+(.+?)\s*#*$/u chained a lazy wildcard capture into a trailing \s*#*
// run anchored on $ — three quantifiers whose character classes all overlap (`.` matches
// whitespace and `#`), so the engine can retry many splits between them. The intermediate
// `/^#{2,6}\s+(.+)$/u` fix removed the trailing run but kept `\s+` directly adjacent to `(.+)$`
// — `.` also matches whitespace, so the boundary between them is still ambiguous (S8786). The
// marker regex below captures nothing past the required leading `\s+`; the body is then read via
// a plain slice, which has no adjacent-quantifier boundary left to be ambiguous about.
const HEADING_MARKER_PATTERN = /^#{2,6}\s+/u;
const SINGLE_CHAR_WHITESPACE_PATTERN = /\s/u;

// Strips a trailing "whitespace-run then hash-run" suffix (mirroring \s*#*$) using a manual
// backward scan instead of a regex. A regex search for \s*#*$ has no leading ^ anchor, so
// String.replace() retries it at every one of the O(n) starting positions inside the body; for a
// body shaped like "<char>" + "#".repeat(n) + "<other char>" every one of those n attempts
// greedily consumes the remaining hashes and then backtracks hash-by-hash looking for `$`, which
// never arrives because of the trailing character — O(n) work repeated at O(n) starting
// positions is O(n^2). Scanning backward from the end once (hashes first, then whitespace
// immediately before them) finds the identical boundary in O(n) with no backtracking.
function stripHeadingTrailingRun(body: string): string {
  let end = body.length;
  while (end > 0 && body.charAt(end - 1) === "#") {
    end -= 1;
  }
  while (end > 0 && SINGLE_CHAR_WHITESPACE_PATTERN.test(body.charAt(end - 1))) {
    end -= 1;
  }
  return body.slice(0, end);
}

function normalizeHeading(line: string): string | undefined {
  const trimmed = line.trim();
  const match = HEADING_MARKER_PATTERN.exec(trimmed);
  if (match === null) return undefined;
  const body = trimmed.slice(match[0].length);
  // Matching identical output to the original's one-character-minimum quirk of the lazy `+`
  // capture when the whole body is itself a trailing-run (e.g. "## ###" still yields "#").
  const stripped = stripHeadingTrailingRun(body);
  return normalizeText(stripped.length === 0 ? body.charAt(0) : stripped);
}

// A bullet starts with a non-whitespace character after its marker, so the separator and
// content cannot backtrack over the same space.
const BULLET_PATTERN = /^[*-]\s+(\S[\s\S]*)$/u;

function extractNoteSections(
  body: string,
  notes: readonly string[],
): readonly UpdatePreflightPatchNoteSection[] {
  const sections: { title: string; bullets: string[] }[] = [];
  const remaining = new Set(notes.map((note) => note.toLowerCase()));
  let current: { title: string; bullets: string[] } | undefined;

  for (const rawLine of body.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const heading = normalizeHeading(line);
    if (heading !== undefined) {
      current = { title: heading, bullets: [] };
      sections.push(current);
      continue;
    }
    const match = BULLET_PATTERN.exec(line);
    if (current === undefined || match?.[1] === undefined) continue;
    const bullet = normalizeText(match[1]);
    if (remaining.delete(bullet.toLowerCase())) current.bullets.push(bullet);
  }

  return sections.filter((section) => section.bullets.length > 0);
}

function optionalGithubUrl(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("https://github.com/") ? value : undefined;
}

function optionalIsoDate(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

function releaseName(raw: Record<string, unknown>, targetVersion: string): string {
  const name = typeof raw.name === "string" ? normalizeText(raw.name) : "";
  return name.length > 0 ? name : `${DEFAULT_RELEASE_TITLE_PREFIX} ${targetVersion}`;
}

function visibleReleaseBody(body: string): string {
  return body.replace(/<details\b[\s\S]*?<\/details>/giu, "");
}

export function validateGitHubRelease(
  raw: unknown,
  targetVersion: string,
): ValidatedGitHubRelease | undefined {
  if (!isRecord(raw)) return undefined;
  const tag = typeof raw.tag_name === "string" ? raw.tag_name.trim() : "";
  if (tag !== `v${targetVersion}`) return undefined;
  const title = releaseName(raw, targetVersion);
  const body = visibleReleaseBody(typeof raw.body === "string" ? raw.body : "");
  const { notes, truncated } = boundedReleaseNotes(extractNotes(body));
  const noteSections = extractNoteSections(body, notes);
  const summary = notes[0] ?? title;
  if (summary.length === 0) return undefined;
  const url = optionalGithubUrl(raw.html_url);
  const publishedAt = optionalIsoDate(raw.published_at);
  return {
    tag,
    title,
    summary,
    notes,
    noteSections,
    ...(truncated ? { notesTruncated: true } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
  };
}

function githubReleaseUnavailable(failureDetails: ReleaseFailure): GitHubReleaseOutcome {
  return {
    failureDetails,
    status: "unavailable",
    warning: "GitHub release metadata is unavailable; bundled release impact will be used.",
  };
}

function githubReleaseMalformed(): GitHubReleaseOutcome {
  return {
    status: "malformed",
    warning: "GitHub release metadata was malformed; bundled release impact will be used.",
  };
}

export function githubReleaseSummary(
  release: ValidatedGitHubRelease,
): UpdatePreflightReleaseSummary {
  const { noteSections, ...projection } = release;
  return {
    source: "github-release",
    ...projection,
    ...(noteSections.length > 0 ? { noteSections } : {}),
  };
}

function registryFailure(error: unknown): RegistryCheckFailure {
  if (error instanceof GatewayResponseBodyValidationError) return error.validation;
  if (error instanceof OutboundHttpEgressError) return "egress-refused";
  return portableFetchFailureReason(error);
}

// Only a source the person configured can ask them for a login.
function statusCause(
  source: NpmPackageSource,
  status: number,
): Pick<RegistryOutcome, "sourceCause"> {
  if (source.status !== "configured" && status !== 429 && status < 500) return {};
  const cause = packageSourceCauseForStatus(
    status,
    source.status === "configured" && source.credential !== undefined,
  );
  return cause === undefined ? {} : { sourceCause: cause };
}

function registryLatest(latest: unknown, currentVersion: string): RegistryOutcome {
  if (!isProductVersion(latest)) {
    return {
      status: "malformed",
      failure: "malformed-version",
      warning: "The update registry returned malformed metadata.",
    };
  }
  if (!isStableVersion(latest)) {
    return {
      status: "ok",
      latestVersion: currentVersion,
      warning: "The registry latest dist-tag currently points to a prerelease and was ignored.",
    };
  }
  return { status: "ok", latestVersion: latest };
}

interface RegistryRead {
  readonly deps: UiHandlerDeps;
  readonly source: Extract<NpmPackageSource, { readonly registryUrl: string }>;
  readonly correlationId: string | undefined;
}

function readRegistryDocument(
  read: RegistryRead,
  path: string,
  accept: string,
  maxBytes: number,
): Promise<Response> {
  const { deps, source } = read;
  const credential = source.status === "configured" ? source.credential : undefined;
  return gatewayFetch(`${source.registryUrl}${path}`, {
    method: "GET",
    headers: {
      Accept: accept,
      ...registryAuthorization(credential),
    },
    fetchImpl: deps.gatewayReadinessFetch,
    log: deps.activityLog ?? processServerLogSink(),
    logContext: { correlationId: read.correlationId ?? UNKNOWN_CORRELATION_ID },
    timeoutMs: UPDATE_PREFLIGHT_TIMEOUT_MS,
    maxResponseBytes: maxBytes,
    egress: {
      ...registryEgress(currentGatewayEgressConfig(deps), source),
      ...(credential !== undefined && source.registryUrl.startsWith("http:")
        ? { registryLogin: registryLoginObserver(deps, source.registryUrl, read.correlationId) }
        : {}),
    },
  });
}

/**
 * The `latest` dist-tag: from the dist-tags endpoint, or, when a configured gateway does not serve
 * that endpoint, from the abbreviated packument's `dist-tags`.
 */
async function readLatestTag(
  read: RegistryRead,
): Promise<{ readonly response: Response; readonly latest?: unknown }> {
  const tags = await readRegistryDocument(
    read,
    DIST_TAGS_PATH,
    "application/json",
    MAX_DIST_TAGS_BYTES,
  );
  if (tags.ok) {
    const json = (await readJsonCapped(tags, MAX_DIST_TAGS_BYTES)) as NpmDistTags | null;
    return { response: tags, latest: json?.latest };
  }
  if (read.source.status !== "configured" || !DIST_TAGS_UNSERVED_STATUSES.has(tags.status))
    return { response: tags };
  await tags.body?.cancel();
  const packument = await readRegistryDocument(
    read,
    PACKUMENT_PATH,
    "application/vnd.npm.install-v1+json",
    MAX_PACKUMENT_BYTES,
  );
  if (!packument.ok) return { response: packument };
  const json = (await readJsonCapped(packument, MAX_PACKUMENT_BYTES)) as {
    readonly "dist-tags"?: NpmDistTags;
  } | null;
  return { response: packument, latest: json?.["dist-tags"]?.latest };
}

export function registryRouteFlags(
  deps: UiHandlerDeps,
): Pick<RegistryOutcome, "proxyConfigured" | "customCaConfigured"> {
  const egress = currentGatewayEgressConfig(deps);
  return {
    proxyConfigured: egress?.httpsProxy !== undefined || egress?.httpProxy !== undefined,
    customCaConfigured: egress?.caBundlePath !== undefined,
  };
}

export async function fetchRegistryLatestVersion(
  deps: UiHandlerDeps,
  currentVersion: string,
  correlationId?: string,
): Promise<RegistryOutcome> {
  const source = updateNpmPackageSource(deps.env);
  if (source.status === "refused")
    return {
      status: "unavailable",
      source: "refused",
      failure: "registry-config-refused",
      warning:
        source.manualUpdateReason ?? "The configured npm registry for Keiko could not be used.",
    };
  const registryHost = new URL(source.registryUrl).host;
  try {
    const { response, latest } = await readLatestTag({ deps, source, correlationId });
    if (!response.ok) {
      return {
        status: "unavailable",
        source: source.status,
        registryHost,
        failure: "http-status",
        httpStatus: response.status,
        ...statusCause(source, response.status),
        warning: "The update registry did not return package metadata.",
      };
    }
    return {
      ...registryLatest(latest, currentVersion),
      registryHost,
      source: source.status,
      ...(source.manualUpdateReason === undefined
        ? {}
        : { manualUpdateReason: source.manualUpdateReason }),
    };
  } catch (error) {
    return { ...thrownOutcome(source.status, error), registryHost };
  }
}

// An answer that could not be read is not an unreachable source.
function thrownOutcome(source: RegistrySourceKind, error: unknown): RegistryOutcome {
  if (error instanceof RegistryLoginRefusal)
    return {
      status: "unavailable",
      source,
      failure: "registry-config-refused",
      warning: error.message,
    };
  const failure = registryFailure(error);
  if (failure === "json-invalid") {
    return {
      status: "malformed",
      source,
      failure,
      warning: "The update registry returned malformed metadata.",
    };
  }
  const cause = failure === "size-exceeded" ? undefined : packageSourceCauseForError(error);
  return {
    status: "unavailable",
    source,
    failure,
    ...(cause === undefined ? {} : { sourceCause: cause }),
    warning: "The update registry could not be reached.",
  };
}

function githubReleaseUrl(targetVersion: string): string {
  return `https://api.github.com/repos/${RELEASE_OWNER}/${RELEASE_REPO}/releases/tags/v${targetVersion}`;
}

export async function fetchGitHubRelease(
  deps: UiHandlerDeps,
  targetVersion: string,
  correlationId?: string,
): Promise<GitHubReleaseOutcome> {
  try {
    const response = await gatewayFetch(githubReleaseUrl(targetVersion), {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": DEFAULT_RELEASE_TITLE_PREFIX,
      },
      fetchImpl: deps.gatewayReadinessFetch,
      log: deps.activityLog ?? processServerLogSink(),
      logContext: { correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
      timeoutMs: UPDATE_PREFLIGHT_TIMEOUT_MS,
      maxResponseBytes: MAX_METADATA_BYTES,
      egress: updateEgress(currentGatewayEgressConfig(deps)),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return githubReleaseUnavailable(releaseResponseFailure(response, "github"));
    }
    const validated = validateGitHubRelease(
      await readJsonCapped(response, MAX_METADATA_BYTES),
      targetVersion,
    );
    if (validated === undefined) {
      return githubReleaseMalformed();
    }
    return { status: "live", release: githubReleaseSummary(validated) };
  } catch (error) {
    return githubReleaseUnavailable(releaseRequestFailure(error, "github"));
  }
}

export function fallbackReleaseFromImpact(
  targetVersion: string,
  impact: UpdatePreflightImpactSummary | undefined,
): UpdatePreflightReleaseSummary | undefined {
  const targetEntries =
    impact?.entries.filter((entry) => entry.packageVersion === targetVersion) ?? [];
  const latest = targetEntries.at(-1);
  if (latest === undefined) return undefined;
  const { notes, truncated } = boundedReleaseNotes(
    uniqueStrings(targetEntries.flatMap((entry) => entry.releaseNoteBullets)),
  );
  return {
    source: "bundled-catalog",
    tag: latest.releaseTag,
    title: `${DEFAULT_RELEASE_TITLE_PREFIX} ${targetVersion}`,
    summary: latest.summary,
    notes,
    ...(truncated ? { notesTruncated: true } : {}),
  };
}
