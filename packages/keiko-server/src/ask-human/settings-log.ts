import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { AskHumanLogSink } from "@oscharko-dev/keiko-ask-human";

const SETTINGS_CHANGED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "ask-human.settings",
  category: "security",
  owner: "keiko-server",
  emitter: "ask-human.settings-log.recordAskHumanSetting",
  fields: { enabled: { type: "boolean", dataClass: "closed-enum", required: true } },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["ask-human-request"],
  proofIds: ["ask-human.settings.changed"],
  releaseImpact: "minor",
});

export function recordAskHumanSetting(
  log: AskHumanLogSink,
  correlationId: string,
  enabled: boolean,
): void {
  log.write(activityLogEvent(SETTINGS_CHANGED, { correlationId }, { enabled }));
}
