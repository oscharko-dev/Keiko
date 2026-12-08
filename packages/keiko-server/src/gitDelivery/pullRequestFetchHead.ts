// The commit a pull request checkout's fetch brought in, read from the fetch's own record so that
// a fetch run by anything else in the meantime (an editor's background fetch, a second terminal)
// can never hand the new branch another commit. Git writes FETCH_HEAD once per fetch; after the
// checkout's fetch of one explicit refspec it holds exactly one line for that pull request's head.

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import type { GitProcessResult } from "../gitRoutes.js";

/**
 * The commit FETCH_HEAD names for `refs/pull/<number>/head`, or undefined when the record holds
 * anything else: another ref, more than one line, or a line Git marked as not for merge.
 */
export function pullRequestHeadFromFetchHead(text: string, number: number): string | undefined {
  const lines = text.split("\n").filter((line) => line.length > 0);
  if (lines.length !== 1) return undefined;
  const [sha, mark, description] = (lines[0] ?? "").split("\t");
  const label = `'refs/pull/${String(number)}/head' of `;
  if (mark !== "" || description?.startsWith(label) !== true) return undefined;
  return sha !== undefined && isGitObjectId(sha) ? sha : undefined;
}

/** Reads this worktree's FETCH_HEAD, wherever Git keeps it, and the pull request head it names. */
export async function fetchedPullRequestHead(
  root: string,
  run: (args: readonly string[]) => Promise<GitProcessResult>,
  number: number,
): Promise<string | undefined> {
  const located = await run(["rev-parse", "--git-path", "FETCH_HEAD"]);
  const path = located.exitCode === 0 ? located.stdout.trim() : "";
  if (path.length === 0) return undefined;
  return pullRequestHeadFromFetchHead(await readFile(resolve(root, path), "utf8"), number);
}
