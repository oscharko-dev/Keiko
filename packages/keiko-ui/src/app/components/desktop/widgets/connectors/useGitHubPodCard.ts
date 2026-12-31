"use client";
// What one GitHub Pod card can do with its Pod and the connection behind it: check the connection,
// replace its token, bring the Pod back onto a changed connection, and remove the Pod. Whether a
// connection is still in use is the server's decision: it retires the token with the last Pod, and
// it owns a token replacement from the first stored byte to the last.
import { useRef, useState, type RefObject } from "react";
import type {
  GitHubConnectionFailure,
  GitHubConnectionView,
  GitHubPodSaveResponse,
  GitHubPodView,
  GitHubTokenRotationResponse,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  endGitHubTokenRotation,
  resumeGitHubTokenRotation,
  rotateGitHubToken,
  verifyGitHubConnection,
} from "@/lib/github-connectors-api";
import { removeGitHubPod, updateGitHubPod } from "@/lib/github-pods-api";
import { bffRequestErrorKind } from "@/lib/http";

type GitHubPodOperation = "verify" | "rotate" | "resume" | "end" | "rebind" | "remove";
/** What a token replacement left behind when it did not replace the token everywhere. */
export type GitHubTokenReplacementNotice =
  | { readonly kind: "not-replaced" }
  | {
      readonly kind: "partly-replaced";
      readonly moved: number;
      readonly total: number;
      /**
       * Why the replacement paused before every Pod was decided: GitHub's request limit or an
       * unreachable GitHub. It goes on from the card, with no token.
       */
      readonly paused?: GitHubConnectionFailure;
    }
  | { readonly kind: "unused-connection-kept" }
  /** The new token belongs to another GitHub account than the one the Pods read as. */
  | { readonly kind: "different-account" }
  /** No Pod took the new token, and that stored token could not be deleted again. */
  | { readonly kind: "candidate-kept"; readonly cause: GitHubConnectionFailure | "request" };

type GitHubPodProblem = GitHubConnectionFailure | "request" | GitHubTokenReplacementNotice;
type GitHubPodCardPanel = "confirm" | "rotate";

export interface GitHubPodCardController {
  readonly operation: GitHubPodOperation | undefined;
  readonly busy: boolean;
  readonly panel: GitHubPodCardPanel | undefined;
  readonly problem: GitHubPodProblem | undefined;
  /** A check run in this view ended well; a state loaded with the card is not news. */
  readonly verified: boolean;
  /** GitHub refused the stored token when this card last used it; the row asks to renew the access. */
  readonly tokenRefused: boolean;
  readonly open: (panel: GitHubPodCardPanel) => void;
  readonly close: () => void;
  readonly verify: () => void;
  readonly rebind: () => void;
  readonly rotate: (token: string) => void;
  /** Goes on with the paused token replacement the server reports for this Pod. */
  readonly resume: () => void;
  /**
   * Ends that paused replacement: the Pods it has not moved keep their working token, and the
   * connection can be given a further token.
   */
  readonly end: () => void;
  readonly remove: () => void;
}

function recordFailure(error: unknown): void {
  reportClientDiagnostic("GitHub Pod card request failed.", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    correlationId: error instanceof ApiError ? error.correlationId : undefined,
  });
}

/** Re-proves the Pod's own repository set against the connection as it is now. */
function rebindPod(
  pod: GitHubPodView,
  connection: GitHubConnectionView,
): Promise<GitHubPodSaveResponse> {
  return updateGitHubPod(pod.id, {
    expectedRevision: pod.revision,
    connection: { id: connection.id, generation: connection.generation },
    repositories: pod.repositories.map(({ id, owner, name }) => ({ id, owner, name })),
    defaultRepositoryId: pod.defaultRepositoryId,
    templateSource: pod.templateSource,
  });
}

interface CardState {
  readonly operation: GitHubPodOperation | undefined;
  readonly panel: GitHubPodCardPanel | undefined;
  readonly problem: GitHubPodProblem | undefined;
  readonly verified: boolean;
  /** The connection whose stored token GitHub refused, kept while panels open and close. */
  readonly refused: GitHubConnectionView | undefined;
}

const IDLE: CardState = {
  operation: undefined,
  panel: undefined,
  problem: undefined,
  verified: false,
  refused: undefined,
};

type Outcome = Partial<Pick<CardState, "problem" | "verified" | "panel" | "refused">>;

