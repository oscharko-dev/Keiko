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
  readJsonCapped,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import type {
  UpdatePreflightImpactSummary,
  UpdatePreflightPatchNoteSection,
  UpdatePreflightReleaseSummary,
} from "@oscharko-dev/keiko-contracts";
import type { UiHandlerDeps } from "./deps.js";
import { currentGatewayEgressConfig } from "./redaction-secrets.js";
import {
  portableFetchFailureReason,
  type PortableFetchFailureReason,
} from "./update-fetch-failure.js";
import { processServerLogSink } from "./process-log-sink.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";

export const PACKAGE_NAME = "@oscharko-dev/keiko";
// Only `latest` is read. The dist-tags document stays a few bytes however many versions are
// published; the abbreviated packument outgrew its cap at 1.3.2 and every check then reported an
// unreachable registry, so no installation could see a newer release (#3904).
const REGISTRY_DIST_TAGS_URL = `https://registry.npmjs.org/-/package/${encodeURIComponent(PACKAGE_NAME)}/dist-tags`;
const MAX_DIST_TAGS_BYTES = 16_384;
const RELEASE_OWNER = "oscharko-dev";
const RELEASE_REPO = "keiko";
const MAX_METADATA_BYTES = 256_000;
const UPDATE_PREFLIGHT_TIMEOUT_MS = 8_000;
const DEFAULT_RELEASE_TITLE_PREFIX = "Keiko";
export const BULLET_LIMIT = 12;

/** Why a registry check produced no usable latest version; closed, body-free. */
export type RegistryCheckFailure =
  | PortableFetchFailureReason
  | "http-status"
  | "size-exceeded"
  | "json-invalid"
  | "malformed-version";

export interface RegistryOutcome {
  readonly status: "ok" | "unavailable" | "malformed";
  readonly latestVersion?: string;
  readonly warning?: string;
  readonly failure?: RegistryCheckFailure;
  readonly httpStatus?: number;
}

export interface GitHubReleaseOutcome {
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

function extractNotes(body: string): readonly string[] {
  const bullets = body
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => /^[*-]\s+/u.test(line))
    .map((line) => normalizeText(line.replace(/^[*-]\s+/u, "")));
  if (bullets.length > 0) {
    return uniqueStrings(bullets).slice(0, BULLET_LIMIT);
  }
  const paragraphs = body
    .split(/\r?\n\r?\n/u)
    .map((paragraph) => normalizeText(paragraph))
    .filter((paragraph) => paragraph.length > 0);
  return paragraphs.slice(0, Math.min(paragraphs.length, BULLET_LIMIT));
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

function extractNoteSections(body: string): readonly UpdatePreflightPatchNoteSection[] {
  const sections: { title: string; bullets: string[] }[] = [];
  const seen = new Set<string>();
  let current: { title: string; bullets: string[] } | undefined;
  let total = 0;

  for (const rawLine of body.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const heading = normalizeHeading(line);
    if (heading !== undefined) {
      current = { title: heading, bullets: [] };
      sections.push(current);
      continue;
    }
    // \s+ immediately followed by (.+)$ overlaps ("." matches whitespace too), which is the
    // shape SonarCloud's S8786 flags; requiring the captured content to start with a non-
    // whitespace character (\S) removes the overlap deterministically. Every line reaching this
    // point is already trimmed (see `rawLine.trim()` above), so \s+ can never consume all the
    // way to the end of `line` — the one input shape where this would differ from the original
    // (a bullet marker followed only by whitespace) cannot occur here.
    const bulletMatch = /^[*-]\s+(\S.*)$/u.exec(line);
    if (bulletMatch === null || current === undefined || total >= BULLET_LIMIT) continue;
    const bullet = normalizeText(bulletMatch[1] ?? "");
    const key = bullet.toLowerCase();
    if (bullet.length === 0 || seen.has(key)) continue;
    seen.add(key);
    current.bullets.push(bullet);
    total += 1;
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
  const notes = extractNotes(body);
  const noteSections = extractNoteSections(body);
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
    ...(url !== undefined ? { url } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
  };
}

function githubReleaseUnavailable(): GitHubReleaseOutcome {
  return {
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

function liveGithubRelease(release: ValidatedGitHubRelease): GitHubReleaseOutcome {
  return {
    status: "live",
    release: {
      source: "github-release",
      tag: release.tag,
      title: release.title,
      summary: release.summary,
      notes: release.notes,
      ...(release.noteSections.length > 0 ? { noteSections: release.noteSections } : {}),
      ...(release.url !== undefined ? { url: release.url } : {}),
      ...(release.publishedAt !== undefined ? { publishedAt: release.publishedAt } : {}),
    },
  };
}

function registryFailure(error: unknown): RegistryCheckFailure {
  if (error instanceof GatewayResponseBodyValidationError) return error.validation;
  return portableFetchFailureReason(error);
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

export async function fetchRegistryLatestVersion(
  deps: UiHandlerDeps,
  currentVersion: string,
  correlationId?: string,
): Promise<RegistryOutcome> {
  try {
    const response = await gatewayFetch(REGISTRY_DIST_TAGS_URL, {
      method: "GET",
      headers: { Accept: "application/json" },
      fetchImpl: deps.gatewayReadinessFetch,
      log: deps.activityLog ?? processServerLogSink(),
      logContext: { correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
      timeoutMs: UPDATE_PREFLIGHT_TIMEOUT_MS,
      maxResponseBytes: MAX_DIST_TAGS_BYTES,
      egress: currentGatewayEgressConfig(deps),
    });
    if (!response.ok) {
      return {
        status: "unavailable",
        failure: "http-status",
        httpStatus: response.status,
        warning: "The update registry did not return package metadata.",
      };
    }
    const json = (await readJsonCapped(response, MAX_DIST_TAGS_BYTES)) as NpmDistTags | null;
    return registryLatest(json?.latest, currentVersion);
  } catch (error) {
    const failure = registryFailure(error);
    return failure === "json-invalid"
      ? {
          status: "malformed",
          failure,
          warning: "The update registry returned malformed metadata.",
        }
      : { status: "unavailable", failure, warning: "The update registry could not be reached." };
  }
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
      egress: currentGatewayEgressConfig(deps),
    });
    if (!response.ok) {
      return githubReleaseUnavailable();
    }
    const validated = validateGitHubRelease(
      await readJsonCapped(response, MAX_METADATA_BYTES),
      targetVersion,
    );
    if (validated === undefined) {
      return githubReleaseMalformed();
    }
    return liveGithubRelease(validated);
  } catch {
    return githubReleaseUnavailable();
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
  return {
    source: "bundled-catalog",
    tag: latest.releaseTag,
    title: `${DEFAULT_RELEASE_TITLE_PREFIX} ${targetVersion}`,
    summary: latest.summary,
    notes: uniqueStrings(targetEntries.flatMap((entry) => entry.releaseNoteBullets)),
  };
}
