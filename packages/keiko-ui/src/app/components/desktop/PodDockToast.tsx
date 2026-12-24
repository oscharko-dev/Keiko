"use client";

// The neutral toast for a pod let go where it cannot dock (design-system/knowledge-pods.html#dock,
// messages.html#toasts). The live region stays mounted so every refusal is announced.

import { useEffect, useState, type ReactNode } from "react";
import { useLocalKnowledgeTranslate } from "@/app/local-knowledge/local-knowledge-i18n";
import { Icons } from "./Icons";
import styles from "./PodDockToast.module.css";

const TOAST_MS = 5_000;

export function PodDockToast({ refusals }: { readonly refusals: number }): ReactNode {
  const t = useLocalKnowledgeTranslate();
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (refusals === 0) return undefined;
    setShown(refusals);
    const timer = window.setTimeout(() => setShown(0), TOAST_MS);
    return (): void => window.clearTimeout(timer);
  }, [refusals]);
  const Info = Icons.info;
  return (
    <div className={styles.cmpToastRegion} aria-live="polite" aria-atomic="true">
      {shown === 0 ? null : (
        <span key={shown} className={styles.cmpToast}>
          <span className={styles.cmpChip} aria-hidden="true">
            <Info size={15} />
          </span>
          <span className={styles.cmpText}>{t("localKnowledge.dock.refused")}</span>
        </span>
      )}
    </div>
  );
}
