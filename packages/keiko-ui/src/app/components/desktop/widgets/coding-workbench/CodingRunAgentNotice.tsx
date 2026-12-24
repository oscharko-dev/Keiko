"use client";
import type { ReactNode } from "react";
import type { CodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";

const InfoIcon = Icons.info;

type RuntimeEvent = Extract<CodingWorkbenchRuntimeSseEvent, { readonly kind: "runtime-event" }>;

/**
 * The one calm notice about the displayed run's agents (design-system/coding-workbench-frame.html
 * #agent-notices): nothing failed, the run goes on. `textOf` gives an empty text for nothing to say.
 */
export function CodingRunAgentNotice({
  runId,
  events,
  eventKind,
  textOf,
}: {
  readonly runId: string | undefined;
  readonly events: readonly CodingWorkbenchRuntimeSseEvent[];
  readonly eventKind: "native-agent-models-refused" | "native-project-agents-refused";
  readonly textOf: (fact: RuntimeEvent, t: CodingWorkbenchTranslate) => string;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const fact = events.findLast(
    (event): event is RuntimeEvent =>
      event.runId === runId && event.kind === "runtime-event" && event.eventKind === eventKind,
  );
  const text = fact === undefined ? "" : textOf(fact, t);
  // The region stands before the notice does, so that a screen reader hears the notice arrive;
  // while it is empty it takes no room in the transcript.
  return (
    <div role="status" className={text.length === 0 ? "sr-only" : undefined}>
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
