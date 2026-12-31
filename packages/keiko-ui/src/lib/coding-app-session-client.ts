"use client";

/**
 * Browser half of the launcher-automatic app-session pairing flow (ADR-0141 D2, finalized by
 * #2478). The trusted launcher may open the app URL with a single-use pairing attestation in the
 * URL fragment; on boot the desktop shell redeems it against the pair endpoint — which answers with
 * a content-free acknowledgement and, on approval, sets the HttpOnly session cookie — and strips the
 * fragment from the address bar and history entry immediately, whether or not it was well-formed.
 * Normal reloads and reused tabs confirm an existing valid cookie. A missing, revoked or
 * restart-invalidated session needs a fresh launcher attestation; confirmation never issues a
 * session. It refreshes scoped cookie projections of an already verified bearer after an upgrade.
 *
 * Redemption success is deliberately unobservable here (the acknowledgement never distinguishes
 * approval from denial, and page script cannot read the HttpOnly cookie); the questions surface
 * reports the honest paired/unpaired state through its channel payload instead.
 */

import { useSyncExternalStore } from "react";
import type { CodingAppSessionPairingAttestation } from "@oscharko-dev/keiko-contracts";
import {
  CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX,
  decodeCodingAppSessionPairingFragment,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session-pairing";
import { newClientCorrelationId } from "./bff-correlation";
import type { ClientSessionRepairStream } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { ActivityLogErrorKind } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  reportClientDiagnostic,
  type ClientDiagnosticSessionRepairReport,
} from "./client-diagnostics";
import { clientErrorSummary, correlationIdOf } from "./client-error-summary";
import { clientErrorEvidence } from "./client-error-evidence";
import { bffFetchJson, bffRequestErrorKind } from "./http";
import {
  appSessionAnnouncedAt,
  markAppSessionAnnounced,
  markAppSessionChanged,
  trackAppSessionBoot,
  waitForSharedSessionWork,
} from "./app-session-state";
import { loadSessionReadRecovery } from "./session-read-gate";

export { waitForSharedSessionWork } from "./app-session-state";

const PAIR_PATH = "/api/coding-workbench/app-session/pair";
export const LOCAL_SESSION_TIMEOUT_MS = 15_000;
const LOCAL_SESSION_PATH = "/api/coding-workbench/app-session/local-session";
// A failed first pairing leaves no session for the protected diagnostic ingest, so its one closed
// failure kind goes through this bounded public route under the pairing's own correlation id.
const PAIRING_FAILURE_PATH = "/api/coding-workbench/app-session/pairing-failure";
const PAIRING_FAILURE_TIMEOUT_MS = 5_000;
// The pairing requests are the repair: their denial is final and never starts another repair.
const WITHOUT_SESSION_REPAIR = { repairSession: false } as const;

/** Injectable browser seams so the redeem flow is unit-testable without a real window. */
export interface CodingAppSessionPairingSeams {
  readonly readFragment: () => string;
  readonly stripFragment: () => void;
  readonly postPairing: (
    attestation: CodingAppSessionPairingAttestation,
    correlationId: string,
  ) => Promise<unknown>;
  // `correlationId` is the id the local-session request carries. The caller mints it, so a failure
  // that never reached the server still names its request. The answer's `active` says whether the
  // server then confirmed a live session; the acknowledgement alone never does.
  readonly postLocalSession?: (correlationId: string) => Promise<unknown>;
  readonly postPairingFailure?: (
    errorKind: ActivityLogErrorKind,
    correlationId: string,
  ) => Promise<unknown>;
}

function sendPairing(
  body: CodingAppSessionPairingAttestation & { readonly windowKey?: unknown },
  correlationId: string,
): Promise<unknown> {
  return bffFetchJson(
    PAIR_PATH,
    {
      method: "POST",
      cache: "no-store",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(LOCAL_SESSION_TIMEOUT_MS),
    },
    { ...WITHOUT_SESSION_REPAIR, correlationId },
  );
}

// The window adds its own key beside the launcher's attestation, so it can renew after a break.
// Without key storage there is nothing to keep, and the attestation goes out at once.
function postPairing(
  attestation: CodingAppSessionPairingAttestation,
  correlationId: string,
): Promise<unknown> {
  if (globalThis.indexedDB === undefined) return sendPairing(attestation, correlationId);
  return pairWithWindowKey(attestation, correlationId);
}

