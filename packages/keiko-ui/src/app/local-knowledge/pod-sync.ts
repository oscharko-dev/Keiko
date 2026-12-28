"use client";

// The sync of a Pod that only Jira or Confluence fills. A fresh Pod snapshot can reattach the
// existing job. The tracker keeps its progress and Pause control shared by the row and detail page.

import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import type {
  AtlassianSyncFailureReason,
  AtlassianSyncJobState,
} from "@oscharko-dev/keiko-contracts";
import { GATEWAY_CONFIG_UPDATED_EVENT } from "@/app/components/desktop/widgets/shared/gatewaySetupBus";
import { ApiError } from "@/lib/api";
import {
  defaultAtlassianConnectorsClient,
  type AtlassianConnectorsClient,
} from "@/lib/atlassian-connectors-api";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";

const POLL_INTERVAL_MS = 1_500;

/** What a sync that did not end well leaves to say. */
export type PodSyncProblem =
  | {
      readonly kind: "failed" | "incomplete";
      readonly reasons: readonly AtlassianSyncFailureReason[];
    }
  | {
      readonly kind:
        | "already-running"
        | "no-connection"
        | "no-model"
        | "status-unavailable"
        | "search-model-change-open"
        | "paused";
    }
  | { readonly kind: "refused" | "pause-refused"; readonly error: unknown };

export interface PodSyncs {
  /** The admitted job id, from a start response or confirmed against the Pod snapshot. */
  readonly running: ReadonlyMap<string, string | undefined>;
  readonly pausing: ReadonlySet<string>;
  readonly problems: ReadonlyMap<string, PodSyncProblem>;
  /** Counts the syncs that ended, so that a surface reads its pods again after each. */
  readonly ended: number;
}

type StatusClient = Pick<AtlassianConnectorsClient, "getSyncJob">;
type SyncClient = StatusClient & Pick<AtlassianConnectorsClient, "startSync">;

interface SyncObservation {
  readonly jobId: string;
  readonly configGeneration: number;
}

const observations = new Map<string, SyncObservation>();
const terminalJobIds = new Map<string, string>();

const AT_REST: PodSyncs = { running: new Map(), pausing: new Set(), problems: new Map(), ended: 0 };
let syncs: PodSyncs = AT_REST;
let gatewayConfigGeneration = 0;
const listeners = new Set<() => void>();

function publish(next: PodSyncs): void {
  syncs = next;
  for (const listener of listeners) listener();
}

// The tracker survives navigation, so it must also observe changes with no pod mounted.
if (typeof window !== "undefined") {
  window.addEventListener(GATEWAY_CONFIG_UPDATED_EVENT, () => {
    gatewayConfigGeneration += 1;
    const problems = new Map([...syncs.problems].filter(([, problem]) => !isModelProblem(problem)));
    if (problems.size !== syncs.problems.size) publish({ ...syncs, problems });
  });
}

function without<Value>(map: ReadonlyMap<string, Value>, id: string): Map<string, Value> {
  return new Map([...map].filter(([key]) => key !== id));
}

function problemFromFailures(
  kind: "failed" | "incomplete",
  reasons: readonly AtlassianSyncFailureReason[],
): PodSyncProblem {
  if (reasons.includes("search-model-change-open")) return { kind: "search-model-change-open" };
  return { kind, reasons };
}

function problemOfJob(job: AtlassianSyncJobState, capsuleId: string): PodSyncProblem | undefined {
  if (job.status === "cancelled" && syncs.pausing.has(capsuleId)) return { kind: "paused" };
  if (job.status === "failed") return problemFromFailures("failed", [job.failureReason]);
  if (job.status === "partial") return problemFromFailures("incomplete", job.failureReasons);
  return undefined;
}

/** Expected refusals that say what the pod needs before a sync can start. */
function stateOfRefusal(error: unknown): PodSyncProblem | undefined {
  if (!(error instanceof ApiError)) return undefined;
  if (error.code === "SYNC_ALREADY_RUNNING") return { kind: "already-running" };
  if (error.code === "EMBEDDING_UNAVAILABLE") return { kind: "no-model" };
  if (error.code === "search-model-change-open") return { kind: "search-model-change-open" };
  return error.code === "CREDENTIAL_NOT_FOUND" ? { kind: "no-connection" } : undefined;
}

function isModelProblem(problem: PodSyncProblem): boolean {
  return problem.kind === "no-model" || problem.kind === "search-model-change-open";
}

function syncJobActive(job: AtlassianSyncJobState): boolean {
  return job.status === "pending" || job.status === "running";
}

