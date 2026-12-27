"use client";

import type { ReactNode } from "react";
import type { KnowledgePodRetrievalActivity } from "@oscharko-dev/keiko-contracts";

import { LevelGlyph } from "@/app/local-knowledge/level-glyph";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useConnectorWindows } from "./connector-windows-context";
import { Button } from "./widgets/shared/Button";
import { InlineMessage } from "./widgets/shared/InlineMessage";

/** Says that passages were found by keywords only, because the search model did not answer. */
export function PodKeywordOnlyNotice({
  activity,
}: {
  readonly activity: KnowledgePodRetrievalActivity | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const manageModels = useConnectorWindows()?.manageModels;
  const pods = activity?.pods.filter((pod) => pod.keywordOnly === true) ?? [];
  if (pods.length === 0) return null;
  return (
    <InlineMessage
      role="note"
      tone="hint"
      compact
      icon={<LevelGlyph level="hint" />}
      title={t("grounded.keywordOnly.title")}
      body={t("grounded.keywordOnly.body", {
        pods: pods.map((pod) => pod.displayName).join(", "),
      })}
      actions={
        manageModels === undefined ? undefined : (
          <Button size="sm" onClick={manageModels}>
            {t("grounded.keywordOnly.action")}
          </Button>
        )
      }
    />
  );
}
