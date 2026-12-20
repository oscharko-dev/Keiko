import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
// The process-wide activity log, exposed as the SINK shape the domain packages accept.
//
// WHY AN ADAPTER RATHER THAN A DIRECT IMPORT
//
// ADR-0019 keeps `keiko-local-knowledge` and `keiko-model-gateway` below the BFF, so neither may
// import `getServerLogger`. Each declares the narrow structural port it needs instead
// (`KnowledgeLogSink`, `ModelGatewayLogSink`), whose event type is a subset of `ServerLogEvent`.
// The server is the composition root that supplies the real implementation, and this module is
// that supply: ONE adapter shared by every BFF composition site, so an indexing run, a knowledge
// store open, a Gateway instance and an embedding request all land in the same `server.log`
// instead of each growing its own half-wired variant.
//
// WHY THE LOGGER IS RESOLVED PER WRITE
//
// `getServerLogger()` memoises whatever it can build the first time it is called — a null sink
// while `KEIKO_STATE_DIR` is still unset, and the CLI replaces it with the real one via
// `setServerLogger` once the state directory is known. Capturing the logger in a module-level
// constant would freeze whichever instance happened to exist when this module was first imported
// and silently discard every line from the deep call sites this adapter exists to serve. The cost
// of resolving per write is one nullish check.
//
// WHY THE LEVEL PREDICATE IS PART OF THE SHAPE
//
// `ModelGatewayLogSink.enabled` is an optional narrowing hint: a `debug` site asks first and
// materialises no URL parse, no `extra` record and no event when the answer is no. A sink without
// it fails open, which is correct but pays that cost on every outbound call. Answering from the
// logger's own threshold makes a suppressed debug site free while keeping the logger's `write`
// threshold the single source of truth — the predicate can only ever suppress work, never
// authorise a line the logger itself would refuse.

import type {
  ConsolidationLogEvent,
  ConsolidationLogSink,
} from "@oscharko-dev/keiko-memory-consolidation";
import type { CommandTerminationEvidence } from "@oscharko-dev/keiko-contracts";
import {
  recordDescendantSweep,
  type DescendantSweep,
} from "./coding-runtime/darwinRuntimeDescendants.js";
import {
  activityLogEvent,
  defineActivityLogOperation,
  withActivityLogCorrelation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  DEFAULT_SERVER_LOG_LEVEL,
  getServerLogger,
  type ServerLogEvent,
  type ServerLogLevel,
  type ServerLogSink,
} from "./observability/index.js";

// `ServerLogSink` plus the optional level predicate the model-gateway port reads. Declared here
// rather than on `ServerLogSink` because the predicate is a consumer-side optimisation, not part
// of what it means to be a server log transport.
export interface ProcessServerLogSink extends ServerLogSink {
  readonly errorEvidence: (error: unknown) => {
    readonly frames: readonly string[];
    readonly causeChain: readonly string[];
  };
  readonly enabled: (level: ServerLogLevel) => boolean;
}

const PROCESS_SERVER_LOG_SINK: ProcessServerLogSink = {
  errorEvidence: (error) => ({ frames: keikoStackFrames(error), causeChain: causeChain(error) }),
  write(event: ServerLogEvent): void {
    // The logger applies the threshold, merges any bound context, and swallows a sink failure so
    // a log line can never become a new failure mode for the operation being logged.
    getServerLogger().log(event.level ?? DEFAULT_SERVER_LOG_LEVEL, event);
  },
  enabled(level: ServerLogLevel): boolean {
    return getServerLogger().isLevelEnabled(level);
  },
};

/**
 * The activity-log sink every BFF composition site hands to a domain package. Structurally
 * satisfies `KnowledgeLogSink` and `ModelGatewayLogSink` without either package importing the
 * server.
 */
export function processServerLogSink(): ProcessServerLogSink {
  return PROCESS_SERVER_LOG_SINK;
}

/**
 * Binds one operation correlation without capturing the process logger. Producer-owned ids win,
 * so a domain operation that already carries a narrower request/run id is never relabelled as the
 * surrounding bootstrap operation.
 */
export function processServerLogSinkFor(correlationId: string): ProcessServerLogSink {
  const sink = processServerLogSink();
  return {
    errorEvidence: sink.errorEvidence,
    write(event: ServerLogEvent): void {
      sink.write(withActivityLogCorrelation(event, event.correlationId ?? correlationId));
    },
    enabled(level: ServerLogLevel): boolean {
      return sink.enabled(level);
    },
  };
}