/** One read of the job. An answer that did not arrive says nothing about the sync: it is read again. */
async function readJob(
  client: StatusClient,
  job: AtlassianSyncJobState,
  outage: { reported: boolean },
): Promise<AtlassianSyncJobState> {
  try {
    const answer = await client.getSyncJob(job.jobId);
    outage.reported = false;
    return answer.job;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (!outage.reported) reportSyncProblem(error, true);
    outage.reported = true;
    return job;
  }
}

/** Schedules reads one at a time and classifies a terminal status as soon as it arrives. */
function followActiveJob(
  client: StatusClient,
  capsuleId: string,
  initial: AtlassianSyncJobState,
): Promise<PodSyncProblem | undefined> {
  return new Promise((resolve, reject) => {
    const stillFollowing = (): boolean => syncs.running.get(capsuleId) === initial.jobId;
    const outage = { reported: false };
    const schedule = (current: AtlassianSyncJobState): void => {
      if (!stillFollowing()) {
        resolve(undefined);
        return;
      }
      if (!syncJobActive(current)) {
        // A later Pause refusal can clear the pending flag before the caller resumes.
        resolve(problemOfJob(current, capsuleId));
        return;
      }
      setTimeout(() => {
        if (stillFollowing()) void readJob(client, current, outage).then(schedule).catch(reject);
        else resolve(undefined);
      }, POLL_INTERVAL_MS);
    };
    schedule(initial);
  });
}

async function runToEnd(
  client: SyncClient,
  capsuleId: string,
  authRef: string,
): Promise<PodSyncProblem | undefined> {
  let admitted = false;
  try {
    const { job } = await client.startSync(authRef, { capsuleId });
    admitted = true;
    if (!syncJobActive(job)) return problemOfJob(job, capsuleId);
    publish({ ...syncs, running: new Map(syncs.running).set(capsuleId, job.jobId) });
    return await followActiveJob(client, capsuleId, job);
  } catch (error) {
    const state = admitted ? undefined : stateOfRefusal(error);
    if (state !== undefined) return state;
    reportSyncProblem(error, admitted);
    return admitted ? { kind: "status-unavailable" } : { kind: "refused", error };
  }
}

function reportSyncProblem(error: unknown, admitted: boolean): void {
  reportClientDiagnostic(
    admitted ? "Knowledge Pod sync status is unavailable." : "Knowledge Pod sync failed.",
    {
      correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    },
  );
}

/** Starts the pod's sync and follows it to its end; a second start while it runs does nothing. */
export async function startPodSync(
  capsuleId: string,
  authRef: string,
  client: SyncClient = defaultAtlassianConnectorsClient,
): Promise<void> {
  if (syncs.running.has(capsuleId)) return;
  // A read still confirming an older job must not replace what this start reports.
  observations.delete(capsuleId);
  const generation = gatewayConfigGeneration;
  publish({
    ...syncs,
    running: new Map(syncs.running).set(capsuleId, undefined),
    problems: without(syncs.problems, capsuleId),
  });
  const problem = await runToEnd(client, capsuleId, authRef);
  finishPodSync(capsuleId, generation, problem);
}

function finishPodSync(
  capsuleId: string,
  generation: number,
  problem: PodSyncProblem | undefined,
): void {
  const jobId = syncs.running.get(capsuleId);
  if (jobId !== undefined && problem?.kind !== "status-unavailable")
    terminalJobIds.set(capsuleId, jobId);
  const problems = without(syncs.problems, capsuleId);
  if (
    problem !== undefined &&
    (!isModelProblem(problem) || generation === gatewayConfigGeneration)
  ) {
    problems.set(capsuleId, problem);
  }
  publish({
    running: without(syncs.running, capsuleId),
    pausing: new Set([...syncs.pausing].filter((id) => id !== capsuleId)),
    problems,
    ended: syncs.ended + 1,
  });
}

function confirmObservedJob(
  client: StatusClient,
  capsuleId: string,
  observation: SyncObservation,
): Promise<AtlassianSyncJobState | undefined> {
  const stillPending = (): boolean =>
    observations.get(capsuleId) === observation && !syncs.running.has(capsuleId);
  return new Promise((resolve, reject) => {
    let reportedDrop = false;
    const read = (): void => {
      if (!stillPending()) {
        resolve(undefined);
        return;
      }
      void client.getSyncJob(observation.jobId).then(
        ({ job }) => resolve(job),
        (error: unknown) => {
          if (error instanceof ApiError) {
            reject(error);
            return;
          }
          if (!reportedDrop && stillPending()) reportSyncProblem(error, true);
          reportedDrop = true;
          setTimeout(read, POLL_INTERVAL_MS);
        },
      );
    };
    read();
  });
}

