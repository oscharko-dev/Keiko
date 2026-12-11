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
  operatorCapabilityFileName,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "./diagnostics-log.js";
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

/** Publishes a fresh capability for the UI on `port`; the file is removed again on dispose. */
export function publishOperatorCapability(stateDir: string, port: number): OperatorCapability {
  const token = randomBytes(32).toString("base64url");
  const tokenBytes = Buffer.from(token);
  const path = operatorCapabilityFilePath(stateDir, port);
  savePrivateJson(path, { schemaVersion: 1, token });
  return {
    verify: (presented): boolean => {
      const presentedBytes = Buffer.from(presented);
      return (
        presentedBytes.length === tokenBytes.length && timingSafeEqual(presentedBytes, tokenBytes)
      );
    },
    dispose: (): void => {
      try {
        rmSync(path, { force: true });
      } catch (error) {
        reportFailure("operator-capability.dispose", error);
      }
    },
  };
}

/** The capability of a launched UI that names its state directory and port; none otherwise. */
export function resolveOperatorCapability(
  env: Readonly<Record<string, string | undefined>>,
): OperatorCapability | undefined {
  const stateDir = env.KEIKO_STATE_DIR;
  const port = Number(env.KEIKO_UI_PORT);
  if (env.NODE_ENV === "test" || stateDir === undefined || stateDir === "") return undefined;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  try {
    return publishOperatorCapability(stateDir, port);
  } catch (error) {
    // Without the file the recovery commands meet the ordinary browser-session refusal.
    reportFailure("operator-capability.publish", error);
    return undefined;
  }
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