/**
 * The `keiko-memory-consolidation` package's log port, stamped with the caller's own
 * correlationId. `ConsolidationLogEvent` carries no jobId/run-id field of its own (see that
 * package's `log-port.ts`) and `ConsolidationOptions` deliberately stays a pure, caller-agnostic
 * options bag — so the composition root injects the correlation id here rather than widening the
 * package's public shape. A `logSummaryFallback` line that already carries its own
 * `correlationId` (none does today, but the port allows one) is left untouched; only an absent one
 * is stamped, so a future producer-set id is never silently overwritten.
 */
export function consolidationLogSinkFor(correlationId: string): ConsolidationLogSink {
  const sink = processServerLogSink();
  return {
    write(event: ConsolidationLogEvent): void {
      sink.write(withActivityLogCorrelation(event, event.correlationId ?? correlationId));
    },
  };
}

const COMMAND_TERMINATED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "command.terminated",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "process-log-sink.logCommandTermination",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "timeout",
        "abort",
        "output-cap",
        "spawn-callback-error",
        "child-process-error",
        "supervisor-cleanup",
      ],
    },
    childPid: { type: "integer", dataClass: "count", required: true },
    windowsTreeKill: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "succeeded",
        "failed",
        "unknown",
        "budget-exhausted",
        "blocked-untrusted-system-root",
        "refused-self-pid",
        "root-not-found",
        "not-attempted",
      ],
    },
    escalation: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "succeeded",
        "failed",
        "unknown",
        "budget-exhausted",
        "blocked-untrusted-system-root",
        "refused-self-pid",
        "root-not-found",
        "not-attempted",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["command-termination"],
  proofIds: ["command.terminated.line"],
  releaseImpact: "patch",
});

/**
 * Writes ONE body-free line for a keiko-tools `runCommand` termination decision (the optional
 * `onTerminated` seam on `RunCommandInput`, exec.ts) — in particular the VERIFIED win32
 * taskkill.exe tree-kill disposition (AGENTS.md §8 Rule 1; PR #3354 reviewer findings). Shared by
 * every `runCommand` call site across the server so the mapping from `CommandTerminationEvidence`
 * to a `ServerLogEvent` is written exactly once instead of once per call site. `sink` is the
 * caller's own port (its existing injected seam, defaulting to `processServerLogSink()`) so this
 * stays a pure adapter, never a second logging mechanism.
 *
 * The child's identity travels as `childPid`, NEVER as `pid`: `pid` is a reserved envelope field
 * (`log-redaction.ts` RESERVED_FIELD_NAMES), so the redactor drops an `extra.pid` and the line
 * would carry only the SERVER's own process id — the exact identity loss this evidence exists to
 * prevent. Pinned by a test that runs the emitted `extra` through the REAL redactor.
 */
export function logCommandTermination(
  sink: ServerLogSink,
  correlationId: string,
  evidence: CommandTerminationEvidence,
): void {
  sink.write(
    activityLogEvent(
      COMMAND_TERMINATED_OPERATION,
      { correlationId, ...(evidence.reason === "supervisor-cleanup" ? { level: "warn" } : {}) },
      {
        reason: evidence.reason,
        childPid: evidence.childPid,
        windowsTreeKill: evidence.windowsTreeKill,
        // Only the SIGKILL-escalation line carries this, and it is what separates the two lines a
        // single termination can emit: without it, "SIGTERM was enough" and "we escalated and the
        // tree-kill still failed" reach the log looking identical. Body-free — a closed-vocabulary
        // disposition, never a pid, path or command.
        ...(evidence.escalation === undefined ? {} : { escalation: evidence.escalation }),
      },
    ),
  );
}

/**
 * Writes the body-free line of one macOS execution-root step's descendant sweep (#4878): the
 * `onDescendantsSwept` seam of keiko-tools `runCommand`. The line is the native coding runtime's own
 * (`coding-runtime.descendants.swept`), so a step's proof and a run's proof read alike.
 */
export function logCommandDescendantsSwept(
  sink: ServerLogSink,
  correlationId: string,
  sweep: DescendantSweep,
  durationMs: number,
): void {
  recordDescendantSweep({ activityLog: sink, runId: correlationId }, sweep, durationMs);
}
