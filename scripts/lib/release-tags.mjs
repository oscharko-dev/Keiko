// The files derived from release tags, the support registry history and what takes it over, are only
// as good as the tags of the clone. A clone that lacks the newest tag regenerates them without that
// release and finds nothing stale, while GitHub, which fetches every tag, turns red (#4995). So the
// quick check before a push compares the clone's release tags with the published ones first: those of
// the repository the root manifest names, because `origin` may be a fork that lacks them as well.

import { compareStrings } from "./compare-strings.mjs";
import { parseStableVersion } from "./stable-version.mjs";

const isRelease = (name) => name.startsWith("v") && parseStableVersion(name) !== undefined;

/**
 * The commit of each release tag in `listing`, whose lines are `<object> refs/tags/<name>`. An
 * annotated tag is followed by a line `<commit> refs/tags/<name>^{}`, which names its commit.
 */
export function releaseCommits(listing) {
  const commits = new Map();
  for (const line of listing.split("\n")) {
    const found = /^([0-9a-f]+)\s+refs\/tags\/([^\s^]+)(\^\{\})?$/u.exec(line.trim());
    if (found === null) continue;
    const [, object, name] = found;
    if (isRelease(name)) commits.set(name, object);
  }
  return commits;
}

function differences(local, origin) {
  const names = [...new Set([...local.keys(), ...origin.keys()])].sort(compareStrings);
  return names.flatMap((name) => {
    if (!local.has(name)) return [`missing here: ${name}`];
    if (!origin.has(name)) return [`only here: ${name}`];
    return local.get(name) === origin.get(name) ? [] : [`another commit here: ${name}`];
  });
}

/** Where the releases are published: the manifest's repository, else `origin`. */
export function releaseRepository(manifest) {
  return manifest.repository?.url?.replace(/^git\+/u, "") ?? "origin";
}

/**
 * Why the release tags of this clone cannot be trusted, or nothing when they equal the published
 * ones. `local` and `published` are listings as `git show-ref --tags --dereference` and
 * `git ls-remote --tags <repository>` print them; undefined means Git could not give the listing.
 */
export function releaseTagProblem({ local, published, repository }) {
  if (published === undefined) {
    return `The release tags cannot be compared: git ls-remote --tags ${repository} failed.`;
  }
  const found = differences(releaseCommits(local ?? ""), releaseCommits(published));
  if (found.length === 0) return undefined;
  return [
    `The release tags of this clone differ from those of ${repository}, so files derived from them would be wrong:`,
    ...found.map((entry) => `  ${entry}`),
    `Run: git fetch ${repository} --tags --force (delete a tag that is only here with git tag -d).`,
  ].join("\n");
}
