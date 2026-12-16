import { createHash } from "node:crypto";
import type { MemoryAuditEvent, MemoryScope } from "@oscharko-dev/keiko-contracts";
import { safeSummary } from "./memory-audit-event-builders.js";

function maskedCoordinate(value: string, redactString: (input: string) => string): string {
  if (value.startsWith("[redacted:") && value.endsWith("]")) {
    return value;
  }
  const redacted = redactString(value);
  if (redacted !== value) {
    return redacted;
  }
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 12);
  return `[redacted:${digest}]`;
}

export function sanitizeMemoryScope(
  scope: MemoryScope,
  redactString: (input: string) => string,
): MemoryScope {
  switch (scope.kind) {
    case "user":
      return {
        kind: "user",
        userId: maskedCoordinate(scope.userId, redactString) as typeof scope.userId,
      };
    case "workspace":
      return {
        kind: "workspace",
        workspaceId: maskedCoordinate(scope.workspaceId, redactString) as typeof scope.workspaceId,
      };
    case "project":
      return {
        kind: "project",
        projectId: maskedCoordinate(scope.projectId, redactString) as typeof scope.projectId,
      };
    case "workflow":
      return {
        kind: "workflow",
        workflowDefinitionId: maskedCoordinate(
          scope.workflowDefinitionId,
          redactString,
        ) as typeof scope.workflowDefinitionId,
      };
    case "global":
      return { kind: "global" };
    default: {
      const never: never = scope;
      return never;
    }
  }
}

export function memoryScopeKey(scope: MemoryScope): string {
  switch (scope.kind) {
    case "user":
      return `user:${scope.userId}`;
    case "workspace":
      return `workspace:${scope.workspaceId}`;
    case "project":
      return `project:${scope.projectId}`;
    case "workflow":
      return `workflow:${scope.workflowDefinitionId}`;
    case "global":
      return "global";
    default: {
      const never: never = scope;
      return never;
    }
  }
}

export function sanitizeAuditEvent(
  event: MemoryAuditEvent,
  redactString: (input: string) => string,
): MemoryAuditEvent {
  const redactedSummary = safeSummary(event.summary, redactString);
  switch (event.kind) {
    case "memory:retrieved":
      return {
        ...event,
        summary: redactedSummary,
        scopes: event.scopes.map((scope) => sanitizeMemoryScope(scope, redactString)),
      };
    case "memory:workflow-used":
      return { ...event, summary: redactedSummary };
    case "memory:workflow-omitted":
      return {
        ...event,
        summary: redactedSummary,
        reason: safeSummary(event.reason, redactString),
        scopes: event.scopes.map((scope) => sanitizeMemoryScope(scope, redactString)),
      };
    case "memory:workflow-omitted-count":
      return {
        ...event,
        summary: redactedSummary,
        omittedCounts: event.omittedCounts.map(({ reason, count }) => ({
          reason: safeSummary(reason, redactString),
          count,
        })),
        scopes: event.scopes.map((scope) => sanitizeMemoryScope(scope, redactString)),
      };
    // "memory:workflow-write-candidate" carries the same `scope: MemoryScope` shape as every
    // other remaining kind, so it intentionally falls through to the shared default handling
    // instead of repeating an identical case block.
    case "memory:workflow-write-candidate":
    default:
      return {
        ...event,
        summary: redactedSummary,
        scope: sanitizeMemoryScope(event.scope, redactString),
      };
  }
}

export function auditEventTouchesScope(
  event: MemoryAuditEvent,
  allowedScopeKeys: ReadonlySet<string>,
): boolean {
  switch (event.kind) {
    case "memory:retrieved":
    case "memory:workflow-omitted":
    case "memory:workflow-omitted-count":
      return event.scopes.some((scope) => allowedScopeKeys.has(memoryScopeKey(scope)));
    case "memory:workflow-used":
      return false;
    case "memory:workflow-write-candidate":
      return allowedScopeKeys.has(memoryScopeKey(event.scope));
    default:
      return allowedScopeKeys.has(memoryScopeKey(event.scope));
  }
}
