"use client";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { GITHUB_CONNECTORS_CHANGED_EVENT, listGitHubPods } from "@/lib/github-pods-api";
import { bffRequestErrorKind } from "@/lib/http";

import type { PodChoice } from "./useJiraPodChoices";

export function gitHubPodChoices(pods: readonly GitHubPodView[]): readonly PodChoice[] {
  return pods.map(({ id, displayName, connectionCurrent }) => ({
    id,
    name: displayName,
    ready: connectionCurrent,
  }));
}

export interface GitHubPodsCatalog {
  readonly pods: readonly GitHubPodView[];
  readonly loading: boolean;
  readonly failed: boolean;
  readonly reload: () => void;
}

// The list follows the shared connectors-changed event and a window that regains the focus.
function useRefreshOnChange(active: { readonly current: boolean }, reload: () => void): void {
  useEffect(() => {
    const refresh = (): void => {
      if (active.current) reload();
    };
    window.addEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, refresh);
    window.addEventListener("focus", refresh);
    return (): void => {
      window.removeEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [active, reload]);
}

export function useGitHubPodsCatalog(
  initiallyActive: boolean,
  list = listGitHubPods,
  enabled = true,
): GitHubPodsCatalog {
  const [pods, setPods] = useState<readonly GitHubPodView[]>([]);
  const [loading, setLoading] = useState(initiallyActive);
  const [failed, setFailed] = useState(false);
  const active = useRef(initiallyActive);
  /** A list was read and is shown; a refresh of it needs no loading state. */
  const known = useRef(false);
  const [revision, setRevision] = useState(initiallyActive ? 1 : 0);
  // A refresh of a list that is already shown stays quiet: only a first read, or a read after a
  // failure, shows the loading state. A window that regains the focus must not flicker.
  const reload = useCallback((): void => {
    active.current = true;
    setLoading((current) => current || !known.current);
    setRevision((value) => value + 1);
  }, []);
  useRefreshOnChange(active, reload);
  // Re-enabling the list or requesting a new revision reads again. The reader is an effect event, so a reader that is a new
  // function on every render, as a production bundle may make of the default, never loops.
  const read = useEffectEvent((signal: AbortSignal) => list(signal));
  useEffect(() => {
    if (!enabled || revision === 0) return;
    const controller = new AbortController();
    void read(controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        known.current = true;
        setPods(items);
        setFailed(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        reportClientDiagnostic("GitHub Pods could not be loaded.", {
          kind: "other",
          errorKind: bffRequestErrorKind(error),
        });
        known.current = false;
        setFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return (): void => controller.abort();
  }, [enabled, revision]);
  return { pods, loading, failed, reload };
}
