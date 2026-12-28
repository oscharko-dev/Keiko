import type { ReactNode } from "react";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { ChatDraftStatus } from "../../../ChatDraftStatus";
import { Button } from "../../shared/Button";
import { InlineMessage } from "../../shared/InlineMessage";
import { Icons } from "../../../Icons";
import type { useRepositoryCommitDraft } from "./useRepositoryCommitDraft";

const AlertIcon = Icons.alert;

type Storage = ReturnType<typeof useRepositoryCommitDraft>;

export function RepositoryCommitDraftNotice({
  persistence,
  recovery,
  unverified,
}: Pick<Storage, "persistence" | "recovery"> & { readonly unverified: boolean }): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <>
      {recovery !== undefined && (
        <InlineMessage
          announce
          compact
          tone="warn"
          icon={<AlertIcon size={18} />}
          title={t("chat.draft.title.notSaved")}
          body={
            <>
              <span>{t("commitComposer.draft.otherCheckout")}</span>
              <textarea
                readOnly
                aria-label={t("commitComposer.draft.otherCheckout")}
                value={recovery.text}
              />
            </>
          }
          actions={
            <Button size="sm" variant="ghost" onClick={recovery.discard}>
              {t("chat.skills.discard")}
            </Button>
          }
        />
      )}
      {persistence === undefined && unverified ? (
        <output>{t("chat.draft.title.notLoaded")}</output>
      ) : (
        <ChatDraftStatus persistence={persistence} composer />
      )}
    </>
  );
}
