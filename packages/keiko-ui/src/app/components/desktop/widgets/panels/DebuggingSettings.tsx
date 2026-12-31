"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

import type {
  DebugActivationReasonCode,
  DebugActivationSummary,
} from "@oscharko-dev/keiko-contracts";
import { useDialogTabTrap } from "../../hooks/useDialogTabTrap";
import { Button } from "../shared/Button";
import { StatusLabel, type StatusTone } from "../shared/StatusLabel";
import { SettingsIssue } from "./SettingsIssue";
import styles from "./DebuggingSettings.module.css";
import { type DebuggingTranslate, useDebuggingTranslate as useTranslate } from "./debugging-i18n";
import { useDebuggingSettings } from "./useDebuggingSettings";

type PanelState = DebugActivationSummary["state"] | "unavailable";

/** design-system/messages.html#mapping: a policy is by design, an unread status is not a failure. */
const STATE_TONE: Readonly<Record<PanelState, StatusTone>> = {
  available: "ok",
  disabledByPolicy: "info",
  disabled: "neutral",
  notProvisioned: "neutral",
  unavailable: "neutral",
};

function stateFor(summary: DebugActivationSummary | undefined): PanelState {
  return summary?.state ?? "unavailable";
}

function stateLabel(state: PanelState, t: DebuggingTranslate): string {
  if (state === "disabled") return t("stateDisabled");
  if (state === "disabledByPolicy") return t("stateDisabledByPolicy");
  if (state === "notProvisioned") return t("stateNotProvisioned");
  if (state === "available") return t("stateAvailable");
  return t("stateUnavailable");
}

function reasonLabel(reason: DebugActivationReasonCode | undefined, t: DebuggingTranslate): string {
  if (reason === "PRODUCT_UNSUPPORTED") return t("reasonProductUnsupported");
  if (reason === "POLICY_DENIED") return t("reasonPolicyDenied");
  if (reason === "POLICY_UNAVAILABLE") return t("reasonPolicyUnavailable");
  if (reason === "WORKSPACE_DISABLED") return t("reasonWorkspaceDisabled");
  if (reason === "WORKSPACE_ACTIVATION_UNSET") return t("reasonWorkspaceUnset");
  if (reason === "NOT_PROVISIONED") return t("reasonNotProvisioned");
  if (reason === "AVAILABLE") return t("reasonAvailable");
  return t("reasonUnavailable");
}

function guidance(summary: DebugActivationSummary | undefined, t: DebuggingTranslate): string {
  const reason = summary?.reasonCode;
  if (reason === "PRODUCT_UNSUPPORTED") return t("guidanceProductUnsupported");
  if (reason === "POLICY_DENIED" || reason === "POLICY_UNAVAILABLE") return t("guidancePolicy");
  if (reason === "WORKSPACE_DISABLED" || reason === "WORKSPACE_ACTIVATION_UNSET")
    return t("guidanceOptIn");
  if (reason === "NOT_PROVISIONED") return t("guidanceProvisioning");
  if (reason === "AVAILABLE") return t("guidanceAvailable");
  return t("guidanceUnavailable");
}

function issueLabel(issue: "load" | "mutation" | "conflict", t: DebuggingTranslate): string {
  if (issue === "load") return t("loadFailed");
  return issue === "conflict" ? t("changedElsewhere") : t("mutationFailed");
}

