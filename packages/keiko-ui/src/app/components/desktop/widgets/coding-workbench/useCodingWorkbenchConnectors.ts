"use client";

import { useEffect, useState } from "react";
import type {
  CodingWorkbenchConnectorScope,
  CodingWorkbenchKnowledgeScope,
} from "@oscharko-dev/keiko-contracts";

import { listAtlassianConnectors } from "@/lib/atlassian-connectors-api";
import type { CodingWorkbenchMcpSelectionPolicy } from "@/lib/coding-workbench-live-state";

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
} {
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
    if (!enabled || admitsNewPick(list, jiraPodId ?? null))
      setAdministrationPodId(enabled ? jiraPodId : undefined);
  };
}

/** What the composer's connector menu shows and changes; the window owns the selection. */
export type CodingWorkbenchConnectors = Pick<
  ConnectorsMenuProps,
  | "servers"
  | "selectedServers"
  | "configuredMcpSelection"
  | "serverSelectionPending"
  | "pods"
  | "boundPodId"
  | "github"
  | "knowledge"
  | "jiraAdministrationEnabled"
  | "onJiraAdministrationChange"
  | "loading"
  | "failed"
  | "serversFailed"
  | "onRetryServers"
  | "podsLoading"
  | "podsFailed"
  | "onRetryPods"
  | "onServersChange"
  | "onPodChange"
  | "onOpen"
  | "podsUnsupported"
>;

interface WorkbenchConnectorSelection {
  readonly menu: CodingWorkbenchConnectors;
  readonly jiraPodId: string | undefined;
  readonly githubPodId: string | undefined;
  readonly knowledgeScopes: readonly CodingWorkbenchKnowledgeScope[] | undefined;
  readonly connectorScopes: readonly CodingWorkbenchConnectorScope[] | undefined;
  readonly mcpServers: readonly string[] | undefined;
}

/**
 * The one place the runtime's Pod capability meets the selection (#4698 review): only a runtime
 * whose readiness said it serves Pods (`podTools`) sends a picked Pod with the start. One that said
 * it does not shows a single line in place of the Pod lists; one not read yet offers and sends none.
 */
export function withPodTools(
  selection: WorkbenchConnectorSelection,
  podTools: boolean | null,
): WorkbenchConnectorSelection {
  if (podTools === true) return selection;
  return {
    ...selection,
    menu: {
      ...selection.menu,
      pods: [],
      boundPodId: undefined,
      github: undefined,
      knowledge: undefined,
      jiraAdministrationEnabled: false,
      podsUnsupported: podTools === false,
    },
    jiraPodId: undefined,
    githubPodId: undefined,
    knowledgeScopes: undefined,
    connectorScopes: undefined,
  };
}

function useConfiguredMcpPicks(policy: CodingWorkbenchMcpSelectionPolicy): {
  readonly servers: readonly string[] | undefined;
  readonly update: ConnectorsMenuProps["onServersChange"];
} {
  const [picked, setPicked] = useState<{
    readonly policy: CodingWorkbenchMcpSelectionPolicy;
    readonly servers: readonly string[] | undefined;
  }>({ policy, servers: undefined });
  // Picks belong to the policy that gave those switches their meaning.
  const current = picked.policy === policy ? picked.servers : undefined;
  if (picked.policy !== policy) setPicked({ policy, servers: undefined });
  return {
    servers: current ?? (policy === "implicit" ? undefined : []),
    update: (servers): void => {
      if (policy !== "pending") setPicked({ policy, servers: servers ?? undefined });
    },
  };
}

/**
 * The connectors the human selects for the next run (owner decision 2026-11-02): the centrally
 * configured MCP servers and at most one Jira Pod. A backend can require explicit server picks,
 * beginning with an empty selection. The selection is sent with the start; the server decides what the
 * run may use. It is never remembered beyond this window. A chosen Pod that is not ready stays
 * chosen and shown as unavailable, and the server refuses the start, so it never rides along or
 * drops out unseen (`heldPick`).
 */
export function useCodingWorkbenchConnectors(
  list = listAtlassianConnectors,
  mcpSelectionPolicy: CodingWorkbenchMcpSelectionPolicy = "implicit",
): WorkbenchConnectorSelection {
  const servers = useMcpServerChoices();
  const { catalog, jiraPodId, jiraAdministrationEnabled, setAdministrationPodId, setPicked } =
    useJiraRunSelection(list);
  const github = useGitHubRunSelection();
  const knowledge = useCodingWorkbenchKnowledgePods();
  const mcp = useConfiguredMcpPicks(mcpSelectionPolicy);
  return {
    menu: {
      servers: servers.servers,
      selectedServers: mcp.servers,
      configuredMcpSelection: mcpSelectionPolicy === "explicit" ? "explicit" : undefined,
      serverSelectionPending: mcpSelectionPolicy === "pending",
      pods: catalog.pods,
      boundPodId: jiraPodId,
      github: github.menu,
      knowledge: { ...knowledge.menu, onRetry: knowledge.reload },
      jiraAdministrationEnabled,
      onJiraAdministrationChange: administrationChange(catalog, jiraPodId, setAdministrationPodId),
      loading: servers.loading,
      // The selection is local to this window: nothing is saved, so no save alert; each list that
      // did not load says so in its own section (#4698 review).
      failed: false,
      serversFailed: servers.failed,
      onRetryServers: servers.reload,
      podsLoading: catalog.loading,
      podsFailed: catalog.failed,
      onRetryPods: catalog.reload,
      onServersChange: mcp.update,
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
    mcpServers: mcp.servers,
  };
}
