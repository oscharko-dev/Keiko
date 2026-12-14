"use client";

import type { ReactNode } from "react";
import type { CodingWorkbenchRunMemoryEntry } from "@oscharko-dev/keiko-contracts";
import { CODING_MEMORY_RECALL_SERVER_NAME } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { useCodingWorkbenchRunMemories } from "@/lib/useCodingWorkbenchRunMemories";
import type { UseCodingWorkbenchSafeActivityResult } from "@/lib/useCodingWorkbenchSafeActivity";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { CodingRunContextNotice } from "./CodingRunContextNotice";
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

/** Run states in which a run can still receive memory text, so its list can still grow. */
const LIVE_RUN_STATES: ReadonlySet<string> = new Set([
  "starting",
  "ready",
  "running",
  "paused",
  "awaiting-approval",
  "stopping",
]);

/** Whether the run state the refresh signal starts with can still receive memories. */
export function runMemoriesSignalIsLive(refresh: string | undefined): boolean {
  const state = refresh?.split("|", 1)[0];
  return state !== undefined && LIVE_RUN_STATES.has(state);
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
  const view = useCodingWorkbenchRunMemories({
    runId,
    refresh,
    live: runMemoriesSignalIsLive(refresh),
  });
  return <RunMemoriesView {...view} />;
}

interface RunMemoriesViewProps {
  readonly memories: readonly CodingWorkbenchRunMemoryEntry[];
  readonly partial?: boolean;
  readonly unavailable?: boolean;
  /** The shown list is being confirmed again: the section stays, its excerpts are hidden. */
  readonly checking?: boolean;
  /** The server confirmed that a memory this run's list showed is no longer listed. */
  readonly withdrawn?: boolean;
}

export function RunMemoriesView(props: RunMemoriesViewProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { memories, partial = false, unavailable = false, checking = false } = props;
  // The notice and the disclosure keep their places, so an open section and its focus survive a
  // revalidation: only the excerpts leave while the server is asked again.
  // The polite region is mounted before the notice appears, so its arrival is announced.
  const notice = (
    <div aria-live="polite">
      <CodingRunContextNotice
        text={props.withdrawn === true ? t("codingWorkbench.memories.withdrawn") : undefined}
      />
    </div>
  );
  return (
    <>
      {notice}
      {memories.length === 0 && !checking ? (
        <UnlistedRunMemories partial={partial} unavailable={unavailable} />
      ) : (
        <RunMemoriesDisclosure memories={memories} partial={partial} checking={checking} />
      )}
    </>
  );
}

function RunMemoriesDisclosure({
  memories,
  partial,
  checking,
}: {
  readonly memories: readonly CodingWorkbenchRunMemoryEntry[];
  readonly partial: boolean;
  readonly checking: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // One id per Workbench: parallel Workbenches render this disclosure side by side.
  const labelId = useWorkbenchDomId()(MEMORIES_LABEL_ID);
  const summaryKey = partial
    ? "codingWorkbench.memories.summaryPartial"
    : "codingWorkbench.memories.summary";
  return (
    <details className={styles["cmp-skills-disclosure"]}>
      <summary className={styles["cmp-skills-summary"]} id={labelId}>
        {checking
          ? t("codingWorkbench.memories.summaryChecking")
          : t(summaryKey, { count: memories.length })}
        <DisclosureChevron />
      </summary>
      {checking ? (
        <p className={styles["cmp-skills-unavailable"]}>{t("codingWorkbench.memories.checking")}</p>
      ) : (
        <RunMemoriesList memories={memories} partial={partial} labelId={labelId} />
      )}
    </details>
  );
}

function RunMemoriesList({
  memories,
  partial,
  labelId,
}: {
  readonly memories: readonly CodingWorkbenchRunMemoryEntry[];
  readonly partial: boolean;
  readonly labelId: string;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <>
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
    </>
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
