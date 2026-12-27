import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { randomUUID } from "node:crypto";
import { captureCatalogJson } from "@oscharko-dev/keiko-tool-catalog";
import {
  TOOL_CATALOG_LIMITS,
  type CatalogJsonObject,
  type ToolDescriptor,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpMutationInvocation,
  ManagedMcpReadCapture,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { UiStore } from "../store/types.js";
import type { CodingNativeToolTranscript } from "../store/codingHistory.js";
import type {
  ChatToolMutationRecord,
  ChatToolMutationPreparation,
  ChatToolMutationStore,
} from "../store/chatToolMutationTypes.js";
import { journalConflict } from "../store/chatToolMutationState.js";
import type { CodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import { CodingRuntimeHistory } from "./codingRuntimeHistory.js";
import { codingJiraResultCapture, codingJiraReadResultCapture } from "./codingJiraResultCapture.js";
import {
  chatToolExchangeReservation,
  chatToolTranscriptAdmits,
} from "../store/chatToolTranscript.js";
import { CHAT_TOOL_TURN_BUDGET } from "../chat-tool-turn-budget.js";

function admittedReadCapture(request: {
  readonly localProvider: unknown;
  readonly signal: AbortSignal;
}): boolean {
  return request.localProvider === "jira" && !request.signal.aborted;
}

export interface NativeMcpCallIdentity {
  readonly runId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly callId: string;
  readonly mcpActionDigest?: string | undefined;
}
export interface NativeMcpMutationSource {
  readonly serverName: string;
  readonly toolName: string;
  readonly configurationDigest: string;
}
export interface NativeMcpMutationJournal {
  readonly bindTurn: (runId: string, nativeMessageId: string, text: string) => void;
  /** Share the bound transcript and capacity owner; reads never prepare an effect record. */
  readonly beginReadCapture: (input: {
    readonly runId: string;
    readonly toolName: string;
    readonly argumentsValue: CatalogJsonObject;
    readonly signal: AbortSignal;
    readonly localProvider: "jira";
  }) => ManagedMcpReadCapture | undefined;
  readonly prepare: (
    input: NativeMcpCallIdentity & NativeMcpMutationSource & { readonly argumentsValue: unknown },
  ) => ChatToolMutationPreparation;
  readonly begin: (
    input: NativeMcpMutationSource & {
      readonly runId: string;
      readonly sessionId: string | undefined;
      readonly argumentsValue: CatalogJsonObject;
      readonly localProvider?: "jira" | "github";
      readonly beforeEffect: (identity: NativeMcpCallIdentity) => boolean;
    },
  ) => ManagedMcpMutationInvocation | undefined;
  /** Only the existing committed producer-history observer calls this, after Code Mode finishes. */
  readonly observeCompletion: (
    identity: Pick<NativeMcpCallIdentity, "runId" | "messageId" | "callId">,
    success: boolean,
  ) => "ignored" | "confirmed" | "uncertain";
  readonly unsettled: (runId: string) => boolean;
  readonly settleUnconfirmed: (runId: string) => void;
}

export function nativeMcpInvocationId(
  identity: NativeMcpCallIdentity & NativeMcpMutationSource & { readonly argumentsValue: unknown },
): string {
  return `mcp-${sha256Hex(
    canonicalise([
      identity.runId,
      identity.sessionId,
      identity.messageId,
      identity.callId,
      identity.serverName,
      identity.toolName,
      sha256Hex(canonicalise(capturedArguments(identity.argumentsValue))),
    ]),
  )}`;
}

function capturedArguments(value: unknown): CatalogJsonObject {
  const captured = captureCatalogJson(value, TOOL_CATALOG_LIMITS.maxArgumentBytes);
  if (captured === null || typeof captured !== "object" || Array.isArray(captured))
    throw journalConflict();
  return captured as CatalogJsonObject;
}

function retainUnconfirmed(journal: ChatToolMutationStore, invocationId: string): void {
  const current = journal.find(invocationId);
  if (current === undefined || current.phase === "settled") return;
  const observed = current.sourceKind === "configured-mcp" && current.protocolOutcome === "success";
  journal.settle(invocationId, observed ? "succeeded-unconfirmed" : "unknown");
}

/**
 * The call failed before its frame passed the dispatch gate, so it caused no remote effect. Only a
 * record that never became dispatched may say so; anything else stays unconfirmed.
 */
function releaseUndispatched(journal: ChatToolMutationStore, invocationId: string): void {
  const current = journal.find(invocationId);
  if (current === undefined || current.phase === "settled") return;
  if (current.phase === "prepared") journal.settle(invocationId, "not-dispatched");
  else retainUnconfirmed(journal, invocationId);
}

/** Jira refused the dispatched write with its error document: it is settled as rejected. */
function settleRejected(journal: ChatToolMutationStore, invocationId: string): void {
  const current = journal.find(invocationId);
  if (current === undefined || current.phase === "settled") return;
  journal.settle(invocationId, "rejected", undefined, { jiraErrorDocument: true });
}

type Settlements = Pick<
  ManagedMcpMutationInvocation,
  "release" | "reject" | "acknowledge" | "fail"
>;

/** How one permitted write ends; each ending but an acknowledged one frees the result reservation. */
function settlements(
  journal: ChatToolMutationStore,
  invocationId: string,
  releaseReservation: (() => void) | undefined,
): Settlements {
  const then = (settle: () => void) => (): void => {
    try {
      settle();
    } finally {
      releaseReservation?.();
    }
  };
  return {
    release: then(() => {
      releaseUndispatched(journal, invocationId);
    }),
    reject: then(() => {
      settleRejected(journal, invocationId);
    }),
    acknowledge: (): void => {
      journal.acknowledgeMcp(invocationId, true);
    },
    fail: then(() => {
      retainUnconfirmed(journal, invocationId);
    }),
  };
}

interface NativeMcpJournalInput {
  readonly store: UiStore;
  readonly snapshots: Pick<CodingRuntimeSnapshotStore, "get">;
  readonly log?: ServerLogSink | undefined;
}

class NativeMutationJournal implements NativeMcpMutationJournal {
  readonly #resultReservations = new Map<
    string,
    { readonly messageId: string; readonly bytes: number }
  >();
  readonly #journal: ChatToolMutationStore;
  readonly #history: NonNullable<UiStore["codingHistory"]>;
  readonly #historyOwner: CodingRuntimeHistory;
  readonly #preparedNative: NonNullable<ChatToolMutationStore["preparedNative"]>;
  readonly #unsettledNative: NonNullable<ChatToolMutationStore["unsettledNative"]>;
  constructor(private readonly input: NativeMcpJournalInput) {
    const journal = input.store.chatToolMutations;
    const history = input.store.codingHistory;
    if (
      journal?.preparedNative === undefined ||
      journal.unsettledNative === undefined ||
      history === undefined
    )
      throw journalConflict();
    this.#journal = journal;
    this.#history = history;
    this.#preparedNative = journal.preparedNative.bind(journal);
    this.#unsettledNative = journal.unsettledNative.bind(journal);
    this.#historyOwner = new CodingRuntimeHistory(input.store, () => undefined, input.log);
  }
  bindTurn(runId: string, nativeMessageId: string, text: string): void {
    this.#historyOwner.bindNativeTurn(runId, nativeMessageId, text);
  }
  beginReadCapture(
    request: Parameters<NativeMcpMutationJournal["beginReadCapture"]>[0],
  ): ManagedMcpReadCapture | undefined {
    if (!admittedReadCapture(request)) return undefined;
    const turn = this.#history.nativeTurn(request.runId);
    if (turn === undefined || this.input.snapshots.get(request.runId) === undefined)
      return undefined;
    const args = capturedArguments(request.argumentsValue);
    const invocationId = `mcp-read-${randomUUID()}`;
    const transcript = this.#history.nativeToolTranscript(request.runId, turn);
    const capture = codingJiraReadResultCapture({
      ...request,
      invocationId,
      argumentsValue: args,
      capture: transcript.capture,
      reserve: (descriptor, alias) =>
        this.reserveResult({
          messageId: turn.userMessageId,
          invocationId,
          args,
          descriptor,
          alias,
          transcript,
        }),
    });
    return {
      invocationId,
      retainProviderResult: capture.retainProviderResult,
      retainLocalFailure: capture.retainLocalFailure,
      retainRelayFailure: capture.retainRelayFailure,
      release: capture.releaseReservation,
    };
  }
  prepare(
    request: Parameters<NativeMcpMutationJournal["prepare"]>[0],
  ): ChatToolMutationPreparation {
    const turn = this.#history.nativeTurn(request.runId);
    const snapshot = this.input.snapshots.get(request.runId);
    if (turn === undefined || snapshot === undefined) throw journalConflict();
    const argumentsDigest = sha256Hex(canonicalise(capturedArguments(request.argumentsValue)));
    const invocationId = nativeMcpInvocationId(request);
    return this.#journal.prepare({
      invocationId,
      ...turn,
      actorId: snapshot.operatorDigest,
      authorityDigest: snapshot.authorityDigest,
      actionDigest: sha256Hex(
        canonicalise([
          invocationId,
          request.configurationDigest,
          request.serverName,
          request.toolName,
          argumentsDigest,
        ]),
      ),
      correlationId: request.runId,
      sourceKind: "configured-mcp",
      podId: null,
      bindingGeneration: null,
      credentialGeneration: null,
      operation: "mcp.call",
      configurationDigest: request.configurationDigest,
      serverName: request.serverName,
      toolName: request.toolName,
      consumer: {
        kind: "coding",
        runId: request.runId,
        sessionId: request.sessionId,
        messageId: request.messageId,
        callId: request.callId,
        argumentsDigest,
        mcpActionDigest: request.mcpActionDigest,
      },
    });
  }
  private preparedRecord(
    request: Parameters<NativeMcpMutationJournal["begin"]>[0],
  ): ChatToolMutationRecord | undefined {
    if (request.sessionId === undefined) return undefined;
    const turn = this.#history.nativeTurn(request.runId);
    if (turn === undefined) return undefined;
    return this.#preparedNative({
      ...request,
      turnRef: turn.turnRef,
      sessionId: request.sessionId,
      argumentsDigest: sha256Hex(canonicalise(capturedArguments(request.argumentsValue))),
    });
  }

  begin(
    request: Parameters<NativeMcpMutationJournal["begin"]>[0],
  ): ReturnType<NativeMcpMutationJournal["begin"]> {
    const record = this.preparedRecord(request);
    const consumer = record?.consumer;
    if (
      record?.sourceKind !== "configured-mcp" ||
      consumer?.mcpActionDigest === undefined ||
      record.configurationDigest !== request.configurationDigest
    )
      return undefined;
    // Dispatch is recorded at the transport gate, not here: a failure before the frame leaves the
    // process (a stalled listing, descriptor drift, an abort) must stay provably effect-free.
    const resultCapture = this.resultCapture(request, record);
    const releaseReservation = resultCapture?.releaseReservation;
    return {
      invocationId: record.invocationId,
      ...(resultCapture === undefined
        ? {}
        : {
            retainProviderResult: resultCapture.retainProviderResult,
            retainLocalFailure: resultCapture.retainLocalFailure,
          }),
      dispatch: (): boolean =>
        this.#journal.beginDispatch(record.invocationId, () =>
          request.beforeEffect({
            runId: consumer.runId,
            sessionId: consumer.sessionId,
            messageId: consumer.messageId,
            callId: consumer.callId,
            mcpActionDigest: consumer.mcpActionDigest,
          }),
        ),
      ...settlements(this.#journal, record.invocationId, releaseReservation),
    };
  }
  private resultCapture(
    request: Parameters<NativeMcpMutationJournal["begin"]>[0],
    record: ChatToolMutationRecord,
  ): ReturnType<typeof codingJiraResultCapture> {
    if (request.localProvider !== "jira") return undefined;
    const args = capturedArguments(request.argumentsValue);
    try {
      if (record.userMessageId === null) throw journalConflict();
      const transcript = this.#history.nativeToolTranscript(request.runId, {
        chatId: record.chatId,
        userMessageId: record.userMessageId,
        turnRef: record.turnRef,
      });
      return codingJiraResultCapture(
        transcript.capture,
        record,
        args,
        () => this.#journal.find(record.invocationId),
        (messageId, descriptor, alias) =>
          this.reserveResult({
            messageId,
            invocationId: record.invocationId,
            args,
            descriptor,
            alias,
            transcript,
          }),
      );
    } catch (error) {
      releaseUndispatched(this.#journal, record.invocationId);
      throw error;
    }
  }
  private reserveResult(input: {
    readonly messageId: string;
    readonly invocationId: string;
    readonly args: CatalogJsonObject;
    readonly descriptor: ToolDescriptor;
    readonly alias: string;
    readonly transcript: CodingNativeToolTranscript;
  }): () => void {
    const { messageId, invocationId, args, descriptor, alias, transcript } = input;
    if (this.#resultReservations.has(invocationId)) throw journalConflict();
    const occupancy = transcript.occupancy();
    const held = [...this.#resultReservations.values()].filter(
      (value) => value.messageId === messageId,
    );
    const bytes = chatToolExchangeReservation(
      { id: invocationId, name: alias, arguments: args },
      descriptor,
    );
    const heldBytes = held.reduce((sum, value) => sum + value.bytes, 0);
    if (
      occupancy.exchangeCount + held.length >= CHAT_TOOL_TURN_BUDGET.maxToolCalls ||
      !chatToolTranscriptAdmits(occupancy.bytes, heldBytes, bytes)
    )
      throw journalConflict();
    const reservation = { messageId, bytes };
    this.#resultReservations.set(invocationId, reservation);
    return () => {
      if (this.#resultReservations.get(invocationId) === reservation)
        this.#resultReservations.delete(invocationId);
    };
  }
  observeCompletion(
    identity: Parameters<NativeMcpMutationJournal["observeCompletion"]>[0],
    success: boolean,
  ): ReturnType<NativeMcpMutationJournal["observeCompletion"]> {
    const records = this.#unsettledNative(identity.runId).filter(
      (record) =>
        record.consumer?.messageId === identity.messageId &&
        record.consumer.callId === identity.callId,
    );
    if (records.length === 0) return "ignored";
    const confirmed = success && records.every((record) => record.phase === "acknowledged");
    for (const record of records) {
      if (confirmed) this.#journal.settle(record.invocationId, "succeeded");
      else retainUnconfirmed(this.#journal, record.invocationId);
      this.#resultReservations.delete(record.invocationId);
    }
    return confirmed ? "confirmed" : "uncertain";
  }
  settleUnconfirmed(runId: string): void {
    for (const record of this.#unsettledNative(runId)) {
      retainUnconfirmed(this.#journal, record.invocationId);
      this.#resultReservations.delete(record.invocationId);
    }
  }
  unsettled(runId: string): boolean {
    return this.#unsettledNative(runId).length > 0;
  }
}

/** One effect journal; real Coding History rows supply the accepted human-turn identity. */
export function createNativeMcpMutationJournal(
  input: NativeMcpJournalInput,
): NativeMcpMutationJournal {
  return new NativeMutationJournal(input);
}

/** Internal continuations retain the accepted human turn; only a newly bound human message opens it. */
export function bindNativeMcpHumanTurn(
  journal: NativeMcpMutationJournal | undefined,
  run: { readonly runId: string; nativeMutationTurnBound?: boolean | undefined },
  input: { readonly messageId: string; readonly text: string; readonly origin: string | undefined },
): void {
  if (input.origin !== undefined) return;
  run.nativeMutationTurnBound = false;
  if (journal === undefined) return;
  journal.bindTurn(run.runId, input.messageId, input.text);
  run.nativeMutationTurnBound = true;
}