// Loaded only when a pairing link is redeemed, so the key code is no part of the first load. A
// module that cannot load leaves the pairing without the key, which only renewal needs.
async function pairWithWindowKey(
  attestation: CodingAppSessionPairingAttestation,
  correlationId: string,
): Promise<unknown> {
  const key = await import("./window-renewal-key")
    .then(({ preparePairingWindowKey }) => preparePairingWindowKey(correlationId))
    .catch((error: unknown) => {
      // i18n-exempt: body-free diagnostic message for the activity log, never rendered
      reportClientDiagnostic("Window renewal key is unavailable.", {
        correlationId,
        errorKind: bffRequestErrorKind(error),
        errorEvidence: clientErrorEvidence(error),
      });
      return undefined;
    });
  const windowKey = key === undefined ? {} : { windowKey: key.publicKey };
  const answer = await sendPairing({ ...attestation, ...windowKey }, correlationId);
  await key?.keep();
  return answer;
}

function defaultSeams(): CodingAppSessionPairingSeams | undefined {
  if (typeof window === "undefined") return undefined;
  return {
    readFragment: (): string => window.location.hash,
    stripFragment: (): void => {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    },
    postPairing,
    postLocalSession: async (correlationId: string): Promise<unknown> => {
      const signal = AbortSignal.timeout(LOCAL_SESSION_TIMEOUT_MS);
      await bffFetchJson(
        LOCAL_SESSION_PATH,
        {
          method: "POST",
          cache: "no-store",
          signal,
        },
        { ...WITHOUT_SESSION_REPAIR, correlationId },
      );
      return { active: await restoreRememberedBrowserSession(correlationId, signal) };
    },
    postPairingFailure: (errorKind, correlationId): Promise<unknown> =>
      bffFetchJson<undefined>(
        PAIRING_FAILURE_PATH,
        {
          method: "POST",
          cache: "no-store",
          body: JSON.stringify({ errorKind }),
          signal: AbortSignal.timeout(PAIRING_FAILURE_TIMEOUT_MS),
        },
        { ...WITHOUT_SESSION_REPAIR, correlationId },
      ),
  };
}

// Delivers the failed pairing's closed failure kind; a delivery that fails is itself reported.
async function reportPairingFailure(
  seams: CodingAppSessionPairingSeams,
  errorKind: ActivityLogErrorKind,
  correlationId: string,
): Promise<void> {
  if (seams.postPairingFailure === undefined) return;
  try {
    await seams.postPairingFailure(errorKind, correlationId);
  } catch (deliveryError) {
    // i18n-exempt: body-free diagnostic message for the activity log, never rendered
    reportClientDiagnostic("[keiko] local app session pairing failure report not delivered", {
      correlationId,
      errorKind: bffRequestErrorKind(deliveryError),
    });
  }
}

