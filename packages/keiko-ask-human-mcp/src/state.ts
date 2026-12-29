import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  createFileServerLogSink,
  type ServerLogEvent,
  type ServerLogSink,
} from "@oscharko-dev/keiko-activity-log";
import { currentWindowsVaultCustody, type SecurityLogEvent } from "@oscharko-dev/keiko-security";
import { assertSqliteStatePath } from "@oscharko-dev/keiko-security/fs-hardening";
import { acquireStateGuard, InputError } from "@oscharko-dev/keiko-security/owner-private-state";
import {
  inspectWindowsOwnerPrivateFiles,
  windowsOwnerPrivateVerdict,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import { edgeEvent, recordEdge } from "./activity.js";
import { privateState } from "./config.js";
import { openAskHumanDatabase } from "./database.js";

export interface LocalState {
  readonly directory: string;
  readonly db: DatabaseSync;
  readonly log: ServerLogSink;
  readonly close: () => void;
}

const WRITER_LOCK = "ask-human-server.sqlite";

export function assertPrivateWindowsDatabase(
  directory: string,
  report: (event: SecurityLogEvent) => void,
): void {
  const checks = ["", "-journal", "-wal", "-shm"].flatMap((suffix) => {
    const path = join(directory, `ask-human.sqlite${suffix}`);
    const identity = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return identity === undefined ? [] : [{ path, transient: suffix !== "" }];
  });
  if (checks.length === 0) return;
  const result = inspectWindowsOwnerPrivateFiles(
    checks.map(({ path }) => path),
    {
      securityLogSink: { write: report },
    },
  );
  const privateFiles = checks.every(({ path, transient }, index) => {
    const identity = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (identity === undefined) return transient;
    const file = result.files[index];
    return (
      file !== undefined &&
      windowsOwnerPrivateVerdict(file, result.principal, identity, "none").kind === "owner-private"
    );
  });
  if (!privateFiles)
    throw new InputError(
      "Ask Human could not confirm private access to its Windows database.",
      "permission",
    );
}

function assertOwnerPrivate(directory: string): readonly SecurityLogEvent[] {
  assertSqliteStatePath(join(directory, "ask-human.sqlite"));
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const evidence: SecurityLogEvent[] = [];
  const write = (event: SecurityLogEvent): void => {
    evidence.push(event);
  };
  privateState.assertPrivateDirectory(directory, { write });
  if (process.platform !== "win32") return evidence;
  const custody = currentWindowsVaultCustody();
  if (custody === "attested" || custody === "protected") {
    assertPrivateWindowsDatabase(directory, write);
    return evidence;
  }
  throw new InputError(
    "Ask Human could not confirm private state custody. Use a folder in your own Windows profile.",
    "permission",
  );
}

export function openLocalState(
  directory: string,
  correlationId: string,
  report?: (event: ServerLogEvent) => void,
): LocalState {
  const { evidence, log } = openEdgeLog(directory, correlationId, report);
  try {
    for (const event of evidence) log.write(event);
    const db = openAskHumanDatabase(directory);
    return {
      directory,
      db,
      log,
      close: (): void => {
        try {
          db.close();
        } finally {
          log.close?.();
        }
      },
    };
  } catch (error) {
    recordEdge(log, {
      phase: "failed",
      reason: "state-open",
      correlationId,
      errorKind: "unavailable",
      error,
    });
    log.close?.();
    throw error;
  }
}

function openEdgeLog(
  directory: string,
  correlationId: string,
  report: ((event: ServerLogEvent) => void) | undefined,
): { readonly evidence: readonly SecurityLogEvent[]; readonly log: ServerLogSink } {
  let custodyChecked = false;
  try {
    const evidence = assertOwnerPrivate(directory);
    custodyChecked = true;
    return { evidence, log: createFileServerLogSink(directory) };
  } catch (error) {
    report?.(
      edgeEvent({
        phase: "failed",
        reason: custodyChecked ? "state-open" : "state-custody",
        errorKind:
          error instanceof InputError && error.kind === "permission"
            ? "permission-denied"
            : "unavailable",
        correlationId,
        error,
      }),
    );
    throw error;
  }
}

export function holdServingLock(state: LocalState, correlationId: string): DatabaseSync {
  const lock = acquireStateGuard(state.directory, WRITER_LOCK);
  if (lock !== undefined) return lock;
  recordEdge(state.log, {
    phase: "refused",
    reason: "writer-lock",
    correlationId,
    errorKind: "conflict",
  });
  throw new InputError("Ask Human is already serving from this state directory.");
}