/** The answers with which GitHub refuses the token itself, not one request or one moment. */
const ACCESS_REFUSALS: ReadonlySet<GitHubConnectionFailure["reason"]> = new Set([
  "access-forbidden",
  "invalid-or-expired-token",
  "missing-permission",
  "sso-authorization-required",
]);

/** Whether a problem the card shows is GitHub's refusal of a token. */
export function isAccessRefusal(problem: GitHubPodProblem | undefined): boolean {
  return typeof problem === "object" && "reason" in problem && ACCESS_REFUSALS.has(problem.reason);
}

/**
 * What a failed use of the stored token means for the card. A refused *new* token says nothing
 * about the one in use, so a token replacement never comes through here.
 */
function storedTokenProblem(
  connection: GitHubConnectionView,
  problem: GitHubConnectionFailure,
): Outcome {
  return isAccessRefusal(problem) ? { problem, refused: connection } : { problem };
}

function isSameConnection(
  one: GitHubConnectionView | undefined,
  other: GitHubConnectionView | undefined,
): boolean {
  return one !== undefined && one.id === other?.id && one.generation === other.generation;
}

function useCardRunner(): {
  readonly state: CardState;
  readonly setPanel: (panel: GitHubPodCardPanel | undefined) => void;
  readonly run: (operation: GitHubPodOperation, work: () => Promise<Outcome>) => void;
} {
  const [state, setState] = useState<CardState>(IDLE);
  const locked = useRef(false);
  const run = (operation: GitHubPodOperation, work: () => Promise<Outcome>): void => {
    if (locked.current) return;
    locked.current = true;
    setState((current) => ({ ...current, operation, problem: undefined, verified: false }));
    void work()
      .catch((error: unknown): Outcome => {
        recordFailure(error);
        return { problem: "request" };
      })
      .then((outcome) => {
        locked.current = false;
        setState((current) => ({ ...current, ...outcome, operation: undefined }));
      });
  };
  return {
    state,
    run,
    setPanel: (panel): void =>
      setState((current) => ({ ...IDLE, refused: current.refused, panel })),
  };
}

async function verifyConnection(connection: GitHubConnectionView): Promise<Outcome> {
  const checked = await verifyGitHubConnection(connection);
  return checked.status === "failed"
    ? storedTokenProblem(connection, checked)
    : { verified: true, refused: undefined };
}

// A 32-bit mark of a token (FNV-1a): it tells two tokens apart and gives neither back.
function tokenMark(token: string): number {
  let mark = 0x811c9dc5;
  for (const character of token) {
    mark = Math.imul(mark ^ (character.codePointAt(0) ?? 0), 0x01000193);
  }
  return mark >>> 0;
}

/**
 * One submission of this card whose reply did not arrive, kept for the exact connection
 * generation it was sent to. Sending the same token there again goes on with that attempt on the
 * server and stores no second token; anything else is a new attempt. A paused replacement goes on
 * through the operation the server reports for the Pod, never through this key.
 */
interface RetryableSubmission {
  readonly connectionId: string;
  readonly generation: number;
  readonly mark: number;
  readonly key: string;
}

/** Whether the server answered and refused: the attempt this key names cannot go on. */
function refusedByServer(error: unknown): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

async function withRetryKey(
  retry: RefObject<RetryableSubmission | undefined>,
  connection: GitHubConnectionView,
  token: string,
  work: (key: string) => Promise<Outcome>,
): Promise<Outcome> {
  const submission = {
    connectionId: connection.id,
    generation: connection.generation,
    mark: tokenMark(token),
  };
  const kept = retry.current;
  const same =
    kept?.connectionId === submission.connectionId &&
    kept.generation === submission.generation &&
    kept.mark === submission.mark;
  const key = same ? kept.key : crypto.randomUUID();
  retry.current = undefined;
  try {
    return await work(key);
  } catch (error) {
    // The server may have started the attempt before its reply was lost or while its store was
    // busy: the same submission goes on with it. A refusal the server gave ends the key.
    if (!refusedByServer(error)) retry.current = { ...submission, key };
    throw error;
  }
}

type SettledRotation = Extract<GitHubTokenRotationResponse, { readonly moved: number }>;

