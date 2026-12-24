// A container engine that is installed and does not answer counts as not installed (#4947). Which
// engine was asked, for which run, and how it answered is one line each here, for every governed
// check the server starts, so a refused run or an unexpected backend can be explained from the log.
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  servedBackends,
  type ContainerEngineAnswer,
  type ContainerEngineContext,
  type ContainerEngineQuestions,
  type ServedBackends,
} from "@oscharko-dev/keiko-tools";
import { correlationIdOrUnknown } from "../correlation.js";
import { logCommandTermination, processServerLogSink } from "../process-log-sink.js";

const ENGINE_VALUES = ["docker", "podman"] as const;
const ANSWER_VALUES = [
  "answered",
  "refused",
  "unanswered",
  "rejected",
  "foreign-platform",
] as const satisfies readonly ContainerEngineAnswer[];

const CONTAINER_ENGINE_ASKED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.container-engine",
  category: "security",
  owner: "keiko-server",
  emitter: "editor.containerEngineEvidence.servedBackendsRecorded",
  fields: {
    engine: { type: "string", dataClass: "closed-enum", required: true, values: ENGINE_VALUES },
    // `answered` is the only engine a step runs in; any other state passes it over.
    engineState: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ANSWER_VALUES,
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["editor.verification.container-engine.answer-recorded"],
  releaseImpact: "patch",
});

/** {@link servedBackends}, with one line for each engine that was asked. */
export async function servedBackendsRecorded(
  installed: Parameters<typeof servedBackends>[0],
  context: ContainerEngineContext,
  correlationId: string | undefined,
  questions?: ContainerEngineQuestions,
): Promise<ServedBackends> {
  const sink = processServerLogSink();
  const correlation = correlationIdOrUnknown(correlationId);
  const served = await servedBackends(
    installed,
    {
      ...context,
      onTerminated: (evidence): void => {
        logCommandTermination(sink, correlation, evidence);
      },
    },
    questions,
  );
  for (const { engine, answer } of served.engines)
    sink.write(
      activityLogEvent(
        CONTAINER_ENGINE_ASKED,
        { correlationId: correlation },
        { engine, engineState: answer, completeness: "complete", loss: "none" },
      ),
    );
  return served;
}
