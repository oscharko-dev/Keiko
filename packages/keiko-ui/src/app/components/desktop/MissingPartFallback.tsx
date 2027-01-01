import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { useTranslate } from "@/lib/i18n";
import styles from "./AppShellBoundary.module.css";
import { leaveOutPart, missingPart, reportPartFailure } from "./optionalPart";

// What the shell shows for a missing part of its own. The message with its icon and button loads
// after the first page (Issue #1207 initial-page budget) and is fetched ahead, as an update takes it
// away as well. When it is gone too, the plain panel here says the same: its code is always loaded.

const loadMessage = (): Promise<typeof import("./MissingPartNotice")> =>
  import("./MissingPartNotice");

/** Fetches the message for a missing part with the desktop, before anything can be missing. */
export function useMissingPartAtHand(): void {
  useEffect(() => {
    void loadMessage().catch(leaveOutPart);
  }, []);
}

/** The message in the shell's own plain look, without any code that could be missing. */
export function MissingPartPanel({
  reload = (): void => window.location.reload(),
  onDismiss,
  pending = false,
}: {
  readonly pending?: boolean | undefined;
  readonly reload?: (() => void) | undefined;
  readonly onDismiss?: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className={styles.panel} role={pending ? undefined : "alert"}>
      {pending ? (
        <p className={styles.title}>
          <output>{t("common.loading")}</output>
        </p>
      ) : (
        <>
          <p className={styles.title}>{t("window.error.chunkTitle")}</p>
          <p className={styles.hint}>{t("window.error.chunkBody")}</p>
        </>
      )}
      {/* No error report: its code went with the missing part. */}
      <div className={styles.actions}>
        <button type="button" className={styles.action} onClick={reload}>
          {t("shell.error.reload")}
        </button>
        {onDismiss === undefined ? null : (
          <button type="button" className={styles.action} onClick={onDismiss}>
            {t("common.dismiss")}
          </button>
        )}
      </div>
    </div>
  );
}

export function PlainSetup({ pending = false }: { readonly pending?: boolean } = {}): ReactNode {
  return (
    <div className={styles.surface}>
      <MissingPartPanel pending={pending} />
    </div>
  );
}

const never = (): boolean => false;

function PlainNotice(): ReactNode {
  const asked = useSyncExternalStore(missingPart.subscribe, missingPart.asked, never);
  return asked ? <MissingPartPanel onDismiss={missingPart.dismiss} /> : null;
}

/** Setup is required. The desktop is inert, so the reload sits outside it, in the dialog's place. */
export async function loadMissingSetup(error: unknown): Promise<() => ReactNode> {
  reportPartFailure(error, "setup");
  try {
    const { MissingPartMessage } = await loadMessage();
    return function MissingSetup(): ReactNode {
      return (
        <div className={styles.surface} role="alert">
          <MissingPartMessage role="group" />
        </div>
      );
    };
  } catch (messageError: unknown) {
    reportPartFailure(messageError, "optional");
    return PlainSetup;
  }
}

/** Keeps the reload notice available when the rest of the notice row went with the update. */
export async function loadMissingNotice(error: unknown): Promise<() => ReactNode> {
  reportPartFailure(error, "optional");
  try {
    const { MissingPartNotice } = await loadMessage();
    return function MissingNotices(): ReactNode {
      return <MissingPartNotice />;
    };
  } catch (messageError: unknown) {
    reportPartFailure(messageError, "optional");
    return PlainNotice;
  }
}
