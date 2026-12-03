"use client";
// What one GitHub Pod card can do with its Pod and the connection behind it: check the connection,
// replace its token, bring the Pod back onto a changed connection, and remove the Pod. Whether a
// connection is still in use is the server's decision: it retires the token with the last Pod, and
// it owns a token replacement from the first stored byte to the last.
import { useRef, useState } from "react";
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
  resumeGitHubTokenRotation,
  rotateGitHubToken,
  verifyGitHubConnection,
} from "@/lib/github-connectors-api";
import {
  notifyGitHubConnectorsChanged,
  removeGitHubPod,
  updateGitHubPod,
} from "@/lib/github-pods-api";
import { bffRequestErrorKind } from "@/lib/http";

type GitHubPodOperation = "verify" | "rotate" | "resume" | "rebind" | "remove";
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
  readonly open: (panel: GitHubPodCardPanel) => void;
  readonly close: () => void;
  readonly verify: () => void;
  readonly rebind: () => void;
  readonly rotate: (token: string) => void;
  /** Goes on with the paused token replacement of this Pod's connection. */
  readonly resume: () => void;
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
}

const IDLE: CardState = {
  operation: undefined,
  panel: undefined,
  problem: undefined,
  verified: false,
};

type Outcome = Partial<Pick<CardState, "problem" | "verified" | "panel">>;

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
        notifyGitHubConnectorsChanged();
      });
  };
  return {
    state,
    run,
    setPanel: (panel): void => setState({ ...IDLE, panel }),
  };
}

async function verifyConnection(connection: GitHubConnectionView): Promise<Outcome> {
  const checked = await verifyGitHubConnection(connection);
  return checked.status === "failed" ? { problem: checked } : { verified: true };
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
 * The attempt keys of one Pod list, by the mark of the token they were sent with. The list shares
 * them between its cards: after a replacement that moved some Pods, the card that started it is
 * already on the new token, and any card of that group must be able to go on with the attempt.
 */
export type GitHubTokenAttempts = Map<number, string>;

/** Whether the server answered and refused: the attempt this key names cannot go on. */
function refusedByServer(error: unknown): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

// One key per token, kept while the attempt can still go on: after a lost reply, while the
// store is busy, and while the replacement is paused. Sending the same token
// again then resumes the attempt on the server and stores no second token; another token is
// another attempt. The token itself is not kept: a short mark of it tells the two apart.
async function withAttemptKey(
  attempts: GitHubTokenAttempts,
  token: string,
  work: (key: string) => Promise<Outcome>,
): Promise<Outcome> {
  const mark = tokenMark(token);
  const key = attempts.get(mark) ?? crypto.randomUUID();
  attempts.set(mark, key);
  try {
    const outcome = await work(key);
    const { problem } = outcome;
    const open =
      typeof problem === "object" &&
      "kind" in problem &&
      problem.kind === "partly-replaced" &&
      problem.paused !== undefined;
    if (!open) attempts.delete(mark);
    return outcome;
  } catch (error) {
    if (refusedByServer(error)) attempts.delete(mark);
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

// A paused replacement is found by the server from the connection: no token and no key are sent.
async function resumeReplacement(connection: GitHubConnectionView): Promise<Outcome> {
  return rotationOutcome(await resumeGitHubTokenRotation(connection));
}

export function useGitHubPodCard(
  pod: GitHubPodView,
  connection: GitHubConnectionView | undefined,
  attempts: GitHubTokenAttempts,
): GitHubPodCardController {
  const { state, run, setPanel } = useCardRunner();
  const withConnection = (
    operation: GitHubPodOperation,
    work: (current: GitHubConnectionView) => Promise<Outcome>,
  ): void => {
    if (connection !== undefined) run(operation, () => work(connection));
  };
  return {
    ...state,
    busy: state.operation !== undefined,
    open: setPanel,
    close: (): void => setPanel(undefined),
    verify: (): void => withConnection("verify", verifyConnection),
    rebind: (): void =>
      withConnection("rebind", async (current) => {
        const result = await rebindPod(pod, current);
        return result.status === "failed" ? { problem: result } : {};
      }),
    rotate: (token): void =>
      withConnection("rotate", (current) =>
        withAttemptKey(attempts, token, (key) => replaceToken(current, token, key)),
      ),
    resume: (): void => {
      withConnection("resume", resumeReplacement);
    },
    // The server retires the stored token with the last Pod that used it.
    remove: (): void =>
      run("remove", async () => {
        await removeGitHubPod(pod);
        return {};
      }),
  };
}
