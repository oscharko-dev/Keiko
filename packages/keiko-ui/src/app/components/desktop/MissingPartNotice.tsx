"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { useTranslate } from "@/lib/i18n";
import { Icons } from "./Icons";
import { missingPart } from "./optionalPart";
import { Button } from "./widgets/shared/Button";
import { InlineMessage } from "./widgets/shared/InlineMessage";

const InfoIcon = Icons.info;
const never = (): boolean => false;

/**
 * Says why a dialog the person asked for did not open: Keiko was updated while the page stayed open
 * and the part is gone (design-system/messages.html#mapping). Everything else keeps working, so the
 * reload is offered, not forced.
 */
export function MissingPartNotice({
  reload = (): void => window.location.reload(),
}: {
  readonly reload?: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  const asked = useSyncExternalStore(missingPart.subscribe, missingPart.asked, never);
  if (!asked) return null;
  return (
    <InlineMessage
      compact
      tone="hint"
      announce
      icon={<InfoIcon size={18} />}
      title={t("window.error.chunkTitle")}
      body={t("window.error.chunkBody")}
      actions={
        <Button size="sm" onClick={reload}>
          {t("shell.error.reload")}
        </Button>
      }
      close={{ label: t("common.dismiss"), onClose: missingPart.dismiss }}
    />
  );
}
