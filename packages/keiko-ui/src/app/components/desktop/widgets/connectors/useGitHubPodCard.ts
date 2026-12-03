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
type GitHubPodProblem = GitHubConnectionFailure | "request";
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

/** Best effort: the server keeps a connection that a Pod still uses, whatever is asked here. */
async function discardConnection(connection: GitHubConnectionView): Promise<void> {
  try {
    await removeGitHubConnection(connection);
  } catch (error) {
    recordFailure(error);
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

// The new token becomes a connection of its own. A Pod moves onto it only after the server has
// proven that Pod's repositories with it, so a Pod the new token cannot serve keeps its working
// one. The previous connection goes once no Pod is left on it; the server decides that.
async function replaceToken(connection: GitHubConnectionView, token: string): Promise<Outcome> {
  // The Pods are read before anything is stored: a failed listing then leaves no candidate behind.
  const pods = await listGitHubPods();
  const affected = pods.filter((pod) => pod.connection.id === connection.id);
  const saved = await saveGitHubConnection(connection.baseUrl, token);
  if (saved.status === "failed") return { problem: saved };
  const { moved, problem } = await moveAll(affected, saved.connection);
  if (moved === 0) await discardConnection(saved.connection);
  else if (problem === undefined) await discardConnection(connection);
  return problem === undefined
    ? { panel: undefined, verified: true }
    : { panel: undefined, problem };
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
