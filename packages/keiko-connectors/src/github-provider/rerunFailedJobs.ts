import {
  GITHUB_RERUN_WORKFLOW_MAX,
  type GitHubRerunConfirmation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/text-safety";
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

/**
 * A run that is still queued or running has no failed jobs to run again yet, and a run of an older
 * commit is not the pull request's current run (a real change after the preview is
 * `pull-request-changed`, reported by the confirmation, never by this read).
 */
export type GitHubRerunRefusal = GitHubReadRefusal | "run-in-progress" | "run-not-current";

/** The pin and what the card shows about the run, read from the same row. */
export interface GitHubRerunPreview {
  readonly pin: GitHubRerunPin;
  readonly rerun: GitHubRerunConfirmation;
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
 * never re-runs jobs of a commit the pull request has left. The preview carries what the card
 * shows: the workflow, the event that started it, its attempt and the head.
 */
export async function previewGitHubRerun(
  read: GitHubReviewRead,
  repositoryId: number,
  args: CatalogJsonObject,
): Promise<GitHubRerunPreview | { readonly reason: GitHubRerunRefusal }> {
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

export async function readGitHubRerunPin(
  read: GitHubReviewRead,
  repositoryId: number,
  args: CatalogJsonObject,
): Promise<GitHubRerunPin | { readonly reason: GitHubRerunRefusal }> {
  const preview = await previewGitHubRerun(read, repositoryId, args);
  return "reason" in preview ? preview : preview.pin;
}

function isEventName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z_]{1,64}$/u.test(value);
}

function workflowName(run: Readonly<Record<string, unknown>>): string | undefined {
  const raw = typeof run.name === "string" ? run.name : run.path;
  if (typeof raw !== "string") return undefined;
  // Untrusted text shown on a card: one line, bounded, no control characters.
  const name = stripUnsafeFormatChars(raw)
    .replaceAll(/\p{Cf}+/gu, "")
    .replaceAll(/[\p{Cc}\s]+/gu, " ")
    .trim()
    .slice(0, GITHUB_RERUN_WORKFLOW_MAX);
  return name === "" ? undefined : name;
}

function pinRun(
  run: Readonly<Record<string, unknown>>,
  target: { readonly repositoryId: number; readonly runId: number; readonly head: string },
): GitHubRerunPreview | { readonly reason: GitHubRerunRefusal } {
  const { repositoryId, runId, head } = target;
  const { run_attempt: attempt, event } = run;
  const workflow = workflowName(run);
  if (
    run.id !== runId ||
    !positive(attempt) ||
    workflow === undefined ||
    !isEventName(event) ||
    gitHubJsonObject(run.repository)?.id !== repositoryId
  )
    return { reason: "github-response-unavailable" };
  if (run.head_sha !== head) return { reason: "run-not-current" };
  if (run.status !== "completed") return { reason: "run-in-progress" };
  if (!RERUNNABLE.has(run.conclusion)) return { reason: "invalid-arguments" };
  return { pin: { head, attempt }, rerun: { workflow, event, attempt, head } };
}

/** After the request GitHub registers the next attempt asynchronously; the readback waits for it. */
export const GITHUB_RERUN_READBACK_DELAYS_MS: readonly number[] = [500, 1000, 2000, 3000];
export type GitHubRerunPause = (milliseconds: number) => Promise<void>;
function abortablePause(signal: AbortSignal | undefined): GitHubRerunPause {
  return (milliseconds) =>
    new Promise((resolve) => {
      if (signal?.aborted === true) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, milliseconds);
      function onAbort(): void {
        clearTimeout(timer);
        resolve();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
}

async function attemptAdvanced(
  read: GitHubReviewRead,
  repositoryId: number,
  runId: number,
  pin: GitHubRerunPin,
): Promise<boolean> {
  const found = await readRow(read, repositoryId, `actions/runs/${String(runId)}`);
  if ("reason" in found) return false;
  const { row: run } = found;
  return run.id === runId && run.head_sha === pin.head && run.run_attempt === pin.attempt + 1;
}

/**
 * The independent readback: the same run, at the same head, one attempt further. One immediate read
 * is not enough, because the attempt appears a moment after GitHub accepts the request, so the read
 * repeats within a short, fixed bound. An aborted turn stops it at once: no further wait or read.
 */
export async function gitHubRerunAdvanced(
  read: GitHubReviewRead,
  repositoryId: number,
  args: CatalogJsonObject,
  pin: GitHubRerunPin | undefined,
  pause?: GitHubRerunPause,
  signal?: AbortSignal,
): Promise<boolean> {
  const { runId } = args;
  const aborted = (): boolean => signal?.aborted === true;
  if (pin === undefined || !positive(runId) || aborted()) return false;
  const wait = pause ?? abortablePause(signal);
  // One read now, then one after each delay, in order, until the attempt moved or the delays end.
  const readFrom = async (index: number): Promise<boolean> => {
    if (await attemptAdvanced(read, repositoryId, runId, pin)) return true;
    const delay = GITHUB_RERUN_READBACK_DELAYS_MS[index];
    if (delay === undefined) return false;
    await wait(delay);
    return aborted() ? false : await readFrom(index + 1);
  };
  return await readFrom(0);
}