export function DebuggingSettings({ root }: { readonly root?: string | undefined }): ReactNode {
  const t = useTranslate();
  const view = useDebuggingSettings(root);
  const [confirming, setConfirming] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLInputElement>(null);
  const wasConfirmingRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogTabTrap(dialogRef);

  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (wasConfirmingRef.current) openerRef.current?.focus();
    wasConfirmingRef.current = confirming;
  }, [confirming]);

  // Matches the Escape-to-close technique already used by this package's other accessible dialogs
  // (e.g. EditorDebugSessionHost's BreakpointTextDialog): a document-level listener rather than a JSX
  // onKeyDown on the non-interactive dialog element, which keeps this on the established pattern
  // instead of re-deriving the jsx-a11y/no-noninteractive-element-interactions exception per dialog.
  useEffect(() => {
    if (!confirming) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") setConfirming(false);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [confirming]);

  const submitToggle = (next: boolean): void => {
    if (!next) {
      setConfirming(true);
      return;
    }
    void view.setEnabled(true);
  };

  const confirmDisable = (): void => {
    setConfirming(false);
    void view.setEnabled(false);
  };

  const state = stateFor(view.summary);
  const controlDisabled = !(view.enabled ? view.canDisable : view.canEnable);
  return (
    <section className={styles.section} aria-labelledby="debugging-settings-title">
      <header className={styles.header}>
        <h3 className={styles.title} id="debugging-settings-title">
          {t("title")}
        </h3>
        <p className={styles.description}>{t("description")}</p>
      </header>
      <output className={styles.srOnly} aria-live="polite" aria-atomic="true">
        {view.mutating ? t("applying") : ""}
        {view.announcement.length > 0 && view.enabled ? t("appliedEnable") : ""}
        {view.announcement.length > 0 && !view.enabled ? t("appliedDisable") : ""}
      </output>
      {root === undefined ? <p className={styles.empty}>{t("noWorkspace")}</p> : null}
      {root !== undefined && view.loading && view.summary === undefined ? (
        <output className={styles.empty} aria-live="polite">
          {t("loading")}
        </output>
      ) : null}
      {view.issue === undefined ? null : (
        <SettingsIssue
          waitsOnPerson={view.issue === "conflict"}
          title={issueLabel(view.issue, t)}
          retryLabel={t(view.issue === "conflict" ? "loadCurrent" : "retry")}
          onRetry={() => void view.refresh()}
        />
      )}
      {root === undefined ? null : (
        <article className={styles.card} aria-labelledby="debugging-state-title">
          <div className={styles.cardHeader}>
            <div className={styles.copy}>
              <div className={styles.title} id="debugging-state-title">
                {t("title")}
              </div>
              <p className={styles.reason}>{reasonLabel(view.summary?.reasonCode, t)}</p>
            </div>
            <StatusLabel as="output" state={state} tone={STATE_TONE[state]}>
              {stateLabel(state, t)}
            </StatusLabel>
          </div>
          <p className={styles.guidance}>{guidance(view.summary, t)}</p>
          <div className={styles.optIn}>
            <div className={styles.copy}>
              <label className={styles.optInLabel} htmlFor="debugging-workspace-opt-in">
                {t("optInLabel")}
              </label>
              <p className={styles.optInHelp} id="debugging-workspace-opt-in-help">
                {t("optInHelp")}
              </p>
            </div>
            <input
              ref={openerRef}
              className={styles.toggle}
              id="debugging-workspace-opt-in"
              type="checkbox"
              role="switch"
              aria-describedby="debugging-workspace-opt-in-help"
              checked={view.enabled}
              disabled={controlDisabled || view.mutating}
              onChange={(event) => submitToggle(event.target.checked)}
            />
          </div>
        </article>
      )}
      {!confirming ? null : (
        <div className={styles.dialogBackdrop}>
          <div
            ref={dialogRef}
            className={styles.dialog}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="debugging-confirm-title"
            aria-describedby="debugging-confirm-body"
            // The shared tab trap re-enters the dialog on the container when focus has escaped and
            // no control is focusable; that fallback needs the container to be focusable at all.
            tabIndex={-1}
          >
            <div className={styles.dialogTitle} id="debugging-confirm-title">
              {t("confirmTitle")}
            </div>
            <p className={styles.reason} id="debugging-confirm-body">
              {t("confirmBody")}
            </p>
            <div className={styles.dialogActions}>
              <Button ref={cancelRef} onClick={() => setConfirming(false)}>
                {t("cancel")}
              </Button>
              <Button variant="danger" onClick={confirmDisable}>
                {t("confirmDisable")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
