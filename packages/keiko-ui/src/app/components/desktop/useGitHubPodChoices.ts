"use client";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { GITHUB_CONNECTORS_CHANGED_EVENT, listGitHubPods } from "@/lib/github-pods-api";
import { reportConnectorListFailure } from "./connectorListFailure";

import type { PodChoice } from "./useJiraPodChoices";
import { admitsNewPick } from "./podPickAdmission";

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
  readonly reading: boolean;
  readonly failed: boolean;
  readonly reload: () => void;
  readonly admitPick: (podId: string | null) => boolean;
}

type CatalogRead = Pick<GitHubPodsCatalog, "pods" | "loading" | "reading" | "failed">;

interface CatalogAdmission {
  generation: number;
  confirmed: readonly PodChoice[] | undefined;
}

// The list follows the shared connectors-changed event and a window that regains the focus.
function useRefreshOnChange(
  active: { readonly current: boolean },
  reload: (reason?: "changed") => void,
  awaitingRetry: boolean,
): void {
  // Read when the focus arrives: a listener replaced by an effect would still read the state from
  // before the alert for a moment after the alert is on screen.
  const refreshOnFocus = useEffectEvent((): void => {
    if (active.current && !awaitingRetry) reload();
  });
  useEffect(() => {
    const refresh = (): void => {
      refreshOnFocus();
    };
    const changed = (): void => {
      if (active.current) reload("changed");
    };
    window.addEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, changed);
    window.addEventListener("focus", refresh);
    return (): void => {
      window.removeEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, changed);
      window.removeEventListener("focus", refresh);
    };
  }, [active, reload]);
}

interface SharedCatalogRead {
  readonly controller: AbortController;
  readonly result: ReturnType<typeof listGitHubPods>;
  readers: number;
}

// Concurrent windows can share the transport. Each window still decides whether its answer is current.
const pendingReads = new WeakMap<typeof listGitHubPods, SharedCatalogRead>();

function joinCatalogRead(
  list: typeof listGitHubPods,
  signal: AbortSignal,
): SharedCatalogRead["result"] {
  let pending = pendingReads.get(list);
  if (pending === undefined) {
    const controller = new AbortController();
    const result = list(controller.signal);
    pending = { controller, result, readers: 0 };
    pendingReads.set(list, pending);
    const forget = (): void => {
      if (pendingReads.get(list)?.result === result) pendingReads.delete(list);
    };
    void result.then(forget, forget);
  }
  const read = pending;
  read.readers += 1;
  signal.addEventListener(
    "abort",
    () => {
      read.readers -= 1;
      if (read.readers === 0) {
        if (pendingReads.get(list) === read) pendingReads.delete(list);
        read.controller.abort();
      }
    },
    { once: true },
  );
  return read.result;
}

function useReadGitHubCatalog(
  revision: number,
  list: typeof listGitHubPods,
  admission: { readonly current: CatalogAdmission },
  setView: React.Dispatch<React.SetStateAction<CatalogRead>>,
): void {
  // Only a new revision reads again. The reader is an effect event, so a reader that is a new
  // function on every render, as a production bundle may make of the default, never loops.
  const read = useEffectEvent((signal: AbortSignal) => joinCatalogRead(list, signal));
  useEffect(() => {
    if (revision === 0) return;
    const controller = new AbortController();
    const generation = admission.current.generation;
    const current = (): boolean =>
      !controller.signal.aborted && generation === admission.current.generation;
    void read(controller.signal)
      .then((items) => {
        if (!current()) return;
        admission.current.confirmed = gitHubPodChoices(items);
        setView({ pods: items, failed: false, loading: false, reading: false });
      })
      .catch((error: unknown) => {
        if (!current()) return;
        reportConnectorListFailure("GitHub Pods", error);
        admission.current.confirmed = undefined;
        setView((previous) => ({ ...previous, loading: false, reading: false, failed: true }));
      });
    return (): void => controller.abort();
  }, [revision, admission, setView]);
}

export function useGitHubPodsCatalog(
  initiallyActive: boolean,
  list = listGitHubPods,
  enabled = true,
  recovery: "focus" | "retry-button" = "focus",
): GitHubPodsCatalog {
  const [view, setView] = useState<CatalogRead>({
    pods: [],
    loading: initiallyActive,
    reading: initiallyActive,
    failed: false,
  });
  const active = useRef(initiallyActive);
  const admission = useRef<CatalogAdmission>({ generation: 0, confirmed: undefined });
  const [revision, setRevision] = useState(initiallyActive ? 1 : 0);
  // Focus refreshes stay quiet while a confirmed list is available. A connector change withdraws
  // admission immediately, even while the old rows stay visible.
  const reload = useCallback(
    (reason?: "changed"): void => {
      active.current = true;
      if (reason === "changed") {
        pendingReads.delete(list);
        admission.current.confirmed = undefined;
        admission.current.generation += 1;
      }
      const loading = admission.current.confirmed === undefined;
      setView((previous) => ({
        ...previous,
        reading: true,
        ...(loading ? { loading: true, failed: false } : {}),
      }));
      setRevision((value) => value + 1);
    },
    [list],
  );
  useRefreshOnChange(active, reload, recovery === "retry-button" && view.failed);
  useReadGitHubCatalog(enabled ? revision : 0, list, admission, setView);
  return {
    ...view,
    reload,
    admitPick: (podId): boolean =>
      admitsNewPick(
        {
          failed: admission.current.confirmed === undefined,
          pods: admission.current.confirmed ?? [],
        },
        podId,
      ),
  };
}
