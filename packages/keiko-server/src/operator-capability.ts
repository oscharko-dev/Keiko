// The operator capability (ADR-0141, #4673): the `keiko task-workspace` recovery commands run in the
// operator's own shell, not in a browser, so they cannot present a paired session. At start the BFF
// publishes a random token in an owner-only file inside its own state directory, which a native
// Coding run cannot read; the CLI reads it and presents it in one header. The token opens exactly
// the task-workspace report and recovery routes listed here and nothing else.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  OPERATOR_CAPABILITY_HEADER,
  OPERATOR_CAPABILITY_FILE_MAX_BYTES,
  OPERATOR_CAPABILITY_SCHEMA_VERSION,
  operatorCapabilityStagingDirectoryName,
  operatorCapabilityStagingFileName,
  operatorCapabilityFileName,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "./diagnostics-log.js";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import { savePrivateJson } from "./private-json.js";

/** The routes `keiko task-workspace` calls, each with its one method. */
export const OPERATOR_CAPABILITY_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/task-workspaces/reconciliation",
  "GET /api/task-workspaces/health",
  "POST /api/task-workspaces/:workspaceId/repair",
  "POST /api/task-workspaces/:workspaceId/cleanup",
  "POST /api/task-workspaces/cleanup/orphans",
]);

/** Where the capability for the UI on `port` lives; the CLI derives the same path. */
export function operatorCapabilityFilePath(stateDir: string, port: number): string {
  return join(stateDir, operatorCapabilityFileName(port));
}

export interface OperatorCapability {
  readonly verify: (presented: string) => boolean;
  /** Writes the file; the server calls it only once its own listener is bound. */
  readonly publish: () => void;
  /**
   * Removes the file only while it still carries this instance's token. The server calls it while
   * its listener still holds the port, so no successor can have published in between (#4673).
   */
  readonly dispose: () => void;
}

function reportFailure(operation: string, error: unknown): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: UNKNOWN_CORRELATION_ID,
      operation,
      source: "operator-capability",
      error,
      redact: (): string => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
    }),
  );
}

function holdsToken(path: string, token: string): boolean {
  try {
    const raw = readOwnerPrivateFile(path, { maxBytes: OPERATOR_CAPABILITY_FILE_MAX_BYTES });
    if (raw === undefined) return false; // nothing of this instance's is left to remove
    return (JSON.parse(raw) as { readonly token?: unknown }).token === token;
  } catch (error) {
    // A file that cannot be shown to be this instance's is recorded and left alone.
    reportFailure("operator-capability.dispose", error);
    return false;
  }
}

/**
 * A fresh capability for the UI on `port`. Nothing is written until `publish`, so a start that
 * loses its port never replaces or removes the publication of the instance that holds it.
 */
export function createOperatorCapability(stateDir: string, port: number): OperatorCapability {
  const token = randomBytes(32).toString("base64url");
  const tokenBytes = Buffer.from(token);
  const path = operatorCapabilityFilePath(stateDir, port);
  let published = false;
  return {
    verify: (presented): boolean => {
      const presentedBytes = Buffer.from(presented);
      return (
        presentedBytes.length === tokenBytes.length && timingSafeEqual(presentedBytes, tokenBytes)
      );
    },
    publish: (): void => {
      try {
        // Staged under the capability's own name pattern, which every subprocess profile denies,
        // in this publication's own owner-only directory, whose protection the file inherits.
        savePrivateJson(
          path,
          { schemaVersion: OPERATOR_CAPABILITY_SCHEMA_VERSION, token },
          (stem) =>
            join(
              operatorCapabilityStagingDirectoryName(stem),
              operatorCapabilityStagingFileName(stem),
            ),
        );
        published = true;
      } catch (error) {
        // Without the file the recovery commands meet the ordinary browser-session refusal.
        reportFailure("operator-capability.publish", error);
      }
    },
    dispose: (): void => {
      if (!published || !holdsToken(path, token)) return;
      published = false;
      try {
        rmSync(path, { force: true });
      } catch (error) {
        reportFailure("operator-capability.dispose", error);
      }
    },
  };
}

/** Creates and publishes a capability at once (tests and callers that already own the port). */
export function publishOperatorCapability(stateDir: string, port: number): OperatorCapability {
  const capability = createOperatorCapability(stateDir, port);
  capability.publish();
  return capability;
}

/** The capability of a launched UI that names its state directory and port; none otherwise. */
export function resolveOperatorCapability(
  env: Readonly<Record<string, string | undefined>>,
): OperatorCapability | undefined {
  const stateDir = env.KEIKO_STATE_DIR;
  const port = Number(env.KEIKO_UI_PORT);
  if (env.NODE_ENV === "test" || stateDir === undefined || stateDir === "") return undefined;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return createOperatorCapability(stateDir, port);
}

/** True when `req` targets an allowed method and route and presents the published capability. */
export function isOperatorCapabilityRequest(
  req: IncomingMessage,
  routePattern: string,
  capability: OperatorCapability | undefined,
): boolean {
  if (capability === undefined) return false;
  const method = (req.method ?? "GET").toUpperCase();
  if (!OPERATOR_CAPABILITY_ROUTES.has(`${method} ${routePattern}`)) return false;
  const presented = req.headers[OPERATOR_CAPABILITY_HEADER];
  return typeof presented === "string" && capability.verify(presented);
}
