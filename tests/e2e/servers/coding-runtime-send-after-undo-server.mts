// Scripted-engine entry of the send-after-Undo journey: the #2385 composition with the native tool
// profile of macOS, the only one that records turn snapshots and therefore offers Undo (#3904).

import {
  TRACER_APP_SESSION_LAUNCHER_SECRET,
  TRACER_DEFAULT_UI_PORT,
  TRACER_EDITED_CONTENT,
  TRACER_ORIGINAL_CONTENT,
  TRACER_TARGET_RELATIVE_PATH,
  tracerManagedWorkspaceRoot,
  tracerRepositoryRoot,
  tracerStateDir,
} from "../support/coding-runtime-2385-tracer.js";
import { runCodingRuntimeJourneyServer } from "./coding-runtime-server-shared.mjs";

await runCodingRuntimeJourneyServer({
  fixtureId: "tracer-2385",
  fixtureLabel: "Send after Undo",
  runtime: "scripted",
  includeQuestion: false,
  undoableTurn: true,
  defaultPort: TRACER_DEFAULT_UI_PORT,
  originalContent: TRACER_ORIGINAL_CONTENT,
  editedContent: TRACER_EDITED_CONTENT,
  targetRelativePath: TRACER_TARGET_RELATIVE_PATH,
  stateDir: tracerStateDir,
  repositoryRoot: tracerRepositoryRoot,
  managedRoot: tracerManagedWorkspaceRoot,
  launcherSessionSecret: TRACER_APP_SESSION_LAUNCHER_SECRET,
});
