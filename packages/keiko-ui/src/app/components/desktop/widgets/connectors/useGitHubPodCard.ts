"use client";
// What one GitHub Pod card can do with its Pod and the connection behind it: check the connection,
// replace its token, bring the Pod back onto a changed connection, and remove the Pod. Whether a
// connection is still in use is the server's decision: it retires the token with the last Pod.
import { useRef, useState } from "react";
import type {
  GitHubConnectionFailure,
  GitHubConnectionView,
  GitHubPodSaveResponse,
  GitHubPodView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  removeGitHubConnection,
  saveGitHubConnection,
  verifyGitHubConnection,
} from "@/lib/github-connectors-api";
import {
  listGitHubPods,
  notifyGitHubConnectorsChanged,
  removeGitHubPod,
  updateGitHubPod,
} from "@/lib/github-pods-api";
import { bffRequestErrorKind } from "@/lib/http";

type GitHubPodOperation = "verify" | "rotate" | "rebind" | "remove";
/** What a token replacement left behind when it did not replace the token everywhere. */
export type GitHubTokenReplacementNotice =
  | { readonly kind: "not-replaced" }
  | { readonly kind: "partly-replaced"; readonly moved: number; readonly total: number }
  | { readonly kind: "unused-connection-kept" }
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

// Every Pod is tried: one that cannot follow stays where it is, on a connection that still works.
async function moveAll(
  pods: readonly GitHubPodView[],
  connection: GitHubConnectionView,
): Promise<{ readonly moved: number; readonly problem: GitHubPodProblem | undefined }> {
  const results = await Promise.all(
    pods.map((pod) =>
      rebindPod(pod, connection).then(
        (result): GitHubPodProblem | undefined => (result.status === "failed" ? result : undefined),
        (error: unknown): GitHubPodProblem => {
          recordFailure(error);
          return "request";
        },
      ),
    ),
  );
  return {
    moved: results.filter((problem) => problem === undefined).length,
    problem: results.find((problem) => problem !== undefined),
  };
}

/**
 * Removes a connection no Pod uses any more. The server keeps one a Pod still uses, whatever is
 * asked here. `false` when the removal failed: a stored token is then left that no Pod card
 * shows, and the person must be told.
 */
async function discardConnection(connection: GitHubConnectionView): Promise<boolean> {
  try {
    await removeGitHubConnection(connection);
    return true;
  } catch (error) {
    recordFailure(error);
    return false;
  }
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

// No Pod took the new token, so the previous one is still in use and the new one is deleted
// again. When that deletion fails, a stored token is left that no card shows: the person is told
// both, why the Pods refused it and that it is still there.
async function noneMoved(
  candidate: GitHubConnectionView,
  problem: GitHubPodProblem | undefined,
): Promise<GitHubPodProblem> {
  const cause =
    problem === undefined || problem === "request" || "kind" in problem ? "request" : problem;
  return (await discardConnection(candidate)) ? cause : { kind: "candidate-kept", cause };
}

// The new token becomes a connection of its own. A Pod moves onto it only after the server has
// proven that Pod's repositories with it, so a Pod the new token cannot serve keeps its working
// one. The previous connection goes once no Pod is left on it; the server decides that.
async function replaceToken(connection: GitHubConnectionView, token: string): Promise<Outcome> {
  // The Pods are read before anything is stored: a failed listing then leaves no candidate behind.
  const pods = await listGitHubPods();
  const affected = pods.filter((pod) => pod.connection.id === connection.id);
  // No Pod uses this connection any more: there is nothing to move a new token to.
  if (affected.length === 0) return { panel: undefined, problem: { kind: "not-replaced" } };
  const saved = await saveGitHubConnection(connection.baseUrl, token);
  if (saved.status === "failed") return { problem: saved };
  const { moved, problem } = await moveAll(affected, saved.connection);
  if (moved === 0) return { panel: undefined, problem: await noneMoved(saved.connection, problem) };
  // Some Pods could not be served by the new token and keep the previous one: say how many.
  if (problem !== undefined)
    return {
      panel: undefined,
      problem: { kind: "partly-replaced", moved, total: affected.length },
    };
  return (await discardConnection(connection))
    ? { panel: undefined, verified: true }
    : { panel: undefined, problem: { kind: "unused-connection-kept" } };
}

export function useGitHubPodCard(
  pod: GitHubPodView,
  connection: GitHubConnectionView | undefined,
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
    rotate: (token): void => withConnection("rotate", (current) => replaceToken(current, token)),
    // The server retires the stored token with the last Pod that used it.
    remove: (): void =>
      run("remove", async () => {
        await removeGitHubPod(pod);
        return {};
      }),
  };
}
