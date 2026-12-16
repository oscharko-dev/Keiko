// The upstream OpenCode facts every OpenCode script reads: the compiled pins, the upstream release
// list and its version order. It loads no built package, so the weekly watch answer
// (scripts/opencode-release-watch.mjs) runs without an install or a build, while the detailed
// upgrade report (scripts/opencode-upgrade-report.mjs) shares the same requests (#4698 review).
import { readFileSync } from "node:fs";
import { URL } from "node:url";

export const PINS = JSON.parse(
  readFileSync(
    new URL("../../packages/keiko-contracts/src/opencode-runtime-pins.json", import.meta.url),
    "utf8",
  ),
);
export const API_BASE = `https://api.github.com/repos/${PINS.upstream.owner}/${PINS.upstream.repository}`;
export const RAW_BASE = `https://raw.githubusercontent.com/${PINS.upstream.owner}/${PINS.upstream.repository}`;
export const VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;
export function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function requestHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
  };
}

export const request = (deps, url) => deps.fetchFn(url, { headers: requestHeaders(deps.token) });

async function fetched(deps, url) {
  const response = await request(deps, url);
  if (!response.ok) throw new Error(`${url} answered ${String(response.status)}`);
  return response;
}

export const fetchJson = async (deps, url) => (await fetched(deps, url)).json();
export const fetchText = async (deps, url) => (await fetched(deps, url)).text();

const RELEASES_PER_PAGE = 100;
// Upstream lists a few hundred releases; a listing longer than this is not read as complete.
export const RELEASE_PAGE_LIMIT = 20;

/**
 * Every upstream release, page by page. A page shorter than a full one ends the listing; a listing
 * still full at the page limit, or a page that is not a list, fails the run, so an incomplete
 * listing is never read as "current".
 */
async function allReleases(deps) {
  const releases = [];
  for (let page = 1; page <= RELEASE_PAGE_LIMIT; page += 1) {
    const url = `${API_BASE}/releases?per_page=${String(RELEASES_PER_PAGE)}&page=${String(page)}`;
    const entries = await fetchJson(deps, url);
    if (!Array.isArray(entries)) throw new Error(`${url} did not answer a release list`);
    releases.push(...entries);
    if (entries.length < RELEASES_PER_PAGE) return releases;
  }
  throw new Error(
    `upstream lists more than ${String(RELEASE_PAGE_LIMIT * RELEASES_PER_PAGE)} releases; the listing is incomplete`,
  );
}

/**
 * The newest published upstream release when it is newer than the current pin, else `undefined`.
 * Drafts and prereleases never count, and the highest version wins: GitHub's "latest" is the most
 * recently created release, which a backport on an older line would take.
 */
export async function newerUpstreamRelease(deps, current = PINS.pins[0].version) {
  const releases = await allReleases(deps);
  const versions = releases
    .filter((release) => release?.draft === false && release.prerelease === false)
    .map((release) => String(release.tag_name ?? "").replace(/^v/u, ""))
    .filter((version) => VERSION_PATTERN.test(version))
    .sort(compareVersions);
  const newest = versions.at(-1);
  if (newest === undefined) throw new Error("upstream lists no published release version");
  return compareVersions(newest, current) > 0 ? newest : undefined;
}

/** The watch lane's one-line answer: `current`, or `newer=<version>`. */
export async function watchAnswer(deps, current = PINS.pins[0].version) {
  const newer = await newerUpstreamRelease(deps, current);
  return newer === undefined ? "current" : `newer=${newer}`;
}
