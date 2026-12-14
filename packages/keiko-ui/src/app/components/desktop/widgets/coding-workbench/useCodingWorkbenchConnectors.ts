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
import { usePodChoices } from "../../useJiraPodChoices";
import { useMcpServerChoices } from "../../useMcpServerChoices";
import { useCodingWorkbenchKnowledgePods } from "./useCodingWorkbenchKnowledgePods";

function useGitHubRunSelection(): {
  readonly menu: NonNullable<ConnectorsMenuProps["github"]>;
  readonly reload: () => void;
  readonly seed: (podId: string | null) => void;
} {
  const catalog = useGitHubPodsCatalog(false);
  const [picked, setPicked] = useState<string>();
  const pods = gitHubPodChoices(catalog.pods);
  const ready = !catalog.failed && pods.some((pod) => pod.id === picked && pod.ready);
  return {
    menu: {
      pods,
      boundPodId: ready ? picked : undefined,
      loading: catalog.loading,
      failed: catalog.failed,
      onChange: (podId) => setPicked(podId ?? undefined),
    },
    reload: catalog.reload,
    seed: (podId): void => {
      setPicked(podId ?? undefined);
    },
  };
}

/** The next start's explicit Jira administration grant, cleared once its Pod stops being ready. */
function useJiraAdministration(
  { failed, loading }: { readonly failed: boolean; readonly loading: boolean },
  jiraPodId: string | undefined,
): readonly [boolean, (podId: string | undefined) => void] {
  const [administrationPodId, setAdministrationPodId] = useState<string>();
  // Clear the next-start selection permanently when readiness is lost; this does not revoke a run.
  // A catalog still loading has proven nothing yet, so a grant filled from a recovered run's
  // selection waits for it instead of being dropped before its Pod could be listed.
  useEffect(() => {
    if (
      !loading &&
      administrationPodId !== undefined &&
      (failed || administrationPodId !== jiraPodId)
    )
      setAdministrationPodId(undefined);
  }, [administrationPodId, failed, loading, jiraPodId]);
  return [
    !failed && jiraPodId !== undefined && administrationPodId === jiraPodId,
    setAdministrationPodId,
  ];
}

/** The Pod a frozen selection granted Jira administration for, if it did. */
function administrationPodOf(selection: CodingWorkbenchRunStartSelection): string | undefined {
  return selection.connectorScopes.includes("issue-tracker.admin")
    ? (selection.jiraPodId ?? undefined)
    : undefined;
}

interface ConnectorSetters {
  readonly setPicked: (podId: string) => void;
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
    setters.setPicked(selection.jiraPodId ?? "");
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
  | "onServersChange"
  | "onPodChange"
  | "onOpen"
>;

/**
 * The connectors the human selects for the next run (owner decision 2026-11-02): the centrally
 * configured MCP servers, every one offered until the person narrows them, and at most one Jira
 * Pod, none by default. The selection is sent with the start; the server alone decides what the
 * run may use. It is never remembered beyond this window, and a Pod only counts while it is still
 * offered as ready, so a Pod that stopped being usable can never ride along unseen.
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
} {
  const servers = useMcpServerChoices();
  const catalog = usePodChoices(list, true);
  const github = useGitHubRunSelection();
  const knowledge = useCodingWorkbenchKnowledgePods();
  const [picked, setPicked] = useState("");
  const [mcpServers, setMcpServers] = useState<readonly string[] | undefined>(undefined);
  const jiraPodId = catalog.pods.some((pod) => pod.id === picked && pod.ready) ? picked : undefined;
  const [jiraAdministrationEnabled, setAdministrationPodId] = useJiraAdministration(
    catalog,
    jiraPodId,
  );
  return {
    menu: {
      servers: servers.servers,
      selectedServers: mcpServers,
      pods: catalog.pods,
      boundPodId: jiraPodId,
      github: github.menu,
      knowledge: knowledge.menu,
      jiraAdministrationEnabled,
      onJiraAdministrationChange: (enabled) =>
        setAdministrationPodId(enabled && !catalog.failed ? jiraPodId : undefined),
      loading: servers.loading || catalog.loading,
      failed: servers.failed || catalog.failed,
      onServersChange: (selection) => setMcpServers(selection ?? undefined),
      onPodChange: (podId): void => {
        setAdministrationPodId(undefined);
        setPicked(podId ?? "");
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
    seed: selectionSeeder({ setPicked, setAdministrationPodId, github, knowledge, setMcpServers }),
  };
}
