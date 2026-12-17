"use client";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { CHAT_TOOL_DEFAULT_MODE } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type { Chat } from "@/lib/types";
import type { UpdateChatInput } from "@/lib/api";
import { listAtlassianConnectors } from "@/lib/atlassian-connectors-api";
import { canonicalGroundingChat, updateGroundingScopes } from "@/lib/chat-grounding-mutation";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";
import { ConnectorsMenu, type GitHubPodSelectionMenu } from "./ConnectorsMenu";
import { useConnectorRefresh } from "./useConnectorRefresh";
import { listGitHubPods } from "@/lib/github-pods-api";
import {
  gitHubPodChoices,
  useGitHubPodsCatalog,
  type GitHubPodsCatalog,
} from "./useGitHubPodChoices";
import { usePodChoices } from "./useJiraPodChoices";
import { jiraConnectorFailureCode, jiraFailureCode } from "./jiraFailureText";
import { useMcpServerChoices } from "./useMcpServerChoices";
import { beginChatConnectorEvidence } from "./chat-connector-evidence";
import { admitsNewPick } from "./podPickAdmission";

export interface ChatConnectorsControlProps {
  readonly chat: Chat;
  readonly onChatChanged: (chat: Chat) => void;
  readonly onManageServers?: (() => void) | undefined;
  readonly onManagePods?: (() => void) | undefined;
  readonly persist?: typeof updateGroundingScopes;
  readonly list?: typeof listAtlassianConnectors;
  readonly listGitHub?: typeof listGitHubPods;
}

