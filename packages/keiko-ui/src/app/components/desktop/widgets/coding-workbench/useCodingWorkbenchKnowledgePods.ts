"use client";

import { useState } from "react";
import type { CodingWorkbenchKnowledgeScope } from "@oscharko-dev/keiko-contracts";
import { CODING_WORKBENCH_KNOWLEDGE_SCOPES_MAX } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import type { CapsuleListEntry, CapsuleSetListEntry } from "@/lib/local-knowledge-api";

import {
  isReadyCapsule,
  isReadyCapsuleSet,
  modelMayReadKnowledgePod,
  useKnowledgeCatalog,
} from "../../knowledge-catalog";
import type { KnowledgePodChoice, KnowledgePodSelectionMenu } from "../../ConnectorsMenu";

const NO_BOUND_SCOPES: readonly [] = [];
const CAPSULE = "capsule:";
const CAPSULE_SET = "capsule-set:";

/**
 * Every listed Pod, capsules first, judged by the rule a run's start applies: a Pod is offered when
 * it (or every member of a Set) is ready AND its policy lets a model read its content. The server
 * still revalidates the selection at start, for a change made after it was chosen.
 */
export function knowledgePodChoices(
  capsules: readonly CapsuleListEntry[],
  capsuleSets: readonly CapsuleSetListEntry[],
): readonly KnowledgePodChoice[] {
  return [
    ...capsules.map((capsule) =>
      knowledgePodChoice(`${CAPSULE}${capsule.id}`, capsule, isReadyCapsule(capsule)),
    ),
    ...capsuleSets.map((set) =>
      knowledgePodChoice(`${CAPSULE_SET}${set.id}`, set, isReadyCapsuleSet(set)),
    ),
  ];
}

function knowledgePodChoice(
  id: string,
  entry: CapsuleListEntry | CapsuleSetListEntry,
  ready: boolean,
): KnowledgePodChoice {
  // Without the server's summary the policy is unknown, and the server's default for a Pod without
  // one denies model reading: such a Pod is not offered until its summary is known.
  const known = entry.knowledgePod !== undefined;
  const policyDenied = known && !modelMayReadKnowledgePod(entry);
  return {
    id,
    name: entry.displayName,
    ready: known && ready && !policyDenied,
    ...(policyDenied ? { unavailable: "policy-denied" as const } : {}),
  };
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
      limit: CODING_WORKBENCH_KNOWLEDGE_SCOPES_MAX,
      onToggle: (podId, on): void => {
        setPicked((current) => {
          const others = current.filter((key) => key !== podId);
          if (!on) return others;
          // A run reads at most the contract's number of Pods: one more is never added, and the
          // person's own selection is never cut.
          const live = others.filter((key) => pods.some((pod) => pod.id === key && pod.ready));
          return live.length >= CODING_WORKBENCH_KNOWLEDGE_SCOPES_MAX
            ? current
            : [...others, podId];
        });
      },
    },
    knowledgeScopes: selected.length === 0 ? undefined : knowledgeScopesOf(selected),
    reload: catalog.refreshOnPickerOpen,
  };
}
