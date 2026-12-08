// The commit a pull request checkout's fetch brought in, read from a ref only that checkout owns.
// The fetch writes `refs/pull/<n>/head` into `refs/keiko/pr-checkout/<random>`; a fetch run by
// anything else in the meantime (an editor's background fetch, a second terminal, another remote's
// pull request of the same number) writes FETCH_HEAD and other refs, never this one, so it can
// never hand the new branch another repository's commit.

import { randomBytes } from "node:crypto";
import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import type { GitProcessResult } from "../gitRoutes.js";

const OWNED_REF_PREFIX = "refs/keiko/pr-checkout/";

/** A new ref name no other fetch knows: one per checkout. */
export function ownedPullRequestRef(): string {
  return `${OWNED_REF_PREFIX}${randomBytes(12).toString("hex")}`;
}

/** The one refspec of the checkout's fetch: the pull request's head, into the owned ref. */
export function pullRequestRefspec(number: number, ownedRef: string): string {
  return `refs/pull/${String(number)}/head:${ownedRef}`;
}

/** The commit the owned ref names, or undefined when the fetch did not write it. */
export async function fetchedPullRequestHead(
  run: (args: readonly string[]) => Promise<GitProcessResult>,
  ownedRef: string,
): Promise<string | undefined> {
  if (!ownedRef.startsWith(OWNED_REF_PREFIX)) return undefined;
  const result = await run([
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${ownedRef}^{commit}`,
  ]);
  const sha = result.exitCode === 0 ? result.stdout.trim() : "";
  return isGitObjectId(sha) ? sha : undefined;
}

/** Removes the owned ref once the switch settled; the fetch's record is not kept. */
export async function removeOwnedPullRequestRef(
  run: (args: readonly string[]) => Promise<GitProcessResult>,
  ownedRef: string,
): Promise<void> {
  if (ownedRef.startsWith(OWNED_REF_PREFIX)) await run(["update-ref", "-d", ownedRef]);
}
