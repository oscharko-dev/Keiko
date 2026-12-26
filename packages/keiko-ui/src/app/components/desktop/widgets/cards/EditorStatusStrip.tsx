import { useLayoutEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { useTranslate } from "@/lib/i18n";
import { Icons } from "../../Icons";
import type { EditorVerificationRunControls } from "./useEditorVerificationRun";
import styles from "./EditorStatusStrip.module.css";

/**
 * The control beside a check outcome that stays in the editor's status bar
 * (design-system/editor-chrome.html#status); nothing for an outcome that goes by itself. The host
 * hands it to the bar, which keeps the editor runtime out of this module.
 */
export function statusRunAction(
  verification: Pick<EditorVerificationRunControls, "statusBarRun" | "dismissStatus">,
): ReactNode {
  if (verification.statusBarRun?.tone === undefined) return null;
  return <Dismiss onDismiss={verification.dismissStatus} />;
}

const CloseIcon = Icons.close;

function focusBar(from: HTMLElement): void {
  from.closest<HTMLElement>('[role="group"]')?.focus();
}

function Dismiss({ onDismiss }: { readonly onDismiss: () => void }): ReactNode {
  const t = useTranslate();
  const button = useRef<HTMLButtonElement>(null);
  // An outcome can end on its own while the button holds the focus; the status bar takes it over.
  useLayoutEffect(() => {
    const own = button.current;
    return (): void => {
      if (own !== null && document.activeElement === own) focusBar(own);
    };
  }, []);
  const close = (event: MouseEvent<HTMLButtonElement>): void => {
    // The button may leave with the outcome; the focus stays in the status bar.
    focusBar(event.currentTarget);
    onDismiss();
  };
  return (
    <button
      ref={button}
      type="button"
      className={styles.cmpDismiss}
      aria-label={t("common.dismiss")}
      title={t("common.dismiss")}
      onClick={close}
    >
      <CloseIcon size={12} />
    </button>
  );
}
