"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import type { MemoryEnablementWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { fetchMemoryEnablement, writeMemoryEnablement } from "@/lib/memory-api";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import { Toggle } from "../../components/desktop/widgets/shared/Toggle";
import { explainMemoryFailure } from "./memory-failure";
import styles from "./MemoryEnablementControl.module.css";

function enablementMessage(
  state: MemoryEnablementWire,
  t: OptionalWidgetTranslate,
): string | undefined {
  if (state.operator === "off") return t("memoria.enablement.operatorOff");
  if (state.operator === "invalid") return t("memoria.enablement.operatorInvalid");
  if (state.personUnreadable === true) return t("memoria.enablement.personUnreadable");
  return undefined;
}

function useMemoryEnablement(t: OptionalWidgetTranslate): {
  readonly state: MemoryEnablementWire | undefined;
  readonly busy: boolean;
  readonly error: string | undefined;
  readonly reload: () => void;
  readonly save: (enabled: boolean) => void;
} {
  const [state, setState] = useState<MemoryEnablementWire>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetchMemoryEnablement(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setState(result);
      },
      (error_: unknown) => {
        if (!controller.signal.aborted) setError(explainMemoryFailure(error_, "load", t));
      },
    );
    return (): void => {
      controller.abort();
    };
  }, [attempt, t]);

  function reload(): void {
    setError(undefined);
    setAttempt((previous) => previous + 1);
  }

  function save(enabled: boolean): void {
    setError(undefined);
    setBusy(true);
    void writeMemoryEnablement({ enabled })
      .then(setState, (error_: unknown) => setError(explainMemoryFailure(error_, "edit", t)))
      .finally(() => setBusy(false));
  }

  return { state, busy, error, reload, save };
}

export function MemoryEnablementControl(): ReactNode {
  const t = useOptionalWidgetTranslate();
  const labelId = useId();
  const noteId = useId();
  const { state, busy, error, reload, save } = useMemoryEnablement(t);
  if (state === undefined) {
    return error === undefined ? null : (
      <div className={styles.cmpSetting}>
        <span className="auto-text" role="alert">
          {error}
        </span>
        <button type="button" className="lk-btn lk-btn-ghost lk-btn-lg" onClick={reload}>
          {t("memoria.enablement.retry")}
        </button>
      </div>
    );
  }
  // Only a person who can switch memory reads what switching does; an operator note stands alone.
  const note =
    error ??
    enablementMessage(state, t) ??
    (state.person ? t("memoria.enablement.runningTasks") : undefined);
  return (
    <div className={styles.cmpSetting}>
      <div className="auto-text">
        <span id={labelId} className="auto-name">
          {t("memoria.enablement.label")}
        </span>
        {note === undefined ? null : (
          <span id={noteId} className={`auto-when ${styles.cmpNote}`} aria-live="polite">
            {note}
          </span>
        )}
      </div>
      <Toggle
        on={state.person}
        onChange={save}
        disabled={busy}
        aria-labelledby={labelId}
        {...(note === undefined ? {} : { "aria-describedby": noteId })}
      />
    </div>
  );
}
