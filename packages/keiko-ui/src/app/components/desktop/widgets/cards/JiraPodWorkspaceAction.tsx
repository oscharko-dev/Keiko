"use client";

import { Button } from "../shared/Button";
import type { ReactNode } from "react";
import type { AtlassianConnectorMetadata } from "@/lib/atlassian-connectors-api";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import {
  LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE,
  dispatchConnectorDrop,
  getWorkspaceCenter,
  serializeLocalKnowledgeConnectorDrag,
  type LocalKnowledgeConnectorDragPayload,
} from "@/app/local-knowledge/connector-drag";

export function JiraPodWorkspaceAction({
  connector,
  disabled = false,
  primary = false,
}: {
  readonly connector: AtlassianConnectorMetadata;
  readonly disabled?: boolean;
  readonly primary?: boolean;
}): ReactNode {
  if (connector.deployment !== "data-center" || connector.livePod === undefined) return null;
  return (
    <LivePodWorkspaceAction
      payload={{ kind: "jira-live", id: connector.livePod.podId, label: connector.displayName }}
      disabled={disabled}
      primary={primary}
    />
  );
}

function LivePodWorkspaceAction({
  payload,
  disabled = false,
  primary = false,
  ariaLabel,
}: {
  readonly payload: LocalKnowledgeConnectorDragPayload;
  readonly disabled?: boolean;
  readonly primary?: boolean;
  readonly ariaLabel?: string;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <Button
      type="button"
      aria-label={ariaLabel}
      variant={primary ? "primary" : "ghost"}
      disabled={disabled}
      draggable={!disabled}
      title={t(
        payload.kind === "github-live" ? "githubPods.workspaceHint" : "chat.jira.workspaceHint",
      )}
      onDragStart={(event) => {
        if (disabled) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData(
          LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE,
          serializeLocalKnowledgeConnectorDrag(payload),
        );
      }}
      onClick={() => {
        const center = getWorkspaceCenter();
        if (!disabled && center !== null) dispatchConnectorDrop(payload, center);
      }}
    >
      {t("chat.jira.addToWorkspace")}
    </Button>
  );
}
