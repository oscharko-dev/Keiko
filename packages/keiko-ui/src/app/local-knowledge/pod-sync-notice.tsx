"use client";

// What a sync that did not end well says, on the overview and on the pod's page
// (design-system/messages.html#mapping): red for a sync that failed, amber for one that is incomplete
// or cannot be repeated, neutral for one that is already under way.

import type { ReactNode } from "react";
import { InlineMessage } from "@/app/components/desktop/widgets/shared/InlineMessage";
import { Button } from "@/app/components/desktop/widgets/shared/Button";
import { Icons } from "@/app/components/desktop/Icons";
import { syncFailureReasonKey } from "@/app/components/desktop/widgets/connectors/connector-labels";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { formatError } from "./format-error";
import { LevelGlyph } from "./level-glyph";
import {
  useLocalKnowledgeTranslate as useTranslate,
  type LocalKnowledgeMessageKey,
} from "./local-knowledge-i18n";
import { dismissPodSyncProblem, type PodSyncProblem } from "./pod-sync";

const { settings: SettingsIcon } = Icons;

/** A calm hint with one next step, never a coloured block ("Red only for real errors"). */
export function SearchModelHint({
  onOpenModelSettings,
  onDismiss,
}: {
  readonly onOpenModelSettings: (() => void) | undefined;
  readonly onDismiss?: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <InlineMessage
      title={t("localKnowledge.searchModel.title")}
      announce={onDismiss !== undefined}
      close={
        onDismiss === undefined ? undefined : { label: t("common.dismiss"), onClose: onDismiss }
      }
      body={t("localKnowledge.searchModel.description")}
      icon={<SettingsIcon size={16} />}
      data-docs-wide="true"
      actions={
        onOpenModelSettings === undefined ? undefined : (
          <Button variant="ghost" onClick={onOpenModelSettings}>
            {t("localKnowledge.searchModel.action")}
          </Button>
        )
      }
    />
  );
}

const VIEWS: Readonly<
  Record<
    Exclude<PodSyncProblem["kind"], "no-model">,
    { readonly tone: "danger" | "warn" | "info"; readonly title: LocalKnowledgeMessageKey }
  >
> = {
  failed: { tone: "danger", title: "localKnowledge.sync.failed.title" },
  refused: { tone: "danger", title: "localKnowledge.sync.refused.title" },
  "pause-refused": { tone: "danger", title: "localKnowledge.failed.pause" },
  incomplete: { tone: "warn", title: "localKnowledge.sync.incomplete.title" },
  "no-connection": { tone: "warn", title: "localKnowledge.sync.noConnection.title" },
  "already-running": { tone: "info", title: "localKnowledge.sync.running.title" },
  "status-unavailable": { tone: "info", title: "localKnowledge.sync.statusUnavailable.title" },
  "search-model-change-open": {
    tone: "warn",
    title: "localKnowledge.detail.partial.modelChanging.title",
  },
  paused: { tone: "info", title: "localKnowledge.sync.paused.title" },
};

function useProblemText(problem: PodSyncProblem): string {
  const t = useTranslate();
  // The reasons are the ones the connector's own sync panel names.
  const connectorText = useOptionalWidgetTranslate();
  switch (problem.kind) {
    case "refused":
    case "pause-refused":
      return formatError(problem.error, t);
    case "search-model-change-open":
      return t("localKnowledge.sync.modelChangeOpen.description");
    case "paused":
      return t("localKnowledge.sync.paused.description");
    case "already-running":
      return t("localKnowledge.sync.running.description");
    case "no-model":
      return t("localKnowledge.searchModel.description");
    case "status-unavailable":
      return t("localKnowledge.sync.statusUnavailable.description");
    case "no-connection":
      return t("localKnowledge.sync.noConnection.description");
    default:
      return problem.reasons.map((reason) => connectorText(syncFailureReasonKey(reason))).join(" ");
  }
}

export function PodSyncNotice({
  capsuleId,
  name,
  problem,
  onOpenModelSettings,
  onClosed,
}: {
  readonly capsuleId: string;
  readonly name: string;
  readonly problem: PodSyncProblem;
  readonly onOpenModelSettings?: (() => void) | undefined;
  /** Takes the focus the close button leaves behind. */
  readonly onClosed: () => void;
}): ReactNode {
  const t = useTranslate();
  const body = useProblemText(problem);
  if (problem.kind === "no-model") {
    return (
      <SearchModelHint
        onOpenModelSettings={onOpenModelSettings}
        onDismiss={() => {
          dismissPodSyncProblem(capsuleId);
          onClosed();
        }}
      />
    );
  }
  const { tone, title } = VIEWS[problem.kind];
  return (
    <InlineMessage
      tone={tone}
      announce={tone === "danger" ? "now" : true}
      title={t(title, { name })}
      body={body}
      icon={<LevelGlyph level={tone} />}
      close={{
        label: t("common.dismiss"),
        onClose: () => {
          dismissPodSyncProblem(capsuleId);
          onClosed();
        },
      }}
    />
  );
}
