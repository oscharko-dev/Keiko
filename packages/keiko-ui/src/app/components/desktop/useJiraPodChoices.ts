"use client";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type {
  AtlassianConnectorMetadata,
  listAtlassianConnectors,
} from "@/lib/atlassian-connectors-api";
import { admitsJiraPick, type JiraPodSnapshot } from "./podPickAdmission";
import { reportConnectorListFailure } from "./connectorListFailure";
import { useConnectorRefresh } from "./useConnectorRefresh";

/**
 * The Jira Pods the caller owns, read from the canonical connector listing. Ordinary Chat and the
 * Coding Workbench composer share this one read; neither event nor focus carries authority.
 */
export interface PodChoice {
  readonly id: string;
  readonly name: string;
  readonly ready: boolean;
  /** The Jira site this Pod reads, so a pasted issue link can name its Pod. */
  readonly baseUrl?: string;
}
function podChoices(metadata: readonly AtlassianConnectorMetadata[]): readonly PodChoice[] {
  return metadata.flatMap((item) =>
    item.deployment !== "data-center" || item.livePod === undefined
      ? []
      : [
          {
            id: item.livePod.podId,
            name: item.displayName,
            baseUrl: item.baseUrl,
            ready:
              item.livePod.verificationStatus === "ok" &&
              !item.livePod.verificationInProgress &&
              item.livePod.capabilities.includes("live-read"),
          },
        ],
  );
}
interface JiraCatalog extends JiraPodSnapshot {
  readonly pods: readonly PodChoice[];
}
interface JiraCatalogRead extends JiraCatalog {
  readonly generation: number;
}

function useReadJiraCatalog(
  generation: number,
  list: typeof listAtlassianConnectors,
  latest: { readonly current: JiraCatalogRead },
  publish: (next: JiraCatalogRead) => void,
): void {
  // A reader that is a new function on each render never reads again by itself.
  const read = useEffectEvent(() => list());
  useEffect(() => {
    if (generation === 0) return;
    let active = true;
    const current = (): boolean => active && latest.current.generation === generation;
    void read()
      .then((items) => {
        if (current())
          publish({ generation, pods: podChoices(items), failed: false, loading: false });
      })
      .catch((error: unknown) => {
        // Also when nobody waits for this read any more: the failure still says why Jira was slow.
        reportConnectorListFailure("Jira Pods", error);
        if (!current()) return;
        publish({ ...latest.current, failed: true, loading: false });
      });
    return (): void => {
      active = false;
    };
  }, [generation, latest, publish]);
}

export function usePodChoices(
  list: typeof listAtlassianConnectors,
  initiallyBound: boolean,
  enabled = true,
): JiraCatalog & {
  readonly reload: () => void;
  readonly admitPick: (podId: string | null) => boolean;
} {
  const [snapshot, setSnapshot] = useState<JiraCatalogRead>({
    pods: [],
    loading: initiallyBound,
    failed: false,
    generation: initiallyBound ? 1 : 0,
  });
  const latest = useRef(snapshot);
  const publish = useCallback((next: JiraCatalogRead): void => {
    latest.current = next;
    setSnapshot(next);
  }, []);
  const reload = (): void => {
    // Revoke the last confirmation before any callback from the previous render can use it.
    const current = latest.current;
    publish({ ...current, loading: true, failed: false, generation: current.generation + 1 });
  };
  const { generation, pods, loading, failed } = snapshot;
  useReadJiraCatalog(enabled ? generation : 0, list, latest, publish);
  useConnectorRefresh(reload);
  return {
    pods,
    loading,
    failed,
    reload,
    admitPick: (podId) => admitsJiraPick(latest.current, podId),
  };
}
