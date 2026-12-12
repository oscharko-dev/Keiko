"use client";

import type { ReactNode } from "react";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { ConfirmDialog } from "./ConfirmDialog";

export type WorktreeMutationConfirmation =
  { readonly kind: "branch-switch"; readonly branchName: string } | { readonly kind: "pull" };

interface WorktreeMutationConfirmDialogProps {
  readonly request: WorktreeMutationConfirmation;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

export function WorktreeMutationConfirmDialog({
  request,
  onCancel,
  onConfirm,
}: WorktreeMutationConfirmDialogProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const branchSwitch = request.kind === "branch-switch";
  return (
    <ConfirmDialog
      title={
        branchSwitch
          ? t("gitClientWindow.confirm.branchSwitch.title")
          : t("gitClientWindow.confirm.pull.title")
      }
      body={
        branchSwitch
          ? t("gitClientWindow.confirm.branchSwitch.body", { branch: request.branchName })
          : t("gitClientWindow.confirm.pull.body")
      }
      cancelLabel={t("gitClientWindow.confirm.cancel")}
      confirmLabel={
        branchSwitch
          ? t("gitClientWindow.confirm.branchSwitch.action")
          : t("gitClientWindow.confirm.pull.action")
      }
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
