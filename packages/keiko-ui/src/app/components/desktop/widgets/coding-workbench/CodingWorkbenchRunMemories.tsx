"use client";

import type { ReactNode } from "react";
import type { CodingWorkbenchRunMemoryEntry } from "@oscharko-dev/keiko-contracts";
import { useCodingWorkbenchRunMemories } from "@/lib/useCodingWorkbenchRunMemories";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { DisclosureChevron } from "./CodingWorkbenchDisclosureChevron";
import styles from "./CodingWorkbenchWindow.module.css";

const MEMORIES_LABEL_ID = "coding-workbench-memories-label";

/**
 * MemoriaViva in the Workbench: the memories this run used, so the person can see what the run
 * knew about them and the repository. Nothing shows while memory is off or the run used none.
 */
export function CodingWorkbenchRunMemories({
  runId,
  revision,
}: {
  readonly runId: string | undefined;
  readonly revision: number | undefined;
}): ReactNode {
  const memories = useCodingWorkbenchRunMemories({ runId, revision });
  return <RunMemoriesView memories={memories} />;
}

export function RunMemoriesView({
  memories,
}: {
  readonly memories: readonly CodingWorkbenchRunMemoryEntry[];
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // One id per Workbench: parallel Workbenches render this disclosure side by side.
  const labelId = useWorkbenchDomId()(MEMORIES_LABEL_ID);
  if (memories.length === 0) return null;
  return (
    <details className={styles["cmp-skills-disclosure"]}>
      <summary className={styles["cmp-skills-summary"]} id={labelId}>
        {t("codingWorkbench.memories.summary", { count: memories.length })}
        <DisclosureChevron />
      </summary>
      <p className={styles["cmp-skills-unavailable"]}>{t("codingWorkbench.memories.help")}</p>
      <ul className={styles["cmp-skills-list"]} aria-labelledby={labelId}>
        {memories.map((memory) => (
          <li key={memory.memoryId} className={styles["cmp-skill-row"]}>
            <span className={styles["cmp-memory-text"]}>{memory.bodyExcerpt}</span>
            <span className={styles["cmp-skill-readiness"]}>
              {t(
                memory.via === "start"
                  ? "codingWorkbench.memories.viaStart"
                  : "codingWorkbench.memories.viaRecall",
              )}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}
