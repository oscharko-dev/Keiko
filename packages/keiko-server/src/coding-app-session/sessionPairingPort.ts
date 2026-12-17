// Server-private pairing authority seam for the authenticated local app-session channel
// (ADR-0141 D2). Given a launcher-attested pairing request, the port decides whether the request
// proves the trusted local app session. The production implementation (launcherSessionPairingPort.ts)
// binds to a trusted launcher/OS authority; a deterministic fake (sessionPairingPort.testsupport.ts)
// exists only for CI. Absence of a port is an intentional fail-closed production posture: no session
// is issued and every content read stays content-free.
//
// This seam mints read authority, so — exactly like the runtime start-confirmation consumer
// (codingRuntimeStartConfirmation.ts) — production composition must never construct or fall back to
// the fake. The bounds here are the outer envelope the launcher attestation must satisfy before the
// port even evaluates it.

import type { CodingAppSessionPairingAttestation } from "@oscharko-dev/keiko-contracts";

// The attestation WIRE shape, its bounds, and its structural gate were promoted to
// `keiko-contracts` in W1.5 (#2478) so the browser client and the launcher share one definition;
// this module re-exports them under the established server-local names, and the authority seam
// below (port, decision, denial) stays server-private.
export {
  CODING_APP_SESSION_PAIRING_REQUEST_ID_MAX_CHARS as SESSION_PAIRING_REQUEST_ID_MAX_CHARS,
  CODING_APP_SESSION_PAIRING_CLAIM_MAX_CHARS as SESSION_PAIRING_CLAIM_MAX_CHARS,
  CODING_APP_SESSION_PAIRING_PRINCIPAL_LABEL_MAX_CHARS as SESSION_PAIRING_PRINCIPAL_LABEL_MAX_CHARS,
  isWellFormedCodingAppSessionPairingAttestation as isWellFormedSessionPairingAttestation,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";

/** A launcher-minted, single-use, process-bound pairing attestation presented at the pair endpoint. */
export type SessionPairingAttestation = CodingAppSessionPairingAttestation;

/**
 * Why the port denied a pairing, as a closed value. It reaches only the server's own Activity Log
 * (the per-window pairing denial summary); the browser always receives the same content-free
 * answer, so a probe learns nothing from it (#4801).
 */
export const SESSION_PAIRING_DENIAL_REASONS = [
  "malformed",
  "clock-invalid",
  "stale",
  "future-skew",
  "replayed",
  "capacity",
  "claim-mismatch",
] as const;
export type SessionPairingDenialReason = (typeof SESSION_PAIRING_DENIAL_REASONS)[number];

/** The port's decision. A denial carries its closed reason for the server's log only. */
export type SessionPairingDecision =
  | { readonly outcome: "approved"; readonly principalLabel: string }
  | { readonly outcome: "denied"; readonly reason: SessionPairingDenialReason };

/** The bounded principal a launcher-authorized local Keiko app-session represents. */
export const LOCAL_APP_SESSION_PRINCIPAL_LABEL = "local-app-session";

/** The pairing authority seam. Synchronous, in-memory, and fail-closed by default. */
export interface SessionPairingPort {
  readonly attest: (attestation: SessionPairingAttestation) => SessionPairingDecision;
}

const DENIED_DECISIONS: Readonly<Record<SessionPairingDenialReason, SessionPairingDecision>> =
  Object.freeze(
    Object.fromEntries(
      SESSION_PAIRING_DENIAL_REASONS.map((reason) => [
        reason,
        Object.freeze({ outcome: "denied", reason }),
      ]),
    ) as Record<SessionPairingDenialReason, SessionPairingDecision>,
  );

/** The one denied decision per reason, reused everywhere so no call site invents a divergent shape. */
export function sessionPairingDenied(reason: SessionPairingDenialReason): SessionPairingDecision {
  return DENIED_DECISIONS[reason];
}
