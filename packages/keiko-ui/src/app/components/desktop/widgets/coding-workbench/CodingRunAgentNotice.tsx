"use client";
import type { ReactNode } from "react";
import type {
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";

const InfoIcon = Icons.info;

type RuntimeEvent = Extract<CodingWorkbenchRuntimeSseEvent, { readonly kind: "runtime-event" }>;
type AgentFacts = Pick<
  CodingWorkbenchRuntimeSnapshot,
  "refusedProjectAgents" | "replacedAgentModels"
>;

export interface CodingRunAgentNoticeProps {
  /** The displayed run. It still tells the facts when a reload finds their events gone (#4974). */
  readonly run: (Pick<CodingWorkbenchRuntimeSnapshot, "runId"> & AgentFacts) | null | undefined;
  readonly events: readonly CodingWorkbenchRuntimeSseEvent[];
}

/**
 * The one calm notice about the displayed run's agents (design-system/coding-workbench-frame.html
 * #agent-notices): nothing failed, the run goes on. `textOf` gives an empty text for nothing to say.
 */
export function CodingRunAgentNotice({
  run,
  events,
  eventKind,
  textOf,
}: CodingRunAgentNoticeProps & {
  readonly eventKind: "native-agent-models-refused" | "native-project-agents-refused";
  readonly textOf: (facts: AgentFacts, t: CodingWorkbenchTranslate) => string;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const told = events.findLast(
    (event): event is RuntimeEvent =>
      event.runId === run?.runId && event.kind === "runtime-event" && event.eventKind === eventKind,
  );
  const text = textOf(told ?? run ?? {}, t);
  // The region stands before the notice does, so that a screen reader hears the notice arrive;
  // while it is empty it takes no room in the transcript.
  return (
    <div // NOSONAR typescript:S6819 -- the notice is a section, which an output may not hold.
      role="status"
      className={text.length === 0 ? "sr-only" : undefined}
    >
      {text.length === 0 ? null : (
        <InlineMessage
          tone="info"
          compact
          icon={<InfoIcon size={18} />}
          title={t(`codingWorkbench.event.${eventKind}`)}
          body={text}
        />
      )}
    </div>
  );
}
