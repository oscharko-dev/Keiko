"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ASK_HUMAN_PRODUCT_ENABLED } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { useTranslate } from "@/lib/i18n";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { askHumanSetting, updateAskHumanSetting } from "../../ask-human/api";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import styles from "./McpSettingsPanel.module.css";
import { useSettingsTranslate } from "./settings-i18n";

const ServerIcon = Icons.server;

function useSettingsRead(
  revision: number,
  epoch: RefObject<number>,
  setEnabled: (enabled: boolean) => void,
  setError: (error: boolean) => void,
): void {
  const redemption = useCodingAppSessionRedemptions();
  useEffect(() => {
    const read = new AbortController();
    const seen = epoch.current;
    const current = (): boolean => !read.signal.aborted && seen === epoch.current;
    void askHumanSetting(read.signal).then(
      (value) => {
        if (!current()) return;
        setEnabled(value);
        setError(false);
      },
      () => {
        if (current()) setError(true);
      },
    );
    return (): void => read.abort();
  }, [redemption, revision, epoch, setEnabled, setError]);
}

function useSettingsSwitch(): {
  readonly enabled: boolean | undefined;
  readonly error: boolean;
  readonly busy: boolean;
  readonly toggle: () => void;
  readonly retry: () => void;
} {
  const [enabled, setEnabled] = useState<boolean>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const lock = useRef(false);
  const epoch = useRef(0);
  useSettingsRead(revision, epoch, setEnabled, setError);
  const change = async (): Promise<void> => {
    if (enabled === undefined || lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const confirmed = await updateAskHumanSetting(!enabled);
      setError(!confirmed);
      if (confirmed) {
        epoch.current += 1;
        setEnabled(!enabled);
      }
    } catch {
      // The BFF transport owns the correlated diagnostic for the failed write.
      setError(true);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return {
    enabled,
    busy,
    error,
    retry: (): void => setRevision((value) => value + 1),
    toggle: (): void => {
      void change();
    },
  };
}

function ManagedAskHumanServer(): ReactNode {
  const t = useTranslate();
  const settings = useSettingsTranslate();
  const { enabled, busy, error, toggle, retry } = useSettingsSwitch();
  return (
    <li className={styles.cmpCard} aria-busy={busy}>
      <div className={styles.cmpCardHeader}>
        <span className={styles.cmpServerIcon} aria-hidden="true">
          <ServerIcon />
        </span>
        <div className={styles.cmpServerIdentity}>
          <h3>{t("askHuman.name")}</h3>
          <p className={styles.cmpTarget}>{t("askHuman.managed")}</p>
        </div>
        {enabled === undefined ? null : (
          <output className={styles.cmpBadge} data-state={enabled ? "idle" : "disabled"}>
            <span className={styles.cmpStatusDot} aria-hidden="true" />
            {t(enabled ? "askHuman.enabled" : "askHuman.disabled")}
          </output>
        )}
      </div>
      {enabled === undefined ? null : (
        <div className={styles.cmpCardFooter}>
          <Button size="sm" disabled={busy} onClick={toggle}>
            {settings(enabled ? "settings.mcp.disable" : "settings.mcp.enable")}
          </Button>
        </div>
      )}
      {error ? (
        <div className={styles.cmpCardFooter}>
          <output>{t("askHuman.unavailable")}</output>
          {enabled === undefined ? (
            <Button size="sm" onClick={retry}>
              {t("askHuman.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function AskHumanMcpSettings(): ReactNode {
  return ASK_HUMAN_PRODUCT_ENABLED ? <ManagedAskHumanServer /> : null;
}
