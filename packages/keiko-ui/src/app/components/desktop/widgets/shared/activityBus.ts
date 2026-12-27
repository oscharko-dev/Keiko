"use client";

import type { CodingWorkbenchRuntimeSseEvent } from "@oscharko-dev/keiko-contracts";
import { useEffect, useReducer } from "react";

import type { WidgetMessageKey } from "@/lib/optional-widget-i18n";

type ActivityType =
  "step" | "approval" | "approved" | "rejected" | "stopped" | "open" | "run" | "delivery";

export interface ActivityEvent {
  id?: string;
  type: ActivityType;
  text?: string;
  labelKey?: WidgetMessageKey;
  agent?: string;
  tool?: string;
  time: number;
  /**
   * Set on a runtime operator-decision entry: its run, whether the decision is still open, and the
   * event's sequence, so the event that settles a decision can retire the open entry it settles.
   */
  decision?: ActivityDecision;
}

interface ActivityDecision {
  readonly runId: string;
  readonly open: boolean;
  readonly sequence: number;
}

const STORE_KEY = "__keikoActivity";
const EVENT_NAME = "keiko-activity";
const MAX_EVENTS = 120;

type RuntimeEvent = Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }>;

const RUNTIME_EVENT_PRESENTATION: Record<
  RuntimeEvent["eventKind"],
  { type: ActivityType; labelKey: WidgetMessageKey }
> = {
  "runtime-started": { type: "run", labelKey: "activity.event.runtimeStarted" },
  "runtime-stopped": { type: "stopped", labelKey: "activity.event.runtimeStopped" },
  "runtime-health": { type: "step", labelKey: "activity.event.runtimeHealth" },
  "task-submitted": { type: "run", labelKey: "activity.event.taskSubmitted" },
  "observation-streamed": { type: "step", labelKey: "activity.event.observationStreamed" },
  "native-retry-changed": { type: "step", labelKey: "activity.event.observationStreamed" },
  "native-subagents-changed": { type: "step", labelKey: "activity.event.observationStreamed" },
  "native-mcp-starting-changed": {
    type: "step",
    labelKey: "activity.event.observationStreamed",
  },
  "native-agent-models-refused": { type: "step", labelKey: "activity.event.observationStreamed" },
  "native-project-agents-refused": {
    type: "step",
    labelKey: "activity.event.observationStreamed",
  },
  "permission-requested": { type: "approval", labelKey: "activity.event.permissionRequested" },
  "diff-summarized": { type: "step", labelKey: "activity.event.diffSummarized" },
  "verification-summarized": {
    type: "step",
    labelKey: "activity.event.verificationSummarized",
  },
  "artifact-produced": { type: "delivery", labelKey: "activity.event.artifactProduced" },
  "research-performed": { type: "step", labelKey: "activity.event.researchPerformed" },
  "skill-invoked": { type: "step", labelKey: "activity.event.skillInvoked" },
  "child-run-started": { type: "run", labelKey: "activity.event.childRunStarted" },
  "child-run-completed": { type: "step", labelKey: "activity.event.childRunCompleted" },
  "operator-decision": { type: "approval", labelKey: "activity.event.operatorDecision" },
  "failure-redacted": { type: "rejected", labelKey: "activity.event.failureRedacted" },
  // #3873 review: SSE-only facts about the model gateway under a coding turn.
  "model-gateway-retrying": { type: "step", labelKey: "activity.event.modelGatewayRetrying" },
  "model-gateway-recovered": { type: "step", labelKey: "activity.event.modelGatewayRecovered" },
  "model-gateway-retry-stopped": {
    type: "step",
    labelKey: "activity.event.modelGatewayRetryStopped",
  },
};

// An `operator-decision` event with no `auxiliaryOutcome` is an OPEN decision; one carrying an
// outcome has settled and must not stay in the feed as a pending approval (CodeRabbit review,
// 2026-09-10). The closed outcome vocabulary maps onto the activity kinds it already has.
const OPERATOR_DECISION_SETTLED: Record<
  NonNullable<RuntimeEvent["auxiliaryOutcome"]>,
  { type: ActivityType; labelKey: WidgetMessageKey }
