"use client";

import { useEffect, useState } from "react";
import type {
  CodingWorkbenchConnectorScope,
  CodingWorkbenchKnowledgeScope,
  CodingWorkbenchRunStartSelection,
} from "@oscharko-dev/keiko-contracts";

import { listAtlassianConnectors } from "@/lib/atlassian-connectors-api";

import type { ConnectorsMenuProps } from "../../ConnectorsMenu";
import { gitHubPodChoices, useGitHubPodsCatalog } from "../../useGitHubPodChoices";
import { type PodChoice, usePodChoices } from "../../useJiraPodChoices";
import { useMcpServerChoices } from "../../useMcpServerChoices";
import { useCodingWorkbenchKnowledgePods } from "./useCodingWorkbenchKnowledgePods";
import { admitsNewPick } from "../../podPickAdmission";

/**
 * One rule for every Pod pick (#4698): the request carries the person's pick, and only a list read
 * without failure that no longer names the Pod drops it. While the list loads, after a failed read
 * or while the Pod is not ready, the pick stays chosen and is shown as unavailable; the server's
 * start admission judges it and refuses with its own closed reason, so a Pod never leaves a run
 * unseen.
 */
function heldPick(picked: string | undefined, list: PodList): string | undefined {
  if (picked === undefined || list.loading || list.failed) return picked;
  return list.pods.some((pod) => pod.id === picked) ? picked : undefined;
}

interface PodList {
  readonly loading: boolean;
  readonly failed: boolean;
  readonly pods: readonly PodChoice[];
}

/**
 * The stored pick under `heldPick`: once a read list drops it, the stored pick is cleared too, so a
 * Pod that a later read lists again never comes back unseen.
 */
function useHeldPick(
  list: PodList,
): readonly [string | undefined, (podId: string | undefined) => void] {
  const [picked, setPicked] = useState<string>();
  const held = heldPick(picked, list);
  useEffect(() => {
    if (picked !== undefined && held === undefined) setPicked(undefined);
  }, [picked, held]);
  return [held, setPicked];
}

function useGitHubRunSelection(): {
  readonly menu: NonNullable<ConnectorsMenuProps["github"]>;
  readonly reload: () => void;
  readonly seed: (podId: string | null) => void;
} {
  // Read at once, like the Jira list: a pick filled from a recovered run is judged by a read list.
  const catalog = useGitHubPodsCatalog(true);
  const list: PodList = {
    loading: catalog.loading,
    failed: catalog.failed,
    pods: gitHubPodChoices(catalog.pods),
  };
  const [boundPodId, setPicked] = useHeldPick(list);
  return {
    menu: {
      pods: list.pods,
      boundPodId,
      loading: catalog.loading,
      failed: catalog.failed,
      onChange: (podId): void => {
        if (admitsNewPick(list, podId)) setPicked(podId ?? undefined);
      },
      onRetry: catalog.reload,
    },
    reload: catalog.reload,
    seed: (podId): void => {
      setPicked(podId ?? undefined);
    },
  };
}

/** The next start's explicit Jira administration grant, which lives and goes with its Pod pick. */
function useJiraAdministration(
  list: PodList,
  jiraPodId: string | undefined,
): readonly [boolean, (podId: string | undefined) => void] {
  const [administrationPodId, setAdministrationPodId] = useState<string>();
  // The grant goes with its Pod pick, and also once a Jira read list without failure proves the
  // Pod is not usable (not listed, or listed not ready): then the menu cannot show it switched on,
  // and administration must never come back unseen. A list that loads or failed has proven nothing,
  // so the grant is kept and stays shown and removable, the same rule as the Pod pick and the Chat
  // grant (#4698 lab audit).
  const proven = !list.loading && !list.failed;
  const usable = list.pods.some((pod) => pod.id === jiraPodId && pod.ready);
  useEffect(() => {
    if (administrationPodId === undefined) return;
    if (administrationPodId !== jiraPodId || (proven && !usable)) setAdministrationPodId(undefined);
  }, [administrationPodId, jiraPodId, proven, usable]);
  return [jiraPodId !== undefined && administrationPodId === jiraPodId, setAdministrationPodId];
}

/** The Jira Pod pick and its administration grant, held by the one Pod-pick rule (`heldPick`). */
function useJiraRunSelection(list: typeof listAtlassianConnectors): {
  readonly catalog: ReturnType<typeof usePodChoices>;
  readonly jiraPodId: string | undefined;
  readonly jiraAdministrationEnabled: boolean;
  readonly setAdministrationPodId: (podId: string | undefined) => void;
  readonly setPicked: (podId: string | undefined) => void;
} {
  const catalog = usePodChoices(list, true);
  const [jiraPodId, setPicked] = useHeldPick(catalog);
  const [jiraAdministrationEnabled, setAdministrationPodId] = useJiraAdministration(
    catalog,
    jiraPodId,
  );
  return { catalog, jiraPodId, jiraAdministrationEnabled, setAdministrationPodId, setPicked };
}

/** Switching the grant off always goes; switching it on follows the one pick rule (#4698). */
function administrationChange(
  list: PodList,
  jiraPodId: string | undefined,
  setAdministrationPodId: (podId: string | undefined) => void,
): (enabled: boolean) => void {
  return (enabled) => {
    if (!enabled) setAdministrationPodId(undefined);
    else if (admitsNewPick(list, jiraPodId ?? null)) setAdministrationPodId(jiraPodId);
  };
}

