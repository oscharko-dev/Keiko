"use client";

import { useState } from "react";
import type { CodingWorkbenchKnowledgeScope } from "@oscharko-dev/keiko-contracts";

import type { CapsuleListEntry, CapsuleSetListEntry } from "@/lib/local-knowledge-api";

import { isReadyCapsule, useKnowledgeCatalog } from "../../knowledge-catalog";
import type { KnowledgePodSelectionMenu } from "../../ConnectorsMenu";
import type { PodChoice } from "../../useJiraPodChoices";

const NO_BOUND_SCOPES: readonly [] = [];
const CAPSULE = "capsule:";
const CAPSULE_SET = "capsule-set:";

/** Every listed Pod, capsules first: a capsule is ready once indexed, a set once it holds one. */
export function knowledgePodChoices(
  capsules: readonly CapsuleListEntry[],
  capsuleSets: readonly CapsuleSetListEntry[],
): readonly PodChoice[] {
  return [
    ...capsules.map((capsule) => ({
      id: `${CAPSULE}${capsule.id}`,
      name: capsule.displayName,
      ready: isReadyCapsule(capsule),
    })),
    ...capsuleSets.map((set) => ({
      id: `${CAPSULE_SET}${set.id}`,
      name: set.displayName,
      ready: set.capsuleCount > 0,
    })),
  ];
}

/** The start request's selection for the switched-on Pods; an unknown key adds nothing. */
export function knowledgeScopesOf(
  selected: readonly string[],
): readonly CodingWorkbenchKnowledgeScope[] {
  return selected.flatMap((key): CodingWorkbenchKnowledgeScope[] => {
    if (key.startsWith(CAPSULE_SET))
      return [{ kind: "capsule-set", capsuleSetId: key.slice(CAPSULE_SET.length) }];
    if (key.startsWith(CAPSULE)) return [{ kind: "capsule", capsuleId: key.slice(CAPSULE.length) }];
    return [];
  });
}

/**
 * The Knowledge Pods the human switches on for the next run, none by default. Like the Jira and
 * GitHub Pods, the selection lives only in this window and a Pod counts only while it is still
 * listed as ready, so a Pod that was removed or is re-indexing never rides along unseen.
 */
export function useCodingWorkbenchKnowledgePods(): {
  readonly menu: KnowledgePodSelectionMenu;
  readonly knowledgeScopes: readonly CodingWorkbenchKnowledgeScope[] | undefined;
  readonly reload: () => void;
} {
  const catalog = useKnowledgeCatalog(NO_BOUND_SCOPES);
  const [picked, setPicked] = useState<readonly string[]>([]);
  const failed = catalog.loadError !== null;
  const pods = knowledgePodChoices(catalog.capsules, catalog.capsuleSets);
  const selected = failed
    ? []
    : picked.filter((key) => pods.some((pod) => pod.id === key && pod.ready));
  return {
    menu: {
      pods,
      selected,
      loading: catalog.loading,
      failed,
      onToggle: (podId, on): void => {
        setPicked((current) =>
          on
            ? [...current.filter((key) => key !== podId), podId]
            : current.filter((key) => key !== podId),
        );
      },
    },
    knowledgeScopes: selected.length === 0 ? undefined : knowledgeScopesOf(selected),
    reload: catalog.refreshOnPickerOpen,
  };
}
