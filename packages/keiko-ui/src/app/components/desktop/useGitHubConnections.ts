"use client";
// The saved GitHub connections behind the GitHub Pods. They have no page of their own: a Pod's
// form creates one and a Pod's card checks, renews and removes it, so the Pods panel is the only
// reader. The list follows the shared connectors-changed event without dropping to "loading",
// because an open Pod form keeps its entries while the list is read again.
import { useCallback, useEffect, useEffectEvent, useState } from "react";
import type { GitHubConnectionView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { listGitHubConnections } from "@/lib/github-connectors-api";
import { GITHUB_CONNECTORS_CHANGED_EVENT } from "@/lib/github-pods-api";
import { reportConnectorListFailure } from "./connectorListFailure";

interface ConnectionsState {
  readonly entries: readonly GitHubConnectionView[];
  readonly loading: boolean;
  readonly failed: boolean;
  /** The list is being read, first or again; what was read before stays shown meanwhile. */
  readonly reading: boolean;
}

export interface GitHubConnections extends ConnectionsState {
  /** Shows a connection this view just saved before the next read confirms it. */
  readonly add: (connection: GitHubConnectionView) => void;
  readonly reload: () => void;
}

const initialConnections: ConnectionsState = {
  entries: [],
  loading: true,
  failed: false,
  reading: true,
};

export function useGitHubConnections(
  list = listGitHubConnections,
  refreshOnFocus: (failed: boolean) => boolean = () => true,
): GitHubConnections {
  const [state, setState] = useState<ConnectionsState>(initialConnections);
  const [revision, setRevision] = useState(0);
  const reload = useCallback((): void => {
    setState((current) => ({ ...current, reading: true }));
    setRevision((value) => value + 1);
  }, []);
  // Only a new revision reads again. The reader is an effect event, so a reader that is a new
  // function on every render, as a production bundle may make of the default, never loops.
  const read = useEffectEvent((signal: AbortSignal) => list(signal));
  const refresh = useEffectEvent(() => {
    if (refreshOnFocus(state.failed)) reload();
  });
  useEffect(() => {
    window.addEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, reload);
    window.addEventListener("focus", refresh);
    return (): void => {
      window.removeEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, reload);
      window.removeEventListener("focus", refresh);
    };
  }, [reload]);
  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal)
      .then(({ connections }) => {
        if (!controller.signal.aborted)
          setState({ entries: connections, loading: false, failed: false, reading: false });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        reportConnectorListFailure("GitHub connections", error);
        setState((current) => ({ ...current, loading: false, failed: true, reading: false }));
      });
    return (): void => controller.abort();
  }, [revision]);
  return {
    ...state,
    reload,
    add: (connection): void => {
      setState((current) => ({
        ...current,
        entries: [...current.entries.filter(({ id }) => id !== connection.id), connection],
      }));
    },
  };
}
