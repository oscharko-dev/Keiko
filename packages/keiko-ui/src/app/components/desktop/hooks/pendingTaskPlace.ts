// The worktree a Coding Workbench window asked for with "New task" and does not work in yet. It is
// kept in the window's configuration so that a reload cannot free Start in the previous worktree.

import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";

export interface PendingTaskPlace {
  /**
   * What a retry asks again. Absent after a reload when the layout refused to save a part of it:
   * Start stays held without a retry, until the person chooses or another workspace becomes active.
   */
  readonly request?: {
    readonly root: string;
    readonly baseBranch: string;
    readonly taskId: string;
  };
  /** The workspace the window worked in when it asked for the new one. */
  readonly previous: string;
  /** Joins the refusal and the person's answer in the Activity Log. */
  readonly correlationId: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return isRecord(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A saved entry that holds nothing is said in the log: Start is free where the window stands. */
export function reportUnreadableTaskPlace(): void {
  reportClientDiagnostic("[keiko] coding task held workspace entry unreadable", {
    correlationId: newClientCorrelationId(),
  });
}

function parsed(saved: string): unknown {
  try {
    return JSON.parse(saved);
  } catch {
    reportUnreadableTaskPlace();
    return undefined;
  }
}

function requestOf(value: unknown): PendingTaskPlace["request"] {
  const source = record(value);
  const root = text(source?.root);
  const baseBranch = text(source?.baseBranch);
  const taskId = text(source?.taskId);
  if (root === undefined || baseBranch === undefined || taskId === undefined) return undefined;
  return { root, baseBranch, taskId };
}

/** The saved entry, or undefined when there is none or it is not one. */
export function pendingTaskPlaceOf(saved: string | undefined): PendingTaskPlace | undefined {
  const entry = saved === undefined ? undefined : parsed(saved);
  if (entry === undefined) return undefined;
  const place = placeOf(record(entry));
  if (place === undefined) reportUnreadableTaskPlace();
  return place;
}

/** A request may be absent, never damaged. */
function placeOf(
  source: Readonly<Record<string, unknown>> | undefined,
): PendingTaskPlace | undefined {
  const previous = text(source?.previous);
  const correlationId = text(source?.correlationId);
  if (previous === undefined || correlationId === undefined) return undefined;
  if (source?.request === undefined) return { previous, correlationId };
  const request = requestOf(source.request);
  return request === undefined ? undefined : { request, previous, correlationId };
}
