"use client";
// The saved GitHub connections behind the GitHub Pods. They have no page of their own: a Pod's
// form creates one and a Pod's card checks, renews and removes it, so the Pods panel is the only
// reader. The list follows the shared connectors-changed event without dropping to "loading",
// because an open Pod form keeps its entries while the list is read again.
import { useEffect, useEffectEvent, useState } from "react";
import type { GitHubConnectionView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { listGitHubConnections } from "@/lib/github-connectors-api";
import { GITHUB_CONNECTORS_CHANGED_EVENT } from "@/lib/github-pods-api";
import { bffRequestErrorKind } from "@/lib/http";

interface ConnectionsState {
  readonly entries: readonly GitHubConnectionView[];
  readonly loading: boolean;
  readonly failed: boolean;
}

export interface GitHubConnections extends ConnectionsState {
  /** Shows a connection this view just saved before the next read confirms it. */
  readonly add: (connection: GitHubConnectionView) => void;
  readonly reload: () => void;
}

export function useGitHubConnections(list = listGitHubConnections): GitHubConnections {
  const [state, setState] = useState<ConnectionsState>({
    entries: [],
    loading: true,
    failed: false,
  });
  const [revision, setRevision] = useState(0);
  // Only a new revision reads again. The reader is an effect event, so a reader that is a new
  // function on every render, as a production bundle may make of the default, never loops.
  const read = useEffectEvent((signal: AbortSignal) => list(signal));
  useEffect(() => {
    const refresh = (): void => setRevision((value) => value + 1);
    window.addEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, refresh);
    window.addEventListener("focus", refresh);
    return (): void => {
      window.removeEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal)
      .then(({ connections }) => {
        if (!controller.signal.aborted)
          setState({ entries: connections, loading: false, failed: false });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        reportClientDiagnostic("GitHub connection listing failed.", {
          kind: "other",
          errorKind: bffRequestErrorKind(error),
        });
        setState((current) => ({ ...current, loading: false, failed: true }));
      });
    return (): void => controller.abort();
  }, [revision]);
  return {
    ...state,
    reload: (): void => setRevision((value) => value + 1),
    add: (connection): void => {
      setState((current) => ({
        ...current,
        entries: [...current.entries.filter(({ id }) => id !== connection.id), connection],
      }));
    },
  };
}
