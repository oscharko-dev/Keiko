// Which program a desktop shortcut was written to start (body-free: a closed form, no path).

import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { emitSecurityLogEvent, type SecurityLogSink } from "@oscharko-dev/keiko-security";

export const LAUNCHER_ENTRY_FORMS = [
  "node-and-entry",
  "program-only",
  "entry-only-unsafe-node-path",
] as const;

export type LauncherEntryForm = (typeof LAUNCHER_ENTRY_FORMS)[number];

const LAUNCHER_ENTRY_SELECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.launcher.entry-selected",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "launcher-activity-log.emitLauncherEntryForm",
  fields: {
    entryForm: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: LAUNCHER_ENTRY_FORMS,
    },
    programArgumentCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["cli-launcher-entry-form"],
  proofIds: ["cli.launcher.entry-selected.emitted-line"],
  releaseImpact: "patch",
});

export function emitLauncherEntryForm(
  sink: SecurityLogSink | undefined,
  entryForm: LauncherEntryForm,
  correlationId: string,
): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      LAUNCHER_ENTRY_SELECTED_OPERATION,
      { level: "info", correlationId },
      // The shortcut starts the program alone, or Node with the entry as its argument.
      { entryForm, programArgumentCount: entryForm === "node-and-entry" ? 1 : 0 },
    ),
  );
}
