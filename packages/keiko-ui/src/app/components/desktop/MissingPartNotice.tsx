"use client";

import { useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { useTranslate } from "@/lib/i18n";
import { Icons } from "./Icons";
import { missingPart } from "./optionalPart";
import { Button } from "./widgets/shared/Button";
import { InlineMessage } from "./widgets/shared/InlineMessage";

const InfoIcon = Icons.info;
const never = (): boolean => false;

/**
 * The one message for a part of Keiko that is gone, in a window's place or in the notice row
 * (design-system/messages.html#part-missing): a calm hint with the reload.
 */
export function MissingPartMessage({
  reload = (): void => window.location.reload(),
  more,
  ...message
}: Pick<ComponentProps<typeof InlineMessage>, "announce" | "close" | "role"> & {
  readonly reload?: (() => void) | undefined;
  /** What a surface offers beside the reload, such as an error report whose code is loaded. */
  readonly more?: ReactNode;
}): ReactNode {
  const t = useTranslate();
  return (
    <InlineMessage
      {...message}
      compact
      tone="hint"
      icon={<InfoIcon size={18} />}
      title={t("window.error.chunkTitle")}
      body={t("window.error.chunkBody")}
      actions={
        <>
          <Button size="sm" variant="primary" onClick={reload}>
            {t("shell.error.reload")}
          </Button>
          {more}
        </>
      }
    />
  );
}

/**
 * Says why a dialog the person asked for did not open: Keiko was updated while the page stayed open
 * and the part is gone. Everything else keeps working, so the reload is offered, not forced.
 */
export function MissingPartNotice({
  reload,
}: {
  readonly reload?: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  const asked = useSyncExternalStore(missingPart.subscribe, missingPart.asked, never);
  if (!asked) return null;
  return (
    <MissingPartMessage
      announce
      reload={reload}
      close={{ label: t("common.dismiss"), onClose: missingPart.dismiss }}
    />
  );
}
