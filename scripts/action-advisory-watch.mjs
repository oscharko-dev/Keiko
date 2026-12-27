#!/usr/bin/env node
// Asks once a day whether a GitHub Action this repository pins has a published security advisory
// (.github/workflows/osv-scanner.yml, job `action-advisories`).
//
// Dependabot raises alerts only for actions referenced by a semantic version, never for one pinned
// by commit SHA, and every action here is pinned by SHA. The fix for GHSA-r4rr-x8p7-qv2x in
// codeql-action arrived as an ordinary version bump that names it only in its release notes.
//
// Two sources, because neither holds everything: the GitHub Advisory Database (reviewed advisories)
// and the advisories each action's own repository published, which can be absent from the database.
// Affected pins keep one tracking issue open; the first clean run closes it. A source that cannot
// answer fails the job and writes nothing. The issue carries names, versions and advisory ids only.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import semver from "semver";

import { collectWorkflowPins, defaultSeams } from "./check-dependency-currency.mjs";
import { close, restApi, upsert } from "./opencode-release-watch-issue.mjs";

export const ADVISORY_MARKER = "<!-- keiko-action-advisories -->";
const TITLE = "A pinned GitHub Action has a published security advisory";
const PAGE_SIZE = 100;
const ADVISORY_ID = /^GHSA(-[0-9a-z]{4}){3}$/u;

/** Every pinned action with the version its comment names; a pin without one cannot be judged. */
export function pinnedVersions(files) {
  const pinned = [];
  for (const [repository, seen] of collectWorkflowPins(files).pins) {
    for (const key of seen.keys()) {
      const version = semver.valid(key.split(" ")[1]);
      if (version === null) throw new Error(`${repository} is pinned without a version comment`);
      pinned.push({ repository, version });
    }
  }
  if (pinned.length === 0) throw new Error("no pinned action was found");
  return pinned;
}

async function advisoryList(api, path) {
  const entries = await api("GET", path);
  if (!Array.isArray(entries)) throw new Error(`${path} did not answer with a list`);
  // Both listings are filtered; a full page means the filter failed or the answer is incomplete.
  if (entries.length >= PAGE_SIZE) throw new Error(`${path} answered with a full page`);
  return entries;
}

/**
 * An unreadable range counts as affected, so a person looks instead of nobody. GitHub writes one range
 * as at most a lower and an upper bound. A list with two bounds of one kind, or with bounds no version
 * meets together, describes two release lines, which semver would read as "all of them at once".
 */
function covers(vulnerability, version) {
  const bounds = String(vulnerability?.vulnerable_version_range ?? "").split(",");
  const kinds = bounds.map((bound) => /^\s*[<>]?/u.exec(bound)[0].trim());
  const range = semver.validRange(bounds.join(" "));
  if (range === null || new Set(kinds).size !== kinds.length) return true;
  if (semver.minVersion(range) === null) return true;
  return semver.satisfies(version, range);
}

/** `base` is where the source shows its advisories: a repository does not show the database's. */
function finding({ repository, version }, advisory, base) {
  const id = advisory?.ghsa_id;
  if (!ADVISORY_ID.test(String(id))) throw new Error("an advisory has no valid id");
  return { repository, version, id, url: `https://github.com/${base}/${id}` };
}

/**
 * An advisory for another package of the same repository says nothing about its action. Only an
 * entry that names another ecosystem and a package unlike the action's own name is left out: a
 * publisher may file an advisory for a JavaScript action under npm, and the package of `codeql-action`
 * is called `codeql` there.
 */
function concernsAction(vulnerability, repository) {
  const ecosystem = vulnerability?.package?.ecosystem ?? "";
  const name = (vulnerability?.package?.name ?? "").toLowerCase();
  if (["", "actions", "other"].includes(ecosystem) || name === "") return true;
  const action = repository.split("/")[1].toLowerCase();
  return name.includes(action) || action.includes(name);
}

async function repositoryFindings(api, pin) {
  const path = `repos/${pin.repository}/security-advisories?state=published&per_page=${String(PAGE_SIZE)}`;
  return (await advisoryList(api, path))
    .filter((advisory) => {
      const vulnerabilities = advisory?.vulnerabilities ?? [];
      return (
        vulnerabilities.length === 0 ||
        vulnerabilities.some(
          (vulnerability) =>
            concernsAction(vulnerability, pin.repository) && covers(vulnerability, pin.version),
        )
      );
    })
    .map((advisory) => finding(pin, advisory, `${pin.repository}/security/advisories`));
}

/** The database judges the version itself, so its answer is taken as it is. */
async function databaseFindings(api, pin) {
  const affects = encodeURIComponent(`${pin.repository}@${pin.version}`);
  const path = `advisories?ecosystem=actions&affects=${affects}&per_page=${String(PAGE_SIZE)}`;
  return (await advisoryList(api, path))
    .filter((advisory) => (advisory?.withdrawn_at ?? null) === null)
    .map((advisory) => finding(pin, advisory, "advisories"));
}

/** Every advisory that covers a pinned version, once, in a stable order. */
export async function affectedPins(api, pinned) {
  // Independent reads; the order of the answers stays, so the repository's link wins over the database's.
  const answers = await Promise.all(
    pinned.flatMap((pin) => [databaseFindings(api, pin), repositoryFindings(api, pin)]),
  );
  const found = new Map(
    answers.flat().map((entry) => [`${entry.repository} ${entry.version} ${entry.id}`, entry]),
  );
  return [...found.keys()]
    .sort((left, right) => left.localeCompare(right))
    .map((key) => found.get(key));
}

export function issueBody(findings) {
  return [
    ADVISORY_MARKER,
    "A published security advisory covers a version this repository pins. Move the pin to a fixed",
    "release. If the advisory does not apply here, say why in a comment: the daily watch rewrites",
    "this text, and closes the issue once no pin is affected.",
    "",
    ...findings.map(
      ({ repository, version, id, url }) => `- \`${repository}\` ${version}: [${id}](${url})`,
    ),
    "",
  ].join("\n");
}

export async function watch({ files, globalApi, issueApi }) {
  const pinned = pinnedVersions(files);
  const findings = await affectedPins(globalApi, pinned);
  const outcome =
    findings.length > 0
      ? await upsert(issueApi, {
          title: TITLE,
          body: issueBody(findings),
          marker: ADVISORY_MARKER,
        })
      : await close(issueApi, {
          comment: "No pinned action is covered by a published advisory any more.",
          marker: ADVISORY_MARKER,
        });
  return `${String(pinned.length)} pinned actions, ${String(findings.length)} advisories, issue: ${outcome.action}`;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const line = await watch({
      files: defaultSeams().readWorkflows(),
      globalApi: restApi(process.env, "global"),
      issueApi: restApi(process.env),
    });
    console.log(`action-advisory-watch: ${line}`);
  } catch (error) {
    console.error(
      `action-advisory-watch: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
