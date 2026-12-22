#!/usr/bin/env node
// The one tracking issue of a scheduled watch: the OpenCode release watch calls it as a CLI
// (.github/workflows/opencode-release-watch.yml), the action advisory watch imports it with its own
// marker (scripts/action-advisory-watch.mjs).
// Every write goes through one lookup that binds the target to an issue the workflow itself owns:
// open, opened by the workflow's own account, and carrying the marker as the body's first line.
// More than one such issue is ambiguous and fails; an issue that only mentions the marker, or was
// opened by anyone else, is never edited or closed.
//
//   upsert --title <title> --body-file <path>   Edits the owned issue, or files it when none exists.
//   close --comment <text>                     Closes the owned issue, when one exists.
//
// Needs GH_TOKEN and GITHUB_REPOSITORY; GITHUB_API_URL defaults to https://api.github.com.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const WATCH_MARKER = "<!-- keiko-opencode-upgrade-available -->";
/** The account GITHUB_TOKEN writes as. */
export const WATCH_AUTHOR = "github-actions[bot]";
const PAGE_SIZE = 100;
const PAGE_LIMIT = 20;

/** Whether an issue listing entry is the tracking issue of the watch that owns `marker`. */
export function ownedWatchIssue(entry, marker = WATCH_MARKER) {
  return (
    entry !== null &&
    typeof entry === "object" &&
    entry.pull_request === undefined &&
    entry.state === "open" &&
    entry.user?.login === WATCH_AUTHOR &&
    typeof entry.body === "string" &&
    entry.body.split(/\r?\n/u, 1)[0] === marker &&
    Number.isSafeInteger(entry.number)
  );
}

async function issuePage(api, page) {
  const entries = await api(
    "GET",
    `issues?state=open&creator=${encodeURIComponent(WATCH_AUTHOR)}&per_page=${PAGE_SIZE}&page=${page}`,
  );
  if (!Array.isArray(entries)) throw new Error("the issue listing did not answer with a list");
  return entries;
}

/**
 * The one owned tracking issue's number, or undefined when there is none. Fails on an incomplete
 * listing and on more than one owned issue, so no write ever lands on a guess.
 */
export async function ownedWatchIssueNumber(api, marker = WATCH_MARKER) {
  const owned = [];
  for (let page = 1; page <= PAGE_LIMIT; page += 1) {
    const entries = await issuePage(api, page);
    owned.push(...entries.filter((entry) => ownedWatchIssue(entry, marker)));
    if (entries.length < PAGE_SIZE) {
      if (owned.length > 1) {
        throw new Error(
          `${owned.length} open issues carry the watch marker; close all but one by hand`,
        );
      }
      return owned[0]?.number;
    }
  }
  throw new Error("the issue listing is longer than the watch reads; nothing was written");
}

export async function upsert(api, { title, body, marker = WATCH_MARKER }) {
  if (!body.startsWith(`${marker}\n`)) throw new Error("the body must start with the marker");
  const number = await ownedWatchIssueNumber(api, marker);
  if (number === undefined) {
    const created = await api("POST", "issues", { title, body });
    return { action: "created", number: created.number };
  }
  await api("PATCH", `issues/${number}`, { title, body });
  return { action: "updated", number };
}

export async function close(api, { comment, marker = WATCH_MARKER }) {
  const number = await ownedWatchIssueNumber(api, marker);
  if (number === undefined) return { action: "none" };
  await api("POST", `issues/${number}/comments`, { body: comment });
  await api("PATCH", `issues/${number}`, { state: "closed", state_reason: "completed" });
  return { action: "closed", number };
}

/** A JSON client for this repository's REST paths, or for the whole API with `scope: "global"`. */
export function restApi(env, scope = "repository") {
  const token = env.GH_TOKEN;
  const repository = env.GITHUB_REPOSITORY;
  if (!token || !/^[\w.-]+\/[\w.-]+$/u.test(repository ?? "")) {
    throw new Error("GH_TOKEN and GITHUB_REPOSITORY are required");
  }
  const root = `${env.GITHUB_API_URL ?? "https://api.github.com"}/`;
  const base = scope === "global" ? root : `${root}repos/${repository}/`;
  return async (method, path, body) => {
    const response = await globalThis.fetch(`${base}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${method} ${path}`);
    return response.json();
  };
}

function flags(args) {
  const parsed = {};
  for (let index = 0; index < args.length; index += 2) {
    const [name, value] = [args[index], args[index + 1]];
    if (!name?.startsWith("--") || value === undefined) {
      throw new TypeError(`unexpected argument ${name}`);
    }
    parsed[name.slice(2)] = value;
  }
  return parsed;
}

export async function main(argv, api, print = console.log) {
  const [command, ...rest] = argv;
  const options = flags(rest);
  if (command === "upsert" && options.title !== undefined && options["body-file"] !== undefined) {
    const body = readFileSync(options["body-file"], "utf8");
    const result = await upsert(api, { title: options.title, body });
    print(`${result.action} #${result.number}`);
    return 0;
  }
  if (command === "close" && options.comment !== undefined) {
    const result = await close(api, { comment: options.comment });
    print(result.action === "none" ? "no open watch issue" : `closed #${result.number}`);
    return 0;
  }
  print(
    "usage: opencode-release-watch-issue.mjs upsert --title <t> --body-file <p> | close --comment <c>",
  );
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = await main(process.argv.slice(2), restApi(process.env));
  } catch (error) {
    console.error(
      `opencode-release-watch-issue: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
