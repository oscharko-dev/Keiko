"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic, type ClientDiagnosticMeta } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { bffRequestErrorKind } from "@/lib/http";
import type { BrowserApprovalManagementResult } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { inspectBrowserApprovals } from "@/lib/browser-approval-api";
import {
  codingAppSessionPairingSettled,
  useCodingAppSessionRedemptions,
  useCodingAppSessionChecks,
} from "@/lib/coding-app-session-client";

export interface BrowserApprovalInventory {
  readonly result: BrowserApprovalManagementResult | undefined;
  readonly failed: boolean;
  readonly refresh: () => void;
  /** When a read last found no session or got no answer (`performance.now()`). */
  readonly missingAt: Readonly<RefObject<number>>;
}

const READ_AGAIN_MS = 5_000;
const INVENTORY_UNAVAILABLE = "Browser approval inventory unavailable.";

/**
 * The outage this page is in: the id of the read that failed first, until a read succeeds. The
 * header's notice and Settings read the same list, and a window focus or a session check starts the
 * read anew, so neither a component nor an effect may own it: one outage is reported once.
 */
interface InventoryOutage {
  readonly correlationId: string;
  newestFailure: number;
}

let outage: InventoryOutage | undefined;
let nextRead = 0;
let newestAnswer = 0;
let readers = 0;

/** With the last reader the outage is forgotten: nobody would see it end, so the next one counts. */
function useOutageReader(): void {
  useEffect(() => {
    readers += 1;
    return (): void => {
      readers -= 1;
      if (readers === 0) outage = undefined;
    };
  }, []);
}

function inventoryAnswered(read: number, startedDuring: InventoryOutage | undefined): void {
  newestAnswer = Math.max(newestAnswer, read);
  if (outage !== undefined && outage === startedDuring && read > outage.newestFailure)
    outage = undefined;
}

function inventoryFailureEvidence(
  read: number,
  startedDuring: InventoryOutage | undefined,
  correlationId: string,
  error: unknown,
): ClientDiagnosticMeta | undefined {
  if (read <= newestAnswer) return undefined;
  if (outage !== undefined) {
    outage.newestFailure = Math.max(outage.newestFailure, read);
    return undefined;
  }
  // This read used the trace of an episode that has recovered. Its own retry will make a new
  // observation with a new trace if the connection is failing again.
  if (startedDuring !== undefined) return undefined;
  outage = { correlationId, newestFailure: read };
  return {
    correlationId,
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  };
}

/**
 * Every authentication decision comes from a fresh protected server read. A read that failed is
 * repeated until the server answers: a Keiko that went away and came back sends no event, so a
 * failed read would otherwise stand until the person acts.
 */
export function useBrowserApprovalInventory(poll = false): BrowserApprovalInventory {
  const [result, setResult] = useState<BrowserApprovalManagementResult>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const missingAt = useRef(Number.NEGATIVE_INFINITY);
  const redemptions = useCodingAppSessionRedemptions();
  const checks = useCodingAppSessionChecks();
  const refresh = useCallback((): void => setRevision((value) => value + 1), []);
  useOutageReader();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (): Promise<void> => {
      // A read during an outage carries its id, so the server's line of the read that ended the
      // outage stands on the timeline of the one report.
      const read = ++nextRead;
      const observedOutage = outage;
      const correlationId = observedOutage?.correlationId ?? newClientCorrelationId();
      let failedRead = false;
      try {
        await codingAppSessionPairingSettled(controller.signal);
        const current = await inspectBrowserApprovals(controller.signal, correlationId);
        controller.signal.throwIfAborted();
        if (current.state !== "active") missingAt.current = performance.now();
        setResult(current);
        setFailed(false);
        inventoryAnswered(read, observedOutage);
      } catch (error) {
        if (controller.signal.aborted) return;
        const evidence = inventoryFailureEvidence(read, observedOutage, correlationId, error);
        if (evidence !== undefined) reportClientDiagnostic(INVENTORY_UNAVAILABLE, evidence);
        failedRead = true;
        missingAt.current = performance.now();
        setFailed(true);
      }
      if (poll || failedRead || outage !== undefined)
        timer = setTimeout(() => {
          void load();
        }, READ_AGAIN_MS);
    };
    void load();
    window.addEventListener("focus", refresh);
    return (): void => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [revision, redemptions, checks, poll, refresh]);
  return { result, failed, refresh, missingAt };
}
