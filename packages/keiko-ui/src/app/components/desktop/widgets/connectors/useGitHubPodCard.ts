"use client";
// What one GitHub Pod card can do with its Pod and the connection behind it: check the connection,
// replace its token, bring the Pod back onto a changed connection, and remove the Pod. A Pod's
// connection has no page of its own, so the last Pod of a connection takes the stored token with it.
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

// Every Pod is tried: one that cannot follow keeps its own "update connection" action.
async function rebindAll(
  pods: readonly GitHubPodView[],
  connection: GitHubConnectionView,
): Promise<GitHubPodProblem | undefined> {
  const affected = pods.filter((entry) => entry.connection.id === connection.id);
  const results = await Promise.all(
    affected.map((pod) =>
      rebindPod(pod, connection).then(
        (result): GitHubPodProblem | undefined => (result.status === "failed" ? result : undefined),
        (error: unknown): GitHubPodProblem => {
          recordFailure(error);
          return "request";
        },
      ),
    ),
  );
  return results.find((problem) => problem !== undefined);
}

// The connection goes first: if the Pod's own removal then fails, the Pod stays visible and can be
// removed again, whereas a Pod removed first could leave a stored token that no card shows. The
// Pods are read again for this, because another window may have added one on the same connection.
async function removePodAndUnusedConnection(
  pod: GitHubPodView,
  connection: GitHubConnectionView | undefined,
): Promise<void> {
  if (connection !== undefined) {
    const pods = await listGitHubPods();
    const shared = pods.some(
      (entry) => entry.id !== pod.id && entry.connection.id === pod.connection.id,
    );
    if (!shared) await removeGitHubConnection(connection);
  }
  await removeGitHubPod(pod);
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

async function replaceToken(
  connection: GitHubConnectionView,
  token: string,
  pods: readonly GitHubPodView[],
): Promise<Outcome> {
  const saved = await saveGitHubConnection(connection.baseUrl, token, connection);
  if (saved.status === "failed") return { problem: saved };
  const problem = await rebindAll(pods, saved.connection);
  return problem === undefined
    ? { panel: undefined, verified: true }
    : { panel: undefined, problem };
}

export function useGitHubPodCard(
  pod: GitHubPodView,
  connection: GitHubConnectionView | undefined,
  pods: readonly GitHubPodView[],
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
      withConnection("rotate", (current) => replaceToken(current, token, pods)),
    remove: (): void =>
      run("remove", async () => {
        await removePodAndUnusedConnection(pod, connection);
        return {};
      }),
  };
}