async function restoreRememberedBrowserSession(
  correlationId: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const { createLocalBrowserApprovalClient } = await waitForSharedSessionWork(
      import("./browser-approval-client"),
      signal,
    );
    return await waitForSharedSessionWork(
      createLocalBrowserApprovalClient().restore(signal),
      signal,
    );
  } catch (error) {
    // i18n-exempt: body-free diagnostic; an optional restore failure does not change acknowledgement semantics.
    reportClientDiagnostic(`Browser session restoration failed: ${clientErrorSummary(error)}`, {
      correlationId,
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    return false;
  }
}

/**
 * Redeem a launcher pairing fragment if the current location carries one. Returns `true` when an
 * attestation was posted, `false` otherwise; never throws. The fragment is stripped as soon as its
 * prefix matches — a malformed payload is removed without being sent anywhere.
 */
export async function redeemCodingAppSessionPairingFragment(
  seams: CodingAppSessionPairingSeams | undefined = defaultSeams(),
): Promise<boolean> {
  if (seams === undefined) return false;
  const fragment = seams.readFragment();
  if (!fragment.startsWith(CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX)) return false;
  seams.stripFragment();
  const correlationId = newClientCorrelationId();
  try {
    const attestation = decodeCodingAppSessionPairingFragment(fragment);
    if (attestation === undefined) return false;
    await seams.postPairing(attestation, correlationId);
    return true;
  } catch (error) {
    // The pair endpoint acknowledges without distinguishing outcomes; a transport failure leaves
    // the window unpaired, which the questions surface reports honestly (#2478).
    const failedCorrelationId = correlationIdOf(error) ?? correlationId;
    const errorKind = bffRequestErrorKind(error);
    reportClientDiagnostic(
      `[keiko] local app session pairing failed: ${clientErrorSummary(error)}`,
      { correlationId: failedCorrelationId, errorKind, errorEvidence: clientErrorEvidence(error) },
    );
    // Best-effort and independently bounded: no reader of the boot attempt waits for the report.
    void reportPairingFailure(seams, errorKind, failedCorrelationId);
    return false;
  }
}

/**
 * Confirm this browser's existing app-session bearer and refresh its exact scoped cookie
 * projections without minting a session or replacing the token. The endpoint
 * refuses unavailable authority with a closed response; only a successful confirmation repairs
 * the cookie projections. Subsequent channel reads still establish their own authority.
 */
type LocalSessionOutcome =
  | { readonly repaired: true; readonly confirmed: boolean }
  | { readonly repaired: false; readonly errorKind: ActivityLogErrorKind };

function isActiveSession(answer: unknown): boolean {
  return (
    typeof answer === "object" && answer !== null && "active" in answer && answer.active === true
  );
}

// The ensure request's outcome with the closed class of a failure, for the repair's evidence. The
// endpoint refuses unavailable authority, so a thrown error is a failed repair
// (authority, transport or 5xx), recorded under the ensure request's own correlation id
// and with its closed failure class, also when `fetch` rejected before any response (#3557 review).
async function localSessionOutcome(
  seams: CodingAppSessionPairingSeams | undefined,
  correlationId: string,
): Promise<LocalSessionOutcome> {
  if (seams?.postLocalSession === undefined) return { repaired: false, errorKind: "unavailable" };
  try {
    const confirmed = isActiveSession(await seams.postLocalSession(correlationId));
    if (confirmed) markAppSessionChanged();
    return { repaired: true, confirmed };
  } catch (error) {
    const errorKind = bffRequestErrorKind(error);
    // i18n-exempt: body-free diagnostic message for the activity log, never rendered
    reportClientDiagnostic(
      `[keiko] local app session ensure failed: ${clientErrorSummary(error)}`,
      {
        correlationId,
        errorKind,
      },
    );
    return { repaired: false, errorKind };
  } finally {
    publishSessionCheck();
  }
}

export async function ensureLocalCodingAppSession(
  seams: CodingAppSessionPairingSeams | undefined = defaultSeams(),
): Promise<boolean> {
  return (await localSessionOutcome(seams, newClientCorrelationId())).repaired;
}

/** One shared repair attempt: whether it succeeded, and the id its local-session request carried. */
export interface LocalCodingAppSessionRepair {
  readonly repaired: boolean;
  /** The server confirmed a live session after the request; `repaired` is only its acknowledgement. */
  readonly confirmed?: boolean | undefined;
  readonly correlationId: string;
  // The closed class of the failed local-session request, when the repair failed.
  readonly errorKind?: ActivityLogErrorKind | undefined;
}

let localSessionRepair: Promise<LocalCodingAppSessionRepair> | undefined;

/**
 * Confirms the current app session once for concurrent denied surfaces (ADR-0141 D5). An invalid
 * session stays unpaired; surfaces join the one attempt in flight instead of each posting its own, and
 * the next denial after it settled starts a fresh one. Every joiner learns the repair request's
 * correlation id, so its own evidence can name the repair it waited for. Cancelling a joiner
 * stops only its wait; the bounded shared request remains available to other consumers.
 */
export function repairLocalCodingAppSessionWithEvidence(
  signal?: AbortSignal,
): Promise<LocalCodingAppSessionRepair> {
  if (signal?.aborted === true) return Promise.reject(signal.reason);
  if (localSessionRepair === undefined) {
    const correlationId = newClientCorrelationId();
    localSessionRepair = localSessionOutcome(defaultSeams(), correlationId)
      .then((outcome): LocalCodingAppSessionRepair =>
        outcome.repaired
          ? { repaired: true, confirmed: outcome.confirmed, correlationId }
          : { repaired: false, correlationId, errorKind: outcome.errorKind },
      )
      .finally(() => {
        localSessionRepair = undefined;
      });
  }
  return waitForSharedSessionWork(localSessionRepair, signal);
}

/** {@link repairLocalCodingAppSessionWithEvidence}, for callers that need only the verdict. */
export async function repairLocalCodingAppSession(): Promise<boolean> {
  return (await repairLocalCodingAppSessionWithEvidence()).repaired;
}

/** A stream's session repair: whether its local-session request was acknowledged, and its id. */
export interface StreamSessionRepair {
  readonly acknowledged: boolean;
  readonly repairCorrelationId: string;
}

// An EventSource exposes no request id, so a stream's repair is reported under its failure streak,
// the id its error diagnostics carry too (#3557 review).
function reportStreamSessionRepair(
  stream: ClientSessionRepairStream,
  streakCorrelationId: string,
  report: Omit<ClientDiagnosticSessionRepairReport, "stream">,
): void {
  // i18n-exempt: body-free diagnostic message for the activity log, never rendered
  reportClientDiagnostic(`[keiko] ${stream} stream session repair: ${report.outcome}`, {
    correlationId: streakCorrelationId,
    sessionRepairReport: { ...report, stream },
  });
}

/**
 * {@link repairLocalCodingAppSessionWithEvidence} for a stream whose reconnects a restarted BFF
 * denies (#3557 review). Every attempt is reported at once: a failed repair with its closed failure
 * class, an acknowledged one as `repair-acknowledged`. An acknowledgement is not yet a recovery (the
 * cookie confirmation alone does not prove the protected stream recovered), so only the stream's next successful
 * open reports that ({@link reportStreamSessionRecovered}).
 */
export async function repairLocalCodingAppSessionForStream(
  stream: ClientSessionRepairStream,
  streakCorrelationId: string,
): Promise<StreamSessionRepair> {
  const repair = await repairLocalCodingAppSessionWithEvidence();
  reportStreamSessionRepair(
    stream,
    streakCorrelationId,
    repair.repaired
      ? { outcome: "repair-acknowledged", repairCorrelationId: repair.correlationId }
      : {
          outcome: "repair-failed",
          repairCorrelationId: repair.correlationId,
          errorKind: repair.errorKind,
        },
  );
  return { acknowledged: repair.repaired, repairCorrelationId: repair.correlationId };
}

/** A stream opened again after an acknowledged repair in its failure streak: it recovered. */
export function reportStreamSessionRecovered(
  stream: ClientSessionRepairStream,
  streakCorrelationId: string,
  repairCorrelationId: string,
): void {
  reportStreamSessionRepair(stream, streakCorrelationId, {
    outcome: "stream-repaired",
    repairCorrelationId,
  });
}

async function bootCodingAppSession(): Promise<boolean> {
  const redeemed = await redeemCodingAppSessionPairingFragment();
  const ensured = await ensureLocalCodingAppSession();
  return redeemed || ensured;
}

let bootRedemption: Promise<boolean> | undefined;

/**
 * Desktop-boot entry: runs the app-session bootstrap exactly once per page load (StrictMode's
 * second invocation joins the same promise) and remembers it so data surfaces can order behind it.
 */
export function redeemCodingAppSessionPairingOnBoot(): Promise<boolean> {
  if (bootRedemption === undefined) {
    bootRedemption = bootCodingAppSession();
    trackAppSessionBoot(bootRedemption);
    void loadSessionReadRecovery();
  }
  return bootRedemption;
}

/**
 * Starts the shared boot pairing attempt when a child read effect reaches this before the desktop
 * parent's effect, then resolves once that same attempt has settled. Protected data surfaces await
 * this before their first read so a freshly opened window cannot race its own bootstrap into a stale
 * `unpaired` state; no timers, retries, or second session state are involved.
 */
export function codingAppSessionPairingSettled(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted === true) return Promise.reject(signal.reason);
  return waitForSharedSessionWork(redeemCodingAppSessionPairingOnBoot(), signal);
}