function reportConnectorFailure(message: string, error: unknown): void {
  reportClientDiagnostic(message, {
    kind: "other",
    correlationId: newClientCorrelationId(),
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

type PublicationOutcome = "applied" | "stale" | "dropped";
interface ChatPublication {
  readonly latest: RefObject<Chat>;
  readonly publish: (updated: Chat, readFrom?: Chat) => PublicationOutcome;
}

function isOlderChatRevision(updated: Chat, current: Chat): boolean {
  return (
    updated.updatedAt < current.updatedAt ||
    (updated.jiraBindingGeneration ?? 0) < (current.jiraBindingGeneration ?? 0) ||
    (updated.githubBindingGeneration ?? 0) < (current.githubBindingGeneration ?? 0)
  );
}

function sameBindingRevision(updated: Chat, current: Chat): boolean {
  return (
    (updated.jiraBindingGeneration ?? 0) === (current.jiraBindingGeneration ?? 0) &&
    (updated.githubBindingGeneration ?? 0) === (current.githubBindingGeneration ?? 0)
  );
}

function publicationOutcome(current: Chat, updated: Chat, readFrom?: Chat): PublicationOutcome {
  if (current.id !== updated.id || current.projectPath !== updated.projectPath) return "dropped";
  if (isOlderChatRevision(updated, current)) return "stale";
  // Millisecond timestamps can collide. The server's monotonic binding generation orders
  // confirmed selections; otherwise an in-flight read cannot undo a publication it never saw.
  if (
    readFrom !== undefined &&
    current !== readFrom &&
    updated.updatedAt === current.updatedAt &&
    sameBindingRevision(updated, current)
  )
    return "stale";
  return "applied";
}

/** Reads and writes share one synchronous revision boundary, including before React renders. */
function useChatPublication(chat: Chat, onChatChanged: (chat: Chat) => void): ChatPublication {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const latest = useRef(chat);
  const rendered = useRef(chat);
  if (
    rendered.current !== chat &&
    (latest.current.id !== chat.id ||
      latest.current.projectPath !== chat.projectPath ||
      !isOlderChatRevision(chat, latest.current))
  ) {
    latest.current = chat;
  }
  rendered.current = chat;
  return {
    latest,
    publish(updated, readFrom): PublicationOutcome {
      if (!mounted.current) return "dropped";
      const outcome = publicationOutcome(latest.current, updated, readFrom);
      if (outcome !== "applied") return outcome;
      latest.current = updated;
      onChatChanged(updated);
      return "applied";
    },
  };
}

/** One PATCH at a time; canonical refreshes and PATCH replies use the same publication guard. */
function useChatConnectorPatch(
  chat: Chat,
  publication: ChatPublication,
  persist: typeof updateGroundingScopes,
): {
  busy: boolean;
  failed: boolean;
  failureCode: string | undefined;
  submit: (patch: UpdateChatInput) => void;
} {
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failedChat, setFailedChat] = useState<{ chatId: string; code: string | undefined }>();
  const submit = (patch: UpdateChatInput): void => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setFailedChat(undefined);
    const evidence = beginChatConnectorEvidence("chat connector selection");
    void persist(publication.latest.current, patch, publication.publish)
      .then((updated) => evidence.settle(publication.publish(updated)))
      .catch((error: unknown) => {
        evidence.settle("failed");
        reportConnectorFailure("Chat connector selection failed.", error);
        setFailedChat({ chatId: chat.id, code: jiraFailureCode(error) });
      })
      .finally(() => {
        locked.current = false;
        setBusy(false);
      });
  };
  const failure = failedChat?.chatId === chat.id ? failedChat : undefined;
  return { busy, failed: failure !== undefined, failureCode: failure?.code, submit };
}

function selectedChatToolMode(chat: Chat): NonNullable<Chat["toolMode"]> {
  return chat.effectiveToolMode ?? chat.toolMode ?? CHAT_TOOL_DEFAULT_MODE;
}

/** A pod deleted or re-verified elsewhere changes the binding; read the Chat again. */
function useCanonicalChatRefresh(publication: ChatPublication): void {
  useConnectorRefresh(() => {
    const evidence = beginChatConnectorEvidence("chat connector refresh");
    const before = publication.latest.current;
    void canonicalGroundingChat(before, undefined, evidence.correlationId)
      .then((updated) => evidence.settle(publication.publish(updated, before)))
      .catch((error: unknown) => {
        evidence.settle("failed");
        reportConnectorFailure("Chat connector refresh failed.", error);
      });
  });
}

function connectorFeedback(
  servers: Pick<ReturnType<typeof useMcpServerChoices>, "loading" | "failed" | "reload">,
  pods: Pick<ReturnType<typeof usePodChoices>, "loading" | "failed" | "reload">,
  patch: {
    readonly busy: boolean;
    readonly failed: boolean;
    readonly failureCode?: string | undefined;
  },
): {
  readonly loading: boolean;
  readonly busy: boolean;
  readonly failed: boolean;
  readonly failureCode: string | undefined;
  readonly serversFailed: boolean;
  readonly onRetryServers: () => void;
  readonly podsLoading: boolean;
  readonly podsFailed: boolean;
  readonly onRetryPods: () => void;
} {
  return {
    loading: servers.loading,
    serversFailed: servers.failed,
    onRetryServers: servers.reload,
    // The Jira rows and grant read the Jira list's own state (#4698 lab audit).
    podsLoading: pods.loading,
    podsFailed: pods.failed,
    onRetryPods: pods.reload,
    busy: patch.busy,
    // The save alert is the change's own: a list that did not load says so in its section.
    failed: patch.failed,
    failureCode: patch.failed ? jiraConnectorFailureCode(patch.failureCode) : undefined,
  };
}

function gitHubMenu(
  catalog: GitHubPodsCatalog,
  boundPodId: string | undefined,
  submit: (patch: UpdateChatInput) => void,
): GitHubPodSelectionMenu {
  const pods = gitHubPodChoices(catalog.pods);
  return {
    pods,
    boundPodId,
    loading: catalog.loading,
    failed: catalog.failed,
    onChange: (githubPodId): void => {
      if (admitsNewPick({ failed: catalog.failed, pods }, githubPodId)) submit({ githubPodId });
    },
    onRetry: catalog.reload,
  };
}

// Switching the grant off always goes; switching it on follows the one pick rule (#4698).
function administrationChange(
  admitPick: ReturnType<typeof usePodChoices>["admitPick"],
  podId: string | undefined,
  submit: (patch: UpdateChatInput) => void,
): (enabled: boolean) => void {
  return (jiraAdministrationEnabled) => {
    if (!jiraAdministrationEnabled || (podId !== undefined && admitPick(podId)))
      submit({ jiraAdministrationEnabled });
  };
}

export function ChatConnectorsControl({
  chat,
  onChatChanged,
  onManageServers,
  onManagePods,
  persist = updateGroundingScopes,
  list = listAtlassianConnectors,
  listGitHub = listGitHubPods,
}: ChatConnectorsControlProps): ReactNode {
  const servers = useMcpServerChoices();
  const pods = usePodChoices(list, true);
  const github = useGitHubPodsCatalog(chat.githubPodBinding !== undefined, listGitHub);
  const publication = useChatPublication(chat, onChatChanged);
  const patch = useChatConnectorPatch(chat, publication, persist);
  useCanonicalChatRefresh(publication);
  return (
    <ConnectorsMenu
      servers={servers.servers}
      selectedServers={chat.mcpServers}
      pods={pods.pods}
      boundPodId={chat.jiraPodBinding?.podId}
      github={gitHubMenu(github, chat.githubPodBinding?.podId, patch.submit)}
      jiraAdministrationEnabled={chat.jiraAdministrationEnabled === true}
      onJiraAdministrationChange={administrationChange(
        pods.admitPick,
        chat.jiraPodBinding?.podId,
        patch.submit,
      )}
      {...connectorFeedback(servers, pods, patch)}
      mode={{
        value: selectedChatToolMode(chat),
        ceiling: chat.toolModeCeiling ?? CHAT_TOOL_DEFAULT_MODE,
        onChange: (toolMode) => patch.submit({ toolMode }),
      }}
      onServersChange={(mcpServers) => patch.submit({ mcpServers })}
      onPodChange={(jiraPodId) => {
        if (pods.admitPick(jiraPodId))
          patch.submit({ jiraPodId, jiraAdministrationEnabled: false });
      }}
      onOpen={() => {
        servers.reload();
        pods.reload();
        github.reload();
      }}
      onManageServers={onManageServers}
      onManagePods={onManagePods}
    />
  );
}