> = {
  accepted: { type: "approved", labelKey: "activity.event.operatorDecisionAccepted" },
  denied: { type: "rejected", labelKey: "activity.event.operatorDecisionDenied" },
  unavailable: { type: "rejected", labelKey: "activity.event.operatorDecisionUnavailable" },
  "limit-reached": { type: "rejected", labelKey: "activity.event.operatorDecisionExpired" },
  stopped: { type: "stopped", labelKey: "activity.event.operatorDecisionStopped" },
};

function runtimeEventPresentation(event: RuntimeEvent): {
  type: ActivityType;
  labelKey: WidgetMessageKey;
} {
  if (event.eventKind !== "operator-decision" || event.auxiliaryOutcome === undefined) {
    return RUNTIME_EVENT_PRESENTATION[event.eventKind];
  }
  return OPERATOR_DECISION_SETTLED[event.auxiliaryOutcome];
}

declare global {
  interface Window {
    [STORE_KEY]?: ActivityEvent[];
  }
}

function notifyActivityChanged(): void {
  window.dispatchEvent(new CustomEvent(EVENT_NAME));
}

function appendActivity(event: ActivityEvent): void {
  const current = window[STORE_KEY] ?? [];
  if (event.id !== undefined && current.some((candidate) => candidate.id === event.id)) return;
  window[STORE_KEY] = retainWindow([event, ...current]);
  notifyActivityChanged();
}

// The newest MAX_EVENTS entries stay, except that an open operator decision is never evicted by
// the high-volume entries a long run appends after it.
function retainWindow(entries: readonly ActivityEvent[]): ActivityEvent[] {
  if (entries.length <= MAX_EVENTS) return [...entries];
  const open = entries.filter((entry) => entry.decision?.open === true);
  const room = Math.max(MAX_EVENTS - open.length, 0);
  let others = 0;
  return entries
    .filter((entry) => entry.decision?.open === true || others++ < room)
    .slice(0, MAX_EVENTS);
}

export function logActivity(event: Omit<ActivityEvent, "time">): void {
  appendActivity({ ...event, time: Date.now() });
}

// An open decision and the event that settles it are two runtime events with two cursors, so the
// id dedup above never pairs them (owner review, PR #3452). A settlement retires the open entries of
// its run that it follows; an open event replayed after its settlement (a stream reconnect replays
// from an earlier cursor) is not re-admitted as pending.
function settles(
  settlement: ActivityDecision | undefined,
  open: ActivityDecision | undefined,
): boolean {
  return (
    settlement !== undefined &&
    open !== undefined &&
    !settlement.open &&
    open.open &&
    settlement.runId === open.runId &&
    settlement.sequence > open.sequence
  );
}

function appendDecision(entry: ActivityEvent & { readonly decision: ActivityDecision }): void {
  const current = window[STORE_KEY] ?? [];
  if (entry.decision.open) {
    if (current.some((candidate) => settles(candidate.decision, entry.decision))) return;
  } else {
    const retained = current.filter((candidate) => !settles(entry.decision, candidate.decision));
    if (retained.length !== current.length) {
      window[STORE_KEY] = retained;
      notifyActivityChanged();
    }
  }
  appendActivity(entry);
}

export function logRuntimeActivityEvents(events: readonly CodingWorkbenchRuntimeSseEvent[]): void {
  for (const event of events) {
    if (event.kind !== "runtime-event") continue;
    const presentation = runtimeEventPresentation(event);
    const entry: ActivityEvent = {
      id: `${event.runId}:${event.cursor}`,
      type: presentation.type,
      labelKey: presentation.labelKey,
      agent: "runtime",
      time: Date.parse(event.occurredAt),
    };
    if (event.eventKind !== "operator-decision") {
      appendActivity(entry);
      continue;
    }
    appendDecision({
      ...entry,
      decision: {
        runId: event.runId,
        open: event.auxiliaryOutcome === undefined,
        sequence: event.sequence,
      },
    });
  }
}

export function getActivity(): ActivityEvent[] {
  return typeof window === "undefined" ? [] : (window[STORE_KEY] ?? []);
}

export function useActivitySubscription(): ActivityEvent[] {
  const [, increment] = useReducer((value: number): number => value + 1, 0);
  useEffect(() => {
    window.addEventListener(EVENT_NAME, increment);
    return (): void => window.removeEventListener(EVENT_NAME, increment);
  }, []);
  return getActivity();
}