// F65: a pairing can arrive without a page load (the launcher link opened in the tab that already
// shows the app, after a lane restart dropped its session), long after the boot attempt every
// protected read orders behind. Each such redemption that posted an attestation is counted here,
// and every read that depends on the session re-runs on the count, the app-session channel
// included. The boot redemption is not counted: every read already waits for it.
let navigationRedemptions = 0;
const redemptionListeners = new Set<() => void>();
// U-22: a restarted Keiko drops the app session while this window stays open, and a channel read
// answered with the constant `{ session: "unpaired" }` projection is the only signal the window
// gets. The first such read since the last session change is counted, so the one owner of the
// window's pairing state re-confirms it through its own read (a report alone is never trusted);
// later reads add nothing until a pairing or re-inspection resets the flag.
let unpairedObservations = 0;
let unpairedReported = false;
const unpairedListeners = new Set<() => void>();

/** A session-channel read answered `{ session: "unpaired" }`: ask for one pairing confirmation. */
export function reportCodingAppSessionUnpairedRead(): void {
  if (unpairedReported) return;
  unpairedReported = true;
  unpairedObservations += 1;
  for (const listener of unpairedListeners) listener();
}

/** The confirmation found the session paired: a later unpaired read is news again, not a repeat. */
export function settleCodingAppSessionUnpairedReport(): void {
  unpairedReported = false;
}