async function followObservedSync(
  client: StatusClient,
  capsuleId: string,
  observation: SyncObservation,
): Promise<void> {
  const { jobId, configGeneration } = observation;
  const job = await confirmObservedJob(client, capsuleId, observation);
  if (
    observations.get(capsuleId) !== observation ||
    syncs.running.has(capsuleId) ||
    job?.jobId !== jobId
  )
    return;
  if (!syncJobActive(job)) {
    terminalJobIds.set(capsuleId, jobId);
    finishPodSync(capsuleId, configGeneration, problemOfJob(job, capsuleId));
    return;
  }
  publish({
    ...syncs,
    running: new Map(syncs.running).set(capsuleId, jobId),
    problems: without(syncs.problems, capsuleId),
  });
  const problem = await followActiveJob(client, capsuleId, job);
  if (observations.get(capsuleId) === observation)
    finishPodSync(capsuleId, configGeneration, problem);
}

function reportObservedSyncFailure(
  capsuleId: string,
  observation: SyncObservation,
  error: unknown,
): void {
  if (syncs.running.get(capsuleId) === observation.jobId) {
    reportSyncProblem(error, true);
    finishPodSync(capsuleId, observation.configGeneration, { kind: "status-unavailable" });
  } else if (!(error instanceof ApiError && error.code === "SYNC_JOB_NOT_FOUND")) {
    reportSyncProblem(error, true);
  }
}

/** A Pod snapshot can be stale. Confirm the exact job before offering Pause or polling it. */
export async function observePodSync(
  capsuleId: string,
  jobId: string | undefined,
  client: StatusClient = defaultAtlassianConnectorsClient,
): Promise<void> {
  if (syncs.running.has(capsuleId)) return;
  const pending = observations.get(capsuleId);
  if (pending?.jobId === jobId) return;
  observations.delete(capsuleId);
  if (jobId === undefined || terminalJobIds.get(capsuleId) === jobId) return;
  const observation = { jobId, configGeneration: gatewayConfigGeneration };
  observations.set(capsuleId, observation);
  try {
    await followObservedSync(client, capsuleId, observation);
  } catch (error) {
    if (observations.get(capsuleId) !== observation) return;
    reportObservedSyncFailure(capsuleId, observation, error);
  } finally {
    if (observations.get(capsuleId) === observation) observations.delete(capsuleId);
  }
}

/** An already-open window catches up when the person switches to it. */
export function useConnectorSyncFocusRefresh(reload: () => void): void {
  const refresh = useEffectEvent(reload);
  useEffect(() => {
    const onFocus = (): void => refresh();
    window.addEventListener("focus", onFocus);
    return (): void => window.removeEventListener("focus", onFocus);
  }, []);
}

export async function pausePodSync(
  capsuleId: string,
  client: Pick<AtlassianConnectorsClient, "cancelSyncJob"> = defaultAtlassianConnectorsClient,
): Promise<void> {
  const jobId = syncs.running.get(capsuleId);
  if (jobId === undefined || syncs.pausing.has(capsuleId)) return;
  publish({ ...syncs, pausing: new Set(syncs.pausing).add(capsuleId) });
  try {
    await client.cancelSyncJob(jobId);
  } catch (error) {
    reportClientDiagnostic("Knowledge Pod sync could not be paused.", {
      correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    if (syncs.running.get(capsuleId) !== jobId) return;
    publish({
      ...syncs,
      pausing: new Set([...syncs.pausing].filter((id) => id !== capsuleId)),
      problems: new Map(syncs.problems).set(capsuleId, { kind: "pause-refused", error }),
    });
  }
}

export function dismissPodSyncProblem(capsuleId: string): void {
  publish({ ...syncs, problems: without(syncs.problems, capsuleId) });
}

/** Forgets every sync, for isolated tests. */
export function resetPodSyncs(): void {
  observations.clear();
  terminalJobIds.clear();
  publish(AT_REST);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function currentSyncs(): PodSyncs {
  return syncs;
}

/** The syncs under way and what the last ones left to say; `onEnded` runs after each end. */
export function usePodSyncs(onEnded: () => void): PodSyncs {
  const current = useSyncExternalStore(subscribe, currentSyncs, currentSyncs);
  const seen = useRef(current.ended);
  const notify = useEffectEvent(onEnded);
  useEffect(() => {
    if (seen.current === current.ended) return;
    seen.current = current.ended;
    notify();
  }, [current.ended]);
  return current;
}