/** The Pod a frozen selection granted Jira administration for, if it did. */
function administrationPodOf(selection: CodingWorkbenchRunStartSelection): string | undefined {
  return selection.connectorScopes.includes("issue-tracker.admin")
    ? (selection.jiraPodId ?? undefined)
    : undefined;
}

interface ConnectorSetters {
  readonly setPicked: (podId: string | undefined) => void;
  readonly setAdministrationPodId: (podId: string | undefined) => void;
  readonly github: { readonly seed: (podId: string | null) => void };
  readonly knowledge: {
    readonly seed: (scopes: readonly CodingWorkbenchKnowledgeScope[]) => void;
  };
  readonly setMcpServers: (servers: readonly string[] | undefined) => void;
}

/** Fills every connector control from a recovered run's frozen selection (#4698). */
function selectionSeeder(
  setters: ConnectorSetters,
): (selection: CodingWorkbenchRunStartSelection) => void {
  return (selection) => {
    setters.setPicked(selection.jiraPodId ?? undefined);
    setters.setAdministrationPodId(administrationPodOf(selection));
    setters.github.seed(selection.githubPodId);
    setters.knowledge.seed(selection.knowledgeScopes);
    setters.setMcpServers(
      selection.mcpServers === "all-enabled" ? undefined : selection.mcpServers,
    );
  };
}

/** What the composer's connector menu shows and changes; the window owns the selection. */
export type CodingWorkbenchConnectors = Pick<
  ConnectorsMenuProps,
  | "servers"
  | "selectedServers"
  | "pods"
  | "boundPodId"
  | "github"
  | "knowledge"
  | "jiraAdministrationEnabled"
  | "onJiraAdministrationChange"
  | "loading"
  | "failed"
  | "podsLoading"
  | "podsFailed"
  | "onRetryPods"
  | "onServersChange"
  | "onPodChange"
  | "onOpen"
>;

/**
 * The connectors the human selects for the next run (owner decision 2026-11-02): the centrally
 * configured MCP servers, every one offered until the person narrows them, and at most one Jira
 * Pod, none by default. The selection is sent with the start; the server alone decides what the
 * run may use. It is never remembered beyond this window. A chosen Pod that is not ready stays
 * chosen and shown as unavailable, and the server refuses the start, so it never rides along or
 * drops out unseen (`heldPick`).
 */
export function useCodingWorkbenchConnectors(list = listAtlassianConnectors): {
  readonly menu: CodingWorkbenchConnectors;
  readonly jiraPodId: string | undefined;
  readonly githubPodId: string | undefined;
  readonly knowledgeScopes: readonly CodingWorkbenchKnowledgeScope[] | undefined;
  readonly connectorScopes: readonly CodingWorkbenchConnectorScope[] | undefined;
  readonly mcpServers: readonly string[] | undefined;
  /**
   * Fills the menu with a recovered run's frozen selection (#4698), so the composer shows what its
   * Retry uses; the person may then narrow it before retrying.
   */
  readonly seed: (selection: CodingWorkbenchRunStartSelection) => void;
  /** Returns the menu to a fresh composer's selection, once the recovered run is left (#4698). */
  readonly reset: () => void;
} {
  const servers = useMcpServerChoices();
  const { catalog, jiraPodId, jiraAdministrationEnabled, setAdministrationPodId, setPicked } =
    useJiraRunSelection(list);
  const github = useGitHubRunSelection();
  const knowledge = useCodingWorkbenchKnowledgePods();
  const [mcpServers, setMcpServers] = useState<readonly string[] | undefined>(undefined);
  return {
    menu: {
      servers: servers.servers,
      selectedServers: mcpServers,
      pods: catalog.pods,
      boundPodId: jiraPodId,
      github: github.menu,
      knowledge: { ...knowledge.menu, onRetry: knowledge.reload },
      jiraAdministrationEnabled,
      onJiraAdministrationChange: administrationChange(catalog, jiraPodId, setAdministrationPodId),
      loading: servers.loading || catalog.loading,
      failed: servers.failed || catalog.failed,
      podsLoading: catalog.loading,
      podsFailed: catalog.failed,
      onRetryPods: catalog.reload,
      onServersChange: (selection) => setMcpServers(selection ?? undefined),
      onPodChange: (podId): void => {
        if (!admitsNewPick(catalog, podId)) return;
        setAdministrationPodId(undefined);
        setPicked(podId ?? undefined);
      },
      onOpen: (): void => {
        for (const source of [servers, catalog, github, knowledge]) source.reload();
      },
    },
    jiraPodId,
    githubPodId: github.menu.boundPodId,
    knowledgeScopes: knowledge.knowledgeScopes,
    connectorScopes: jiraAdministrationEnabled ? ["issue-tracker.admin"] : undefined,
    mcpServers,
    ...seeding({ setPicked, setAdministrationPodId, github, knowledge, setMcpServers }),
  };
}

// A fresh composer's selection: no Pod, no scope, every enabled MCP server (owner decision
// 2026-11-02). Project Memory is not a menu control and is not set here.
const FRESH_START_SELECTION: CodingWorkbenchRunStartSelection = {
  projectMemory: { enabled: true },
  jiraPodId: null,
  githubPodId: null,
  knowledgeScopes: [],
  connectorScopes: [],
  mcpServers: "all-enabled",
};

function seeding(setters: ConnectorSetters): {
  readonly seed: (selection: CodingWorkbenchRunStartSelection) => void;
  readonly reset: () => void;
} {
  const seed = selectionSeeder(setters);
  return { seed, reset: (): void => seed(FRESH_START_SELECTION) };
}
