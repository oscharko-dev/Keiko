"use client";

import type { ReactNode } from "react";
import type { GatewaySetupEmbeddingChangePreview } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import { useLocale } from "@/lib/i18n";
import { useSettingsTranslate as useTranslate, type SettingsMessageKey } from "./settings-i18n";

export function searchModelChangeAction(
  preview: GatewaySetupEmbeddingChangePreview,
): SettingsMessageKey {
  if (preview.toModelId === null) return "settings.models.roleConfirmNoSearch";
  return preview.podCount === 0
    ? "settings.models.roleConfirmSearchOnly"
    : "settings.models.roleConfirmSearch";
}

function searchModelChangeDescription(
  preview: GatewaySetupEmbeddingChangePreview,
): SettingsMessageKey {
  if (preview.toModelId === null) return "settings.models.roleChangeNoSearchModel";
  if (preview.podCount === 0) return "settings.models.roleUseSearchModel";
  return preview.fromModelId === preview.toModelId
    ? "settings.models.roleChangeSearchConnection"
    : "settings.models.roleChangeSearchModel";
}

export function SearchModelChangeImpact({
  preview,
}: {
  readonly preview: GatewaySetupEmbeddingChangePreview;
}): ReactNode {
  const t = useTranslate();
  const numbers = new Intl.NumberFormat(useLocale());
  return (
    <>
      <p>
        {t("settings.models.roleChangeSearchCounts", {
          pods: numbers.format(preview.podCount),
          documents: numbers.format(preview.documentCount),
        })}
      </p>
      <p>{t(searchModelChangeDescription(preview), { model: preview.toModelId ?? "" })}</p>
      {preview.podCount > 0 && preview.toModelId !== null ? (
        <p>{t("settings.models.roleChangeSearchNext")}</p>
      ) : null}
    </>
  );
}
