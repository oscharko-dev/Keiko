"use client";

import type { ReactNode } from "react";
import type { CodingWorkbenchRunMemoryEntry } from "@oscharko-dev/keiko-contracts";
import { CODING_MEMORY_RECALL_SERVER_NAME } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { useCodingWorkbenchRunMemories } from "@/lib/useCodingWorkbenchRunMemories";
import type { UseCodingWorkbenchSafeActivityResult } from "@/lib/useCodingWorkbenchSafeActivity";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { DisclosureChevron } from "./CodingWorkbenchDisclosureChevron";
import styles from "./CodingWorkbenchWindow.module.css";

const MEMORIES_LABEL_ID = "coding-workbench-memories-label";
// The runtime names a managed MCP server's tools `<server>_<tool>`.
const RECALL_TOOL_PREFIX = `${CODING_MEMORY_RECALL_SERVER_NAME}_`;

/**
 * The run-scoped, body-free signal the memory list is read again on: the run's state joined with
 * the call ids of its succeeded memory recalls. A recall adds to the list without a run revision,
 * so its settled row is what tells the list to read again; call ids, not a count, because the
 * feed's bound can evict a settled call in the same update that adds a new one.
 */
export function runMemoriesRefreshSignal(
  state: string | undefined,
  feed: UseCodingWorkbenchSafeActivityResult["feed"],
): string {
  const recalls: string[] = [];
  for (const turn of feed?.turns ?? []) {
    for (const tool of turn.tools) {
      if (tool.state === "succeeded" && tool.tool.startsWith(RECALL_TOOL_PREFIX))
        recalls.push(tool.callId);
    }
  }
  return `${state ?? "-"}|${recalls.toSorted((a, b) => a.localeCompare(b)).join("\u001F")}`;
}

/**
 * MemoriaViva in the Workbench: the memories this run used, so the person can see what the run
 * knew about them and the repository. Nothing shows while memory is off or the run used none; a
 * run whose memory use Keiko no longer knows, or whose used memories the list cannot show, says so
 * instead of looking like a run that used none (#4698 review).
 */
export function CodingWorkbenchRunMemories({
  runId,
  refresh,
}: {
  readonly runId: string | undefined;
  readonly refresh: string | undefined;
}): ReactNode {
  const { memories, partial, unavailable } = useCodingWorkbenchRunMemories({ runId, refresh });
  return <RunMemoriesView memories={memories} partial={partial} unavailable={unavailable} />;
}

export function RunMemoriesView({
  memories,
  partial = false,
  unavailable = false,
}: {
  readonly memories: readonly CodingWorkbenchRunMemoryEntry[];
  readonly partial?: boolean;
  readonly unavailable?: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // One id per Workbench: parallel Workbenches render this disclosure side by side.
  const labelId = useWorkbenchDomId()(MEMORIES_LABEL_ID);
  if (memories.length === 0)
    return <UnlistedRunMemories partial={partial} unavailable={unavailable} />;
  return (
    <details className={styles["cmp-skills-disclosure"]}>
      <summary className={styles["cmp-skills-summary"]} id={labelId}>
        {t(
          partial ? "codingWorkbench.memories.summaryPartial" : "codingWorkbench.memories.summary",
          { count: memories.length },
        )}
        <DisclosureChevron />
      </summary>
      <p className={styles["cmp-skills-unavailable"]}>{t("codingWorkbench.memories.help")}</p>
      {partial ? (
        <p className={styles["cmp-skills-unavailable"]}>
          {t("codingWorkbench.memories.partial", { count: memories.length })}
        </p>
      ) : null}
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

/** The one line an empty list shows when it does not mean the run used no memory. */
function UnlistedRunMemories({
  partial,
  unavailable,
}: {
  readonly partial: boolean;
  readonly unavailable: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (!unavailable && !partial) return null;
  return (
    <p className={styles["cmp-skills-unavailable"]}>
      {t(
        unavailable ? "codingWorkbench.memories.unavailable" : "codingWorkbench.memories.unlisted",
      )}
    </p>
  );
}