// A paused replacement says how far it got and why it stopped; it goes on from the card.
function pausedOutcome(result: SettledRotation): Outcome {
  const { moved, total, refusal } = result;
  const paused = refusal ?? { status: "failed", reason: "unreachable" };
  return { panel: undefined, problem: { kind: "partly-replaced", moved, total, paused } };
}

// What a finished replacement means for the card. The panel closes; the numbers are the server's.
function finishedOutcome(result: SettledRotation): Outcome {
  const { moved, total, refusal, unusedConnectionKept } = result;
  // No Pod uses this connection any more: there was nothing to move a new token to.
  if (total === 0) return { panel: undefined, problem: { kind: "not-replaced" } };
  if (moved === 0) {
    // The previous token is still in use. A new token that could not be removed again is said too.
    const cause = refusal ?? "request";
    const problem = unusedConnectionKept ? ({ kind: "candidate-kept", cause } as const) : cause;
    return { panel: undefined, problem };
  }
  // Some Pods keep the previous token for good: say how many.
  if (moved < total)
    return { panel: undefined, problem: { kind: "partly-replaced", moved, total } };
  return unusedConnectionKept
    ? { panel: undefined, problem: { kind: "unused-connection-kept" } }
    : { panel: undefined, verified: true };
}

// The server owns the whole replacement: it stores the new token as a connection of its own,
// proves each Pod's repositories with it, moves the Pods that passed in steps and removes the
// token nothing uses any more. A Pod the new token cannot serve keeps its working one. The key
// names this attempt, so sending it again after a lost reply goes on with it and stores no second
// token. What comes back is what is true on the server, not what this page saw happen.
function rotationOutcome(result: GitHubTokenRotationResponse): Outcome {
  // The new token itself was refused and nothing was stored: the form stays open.
  if (result.status === "failed") return { problem: result };
  // So does it for a token of another account: nothing is kept, another token can be entered.
  if (result.status === "refused") return { problem: { kind: "different-account" } };
  return result.status === "paused" ? pausedOutcome(result) : finishedOutcome(result);
}

async function replaceToken(
  connection: GitHubConnectionView,
  token: string,
  key: string,
): Promise<Outcome> {
  return rotationOutcome(await rotateGitHubToken(connection, token, key));
}

// A paused replacement is named by the operation the server reported for this Pod, so a card
// that is out of date cannot act on a later replacement of the same connection. No token is sent.
async function resumeReplacement(
  connection: GitHubConnectionView,
  operation: string,
): Promise<Outcome> {
  return rotationOutcome(await resumeGitHubTokenRotation(connection, operation));
}

async function endReplacement(
  connection: GitHubConnectionView,
  operation: string,
): Promise<Outcome> {
  return rotationOutcome(await endGitHubTokenRotation(connection, operation));
}

export function useGitHubPodCard(
  pod: GitHubPodView,
  connection: GitHubConnectionView | undefined,
): GitHubPodCardController {
  const { state, run, setPanel } = useCardRunner();
  const retry = useRef<RetryableSubmission>(undefined);
  const withConnection = (
    operation: GitHubPodOperation,
    work: (current: GitHubConnectionView) => Promise<Outcome>,
  ): void => {
    if (connection !== undefined) run(operation, () => work(connection));
  };
  const withRotation = (
    operation: GitHubPodOperation,
    work: (current: GitHubConnectionView, rotation: string) => Promise<Outcome>,
  ): void => {
    const rotation = pod.rotation?.operation;
    if (rotation !== undefined) withConnection(operation, (current) => work(current, rotation));
  };
  const { refused, ...shown } = state;
  return {
    ...shown,
    tokenRefused: isSameConnection(refused, connection),
    busy: state.operation !== undefined,
    open: setPanel,
    close: (): void => setPanel(undefined),
    verify: (): void => withConnection("verify", verifyConnection),
    rebind: (): void =>
      withConnection("rebind", async (current) => {
        const result = await rebindPod(pod, current);
        return result.status === "failed"
          ? storedTokenProblem(current, result)
          : { refused: undefined };
      }),
    rotate: (token): void =>
      withConnection("rotate", (current) =>
        withRetryKey(retry, current, token, (key) => replaceToken(current, token, key)),
      ),
    resume: (): void => withRotation("resume", resumeReplacement),
    end: (): void => withRotation("end", endReplacement),
    // The server retires the stored token with the last Pod that used it.
    remove: (): void =>
      run("remove", async () => {
        await removeGitHubPod(pod);
        return {};
      }),
  };
}
