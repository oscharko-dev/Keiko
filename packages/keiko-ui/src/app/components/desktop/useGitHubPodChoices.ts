"use client";
import { useCallback, useEffect, useRef, useState } from "react";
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

export function useGitHubPodsCatalog(
  initiallyActive: boolean,
  list = listGitHubPods,
): GitHubPodsCatalog {
  const [pods, setPods] = useState<readonly GitHubPodView[]>([]);
  const [loading, setLoading] = useState(initiallyActive);
  const [failed, setFailed] = useState(false);
  const active = useRef(initiallyActive);
  const [revision, setRevision] = useState(initiallyActive ? 1 : 0);
  const reload = useCallback((): void => {
    active.current = true;
    setLoading(true);
    setRevision((value) => value + 1);
  }, []);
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
  }, [reload]);
  useEffect(() => {
    if (revision === 0) return;
    const controller = new AbortController();
    void list(controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setPods(items);
        setFailed(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        reportClientDiagnostic("GitHub Pods could not be loaded.", {
          kind: "other",
          errorKind: bffRequestErrorKind(error),
        });
        setFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return (): void => controller.abort();
  }, [list, revision]);
  return { pods, loading, failed, reload };
}
