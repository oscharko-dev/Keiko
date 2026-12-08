import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { GitHubReadRefusal } from "./refusals.js";
import { repositoryRead } from "./requests.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

/** The run and pull request head a re-run is bound to, as read just before it is requested. */
export interface GitHubRerunPin {
  readonly head: string;
  /** The run's attempt before the request: the re-run is proven by the attempt after it. */
  readonly attempt: number;
}

/** A run whose failed jobs can be run again: finished, and not green. */
const RERUNNABLE: ReadonlySet<unknown> = new Set(["failure", "timed_out", "cancelled"]);
const HEAD = /^[a-f0-9]{40}$/u;

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function readRow(
  read: GitHubReviewRead,
  repositoryId: number,
  suffix: string,
): Promise<
  { readonly row: Readonly<Record<string, unknown>> } | { readonly reason: GitHubReadRefusal }
> {
  const reply = gitHubReviewReadReply(await read(repositoryRead(repositoryId, suffix)));
  if ("reason" in reply) return reply;
  const row = gitHubJsonObject(reply.body);
  return row === undefined ? { reason: "github-response-unavailable" } : { row };
}

function pullHead(row: Readonly<Record<string, unknown>>, number: number): string | undefined {
  const head = gitHubJsonObject(row.head)?.sha;
  return row.number === number && typeof head === "string" && HEAD.test(head) ? head : undefined;
}

/**
 * Reads the pull request and the run and pins the re-run to them. The run must belong to this
 * repository, have finished unsuccessfully and be at the pull request's current head, so a person
 * never re-runs jobs of a commit the pull request has left.
 */
export async function readGitHubRerunPin(
  read: GitHubReviewRead,
  repositoryId: number,
  args: CatalogJsonObject,
): Promise<GitHubRerunPin | { readonly reason: GitHubReadRefusal }> {
  const { number, runId } = args;
  if (!positive(number) || !positive(runId)) return { reason: "invalid-arguments" };
  const pulled = await readRow(read, repositoryId, `pulls/${String(number)}`);
  if ("reason" in pulled) return pulled;
  const head = pullHead(pulled.row, number);
  if (head === undefined) return { reason: "github-response-unavailable" };
  const found = await readRow(read, repositoryId, `actions/runs/${String(runId)}`);
  if ("reason" in found) return found;
  return pinRun(found.row, { repositoryId, runId, head });
}

function pinRun(
  run: Readonly<Record<string, unknown>>,
  target: { readonly repositoryId: number; readonly runId: number; readonly head: string },
): GitHubRerunPin | { readonly reason: GitHubReadRefusal } {
  const { repositoryId, runId, head } = target;
  const { run_attempt: attempt } = run;
  if (
    run.id !== runId ||
    !positive(attempt) ||
    gitHubJsonObject(run.repository)?.id !== repositoryId
  )
    return { reason: "github-response-unavailable" };
  if (run.head_sha !== head) return { reason: "pull-request-changed" };
  if (run.status !== "completed" || !RERUNNABLE.has(run.conclusion))
    return { reason: "invalid-arguments" };
  return { head, attempt };
}

/** The independent readback: the same run, at the same head, one attempt further. */
export async function gitHubRerunAdvanced(
  read: GitHubReviewRead,
  repositoryId: number,
  args: CatalogJsonObject,
  pin: GitHubRerunPin | undefined,
): Promise<boolean> {
  if (pin === undefined || !positive(args.runId)) return false;
  const found = await readRow(read, repositoryId, `actions/runs/${String(args.runId)}`);
  if ("reason" in found) return false;
  const { row: run } = found;
  return run.id === args.runId && run.head_sha === pin.head && run.run_attempt === pin.attempt + 1;
}
