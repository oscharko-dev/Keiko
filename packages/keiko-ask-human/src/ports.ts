// The ports a composition binds (ADR-0188 D1). The owner holds no state of its own between calls:
// every decision reads the store, so an owner in another process over the same store answers
// exactly like the serving one (ADR-0188 D4, "no process affinity").

import type {
  AskHumanAnswer,
  AskHumanAsker,
  AskHumanKind,
  AskHumanMaterial,
  AskHumanPresentedRequest,
  AskHumanSurface,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type {
  ActivityLogEventEnvelope,
  RegisteredActivityLogEvent,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

/** One run of one surface. What a run is comes from the caller (a Chat turn, a Coding run, …). */
export interface AskHumanRunKey {
  readonly surface: AskHumanSurface;
  readonly runId: string;
}

export type AskHumanRunState = "active" | "stopped_asking" | "ended";

export interface AskHumanRunRecord extends AskHumanRunKey {
  /** Compare-and-set version; a new run starts at 1. */
  readonly revision: number;
  readonly state: AskHumanRunState;
  /** Requests created in this run; never counts refused, repeated or duplicate calls. */
  readonly requestCount: number;
  readonly openRequestId?: string;
}

export type AskHumanSettlement =
  | { readonly outcome: "answered"; readonly answer: AskHumanAnswer; readonly settledAt: number }
  | {
      readonly outcome: "declined";
      readonly reason: "person_declined" | "stopped_asking";
      readonly settledAt: number;
    }
  | { readonly outcome: "dismissed"; readonly settledAt: number }
  | { readonly outcome: "run_ended"; readonly settledAt: number };

/**
 * A request as plain, serializable data: pending is stored data, never a held connection. The
 * model-written texts (question, why and reference) are stored after the credential floor.
 */
export interface AskHumanRequestRecord extends AskHumanRunKey {
  readonly requestId: string;
  readonly revision: number;
  readonly kind: AskHumanKind;
  readonly question: string;
  readonly why: string;
  readonly reference?: string;
  readonly asker?: AskHumanAsker;
  /** SHA-256 hex over kind, question and reference as the model sent them (normalized). */
  readonly repeatDigest: string;
  readonly createdAt: number;
  readonly correlationId: string;
  readonly parentCorrelationId?: string;
  /** `pending` until a human channel accepted it; a failed `present` is retried. */
  readonly presentation: "pending" | "shown";
  readonly settlement?: AskHumanSettlement;
  /** Set once by the call that hands the settled result over: one `resume` or a repeated question. */
  readonly resumeClaimed: boolean;
}

/** One request write inside a commit; `expectedRevision` is absent for a new request. */
export interface AskHumanRequestWrite {
  readonly expectedRevision?: number;
  readonly next: AskHumanRequestRecord;
}

/**
 * One atomic change. It commits only when the run and every written request still have the
 * expected revisions (absent = must not exist yet); otherwise nothing is written. A store may hold
 * the owner's write rules as constraints: a commit that creates a request also writes its run with
 * that request open, a run has at most one unsettled request, a commit that settles a request also
 * writes its run without that request open, and a new run or request starts at revision 1 and every
 * write moves it by one. A store reports a revision conflict before it applies any of these rules,
 * because a write that conflicts may break them.
 */
export interface AskHumanCommit {
  readonly run?: { readonly expectedRevision?: number; readonly next: AskHumanRunRecord };
  readonly requests: readonly AskHumanRequestWrite[];
}

export interface AskHumanStore {
  readonly readRun: (key: AskHumanRunKey) => Promise<AskHumanRunRecord | undefined>;
  readonly readRequest: (requestId: string) => Promise<AskHumanRequestRecord | undefined>;
  /** The latest settled request of the run with this repeat digest. */
  readonly findSettled: (
    key: AskHumanRunKey,
    repeatDigest: string,
  ) => Promise<AskHumanRequestRecord | undefined>;
  /** Every unsettled request of one surface, oldest (first created) first. */
  readonly listOpen: (surface: AskHumanSurface) => Promise<readonly AskHumanRequestRecord[]>;
  readonly commit: (change: AskHumanCommit) => Promise<"committed" | "conflict">;
  /** A composition can revalidate its channel or run authority inside a request transaction. */
  readonly commitAuthorized?: (
    change: AskHumanCommit,
  ) => Promise<"committed" | "conflict" | "authority_lost">;
}

/**
 * Why a request's cards go away: the run ended, the person stopped asking, or the request was
 * settled (answered, declined or dismissed from any process or window, also from this very card).
 * A card taken away again later (after a late `present`, or a stale card that is used) carries the
 * reason its request was settled with.
 */
export type AskHumanWithdrawReason = "run_ended" | "stopped_asking" | "settled";

/**
 * Shows a request to the person. Both calls are idempotent by `requestId` and must not depend on
 * the process that called `ask`; the person's answer comes back through `respond`. `present`
 * resolves once the card is delivered, never when the person answers: a channel that waited for the
 * answer would keep `ask` from ever returning `pending`. `withdraw` resolves once the card is gone.
 */
export interface HumanChannel {
  readonly present: (request: AskHumanPresentedRequest) => Promise<void>;
  readonly withdraw: (requestId: string, reason: AskHumanWithdrawReason) => Promise<void>;
}

/** The Activity Log port. A `ServerLogSink` is assignable to it without an adapter. */
export interface AskHumanLogSink {
  readonly write: (event: RegisteredActivityLogEvent & ActivityLogEventEnvelope) => void;
}

/** Optional: keeps supplied material when the person asks for it (a Knowledge Pod in Keiko). */
export interface MaterialSink {
  readonly save: (
    material: readonly AskHumanMaterial[],
    request: { readonly requestId: string } & AskHumanRunKey,
  ) => Promise<void>;
}

export interface AskHumanClock {
  /** Milliseconds since the epoch. */
  readonly now: () => number;
}

/** Request ids must be unguessable: `resume` and `respond` accept any caller holding one. */
export interface AskHumanIds {
  readonly requestId: () => string;
  readonly materialId: () => string;
}
