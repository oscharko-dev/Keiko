"use client";

import { useEffect, useState } from "react";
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
import { admitsNewPick } from "../../podPickAdmission";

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

/** The picker key of one Knowledge scope: the inverse of `knowledgeScopesOf`. */
function knowledgePodKeyOf(scope: CodingWorkbenchKnowledgeScope): string {
  return scope.kind === "capsule-set"
    ? `${CAPSULE_SET}${scope.capsuleSetId}`
    : `${CAPSULE}${scope.capsuleId}`;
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
 * GitHub Pods, the selection lives only in this window. A chosen Pod that is unavailable for a
 * moment stays chosen, shown switched on and counted against the limit, so its return can never
 * push the selection past what a run reads; switching it off frees its place.
 *
 * The request carries the person's picks, ready or not, as the controls show them: the server's
 * start admission is the one place that judges a Pod, and it refuses a start whose Pod is
 * unavailable (`knowledge-pod-unavailable`) instead of letting the run go on without a Pod the
 * person sees switched on (#4698). Only a list read without failure that no longer names a Pod
 * drops it; loading, a failed read or no read yet never does.
 */
export function useCodingWorkbenchKnowledgePods(): {
  readonly menu: KnowledgePodSelectionMenu;
  readonly knowledgeScopes: readonly CodingWorkbenchKnowledgeScope[] | undefined;
  readonly reload: () => void;
  /** Shows exactly these Pods switched on: a recovered run's frozen selection (#4698). */
  readonly seed: (scopes: readonly CodingWorkbenchKnowledgeScope[]) => void;
} {
  const catalog = useKnowledgeCatalog(NO_BOUND_SCOPES);
  const [picked, setPicked] = useState<readonly string[]>([]);
  const failed = catalog.loadError !== null;
  const pods = knowledgePodChoices(catalog.capsules, catalog.capsuleSets);
  // Only a list read without failure can say a Pod is gone: while it loads, after a failure, or
  // before a first read, every pick stays chosen and goes to the server, which judges it (#4698).
  const read = catalog.loaded && !catalog.loading && !failed;
  const shown = read ? picked.filter((key) => pods.some((pod) => pod.id === key)) : picked;
  // A pick a read list dropped is cleared for good, so a Pod listed again never returns unseen.
  const dropped = picked.length !== shown.length;
  useEffect(() => {
    if (dropped) setPicked(shown);
  }, [dropped, shown]);
  const selected = shown.filter((key) => pods.some((pod) => pod.id === key && pod.ready));
  const held = shown.filter((key) => !selected.includes(key));
  return {
    menu: {
      pods,
      selected,
      held,
      loading: catalog.loading,
      failed,
      limit: CODING_WORKBENCH_KNOWLEDGE_SCOPES_MAX,
      onToggle: (podId, on): void => {
        if (on && !admitsNewPick({ failed, pods }, podId)) return;
        setPicked((current) => {
          const others = current.filter(
            (key) => key !== podId && (!read || pods.some((pod) => pod.id === key)),
          );
          if (!on) return others;
          // A run reads at most the contract's number of Pods, and every listed pick holds its
          // place even while unavailable: one more is never added, and the person's own
          // selection is never cut.
          return others.length >= CODING_WORKBENCH_KNOWLEDGE_SCOPES_MAX
            ? current
            : [...others, podId];
        });
      },
    },
    knowledgeScopes: shown.length === 0 ? undefined : knowledgeScopesOf(shown),
    reload: catalog.refreshOnPickerOpen,
    seed: (scopes): void => {
      setPicked(scopes.map(knowledgePodKeyOf));
    },
  };
}