/** How many unpaired channel reads asked for a confirmation; the pairing state re-runs on it. */
export function useCodingAppSessionUnpairedObservations(): number {
  return useSyncExternalStore(
    (listener): (() => void) => {
      unpairedListeners.add(listener);
      return (): void => {
        unpairedListeners.delete(listener);
      };
    },
    () => unpairedObservations,
    () => 0,
  );
}
let sessionChecks = 0;
const sessionCheckListeners = new Set<() => void>();

function publishSessionCheck(): void {
  sessionChecks += 1;
  for (const listener of sessionCheckListeners) listener();
}

/** A repair acknowledgement prompts a fresh inspection; it never establishes authentication. */
export function useCodingAppSessionChecks(): number {
  return useSyncExternalStore(
    (listener): (() => void) => {
      sessionCheckListeners.add(listener);
      return (): void => {
        sessionCheckListeners.delete(listener);
      };
    },
    () => sessionChecks,
    () => 0,
  );
}

export function subscribeToAppSessionRedemptions(listener: () => void): () => void {
  redemptionListeners.add(listener);
  return (): void => {
    redemptionListeners.delete(listener);
  };
}

function redemptionCount(): number {
  return navigationRedemptions;
}

function publishSessionRefresh(): void {
  navigationRedemptions += 1;
  unpairedReported = false;
  for (const listener of redemptionListeners) listener();
}

// A new session, not a re-inspection of the current one: what this window was refused under the
// previous session (often a previous Keiko process) no longer describes the present.
let establishedSessions = 0;
const establishedListeners = new Set<() => void>();

function publishSessionEstablished(): void {
  establishedSessions += 1;
  markAppSessionAnnounced();
  for (const listener of establishedListeners) listener();
  publishSessionRefresh();
}

/** How many new app sessions this window received after boot; a re-inspection is not counted. */
export function useCodingAppSessionEstablishments(): number {
  return useSyncExternalStore(
    (listener): (() => void) => {
      establishedListeners.add(listener);
      return (): void => {
        establishedListeners.delete(listener);
      };
    },
    () => establishedSessions,
    () => 0,
  );
}

/**
 * Notify readers that the browser session changed without a page load; it re-inspects only. The
 * change may be a loss, so it proves no session ({@link notifyCodingAppSessionActive} does).
 */
export function notifyCodingAppSessionChanged(): void {
  publishSessionRefresh();
}

/** Notify readers that the server named this browser's session live. */
export function notifyCodingAppSessionActive(): void {
  markAppSessionAnnounced();
  publishSessionRefresh();
}

/**
 * The same, from an owner that finds a session active and could not rely on it at `missingAt`
 * (`performance.now()`): when it was told since then, a second telling would make all windows read
 * again and hold back their controls.
 */
export function notifyCodingAppSessionActiveSince(missingAt: number): void {
  if (appSessionAnnouncedAt() <= missingAt) notifyCodingAppSessionActive();
}

/** Notify readers that this window received a NEW app session; a refusal given before it is stale. */
export function notifyCodingAppSessionEstablished(): void {
  publishSessionEstablished();
}

/**
 * A run control refused with the existence-concealing not-found result (ADR-0141 D6) may mean the
 * app session was revoked. Every session-dependent read runs again so the honest pairing state
 * surfaces (#2478); it only inspects and never establishes authentication.
 */
export function requestCodingAppSessionReinspection(): void {
  publishSessionRefresh();
}

/** How many pairings or local restores this window completed after boot; session reads re-run on it. */
export function useCodingAppSessionRedemptions(): number {
  return useSyncExternalStore(subscribeToAppSessionRedemptions, redemptionCount, () => 0);
}

/**
 * Redeems a pairing fragment that arrived by same-document navigation (`hashchange`). It waits for
 * a boot attempt already under way and never starts one, because a fragment present at boot
 * belongs to that attempt; an attestation it posts re-runs every read that depends on the session.
 */
export async function redeemCodingAppSessionPairingNavigation(
  seams: CodingAppSessionPairingSeams | undefined = defaultSeams(),
): Promise<boolean> {
  await bootRedemption;
  if (!(await redeemCodingAppSessionPairingFragment(seams))) return false;
  await ensureLocalCodingAppSession(seams);
  publishSessionEstablished();
  return true;
}
