// A Chat turn reads its memory once, but a slow gateway may send the turn's prompt many minutes
// later and more than once: every outage retry, correction and tool round is a new provider
// attempt (owner decision 2026-12-12, Keiko keeps waiting). A memory the person forgot or changed
// in between must not ride along on a later attempt, and the turn must not give up because of it
// (#4698 review). So each attempt asks, at its dispatch boundary, which of the turn's memories
// still hold as the version retrieval rendered (`renderedMemoryHolds`, the rule Coding's send
// boundaries use too), and leaves the others out of the memory and profile blocks before the
// attempt is sent. A memory without a rendered version is never sent. The
// answer's disclosure and use receipt follow the same decisions (`memoryResultStillHeld`).

import type {
  ConversationMemoryContextEntryWire,
  ConversationMemoryResultWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ChatMessage } from "@oscharko-dev/keiko-contracts";
import type { MemoryId } from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryRenderedVersion } from "@oscharko-dev/keiko-contracts/memory-workflow-port";
import type { GatewayCallRequest } from "@oscharko-dev/keiko-model-gateway";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { renderMemoryContextEntry } from "@oscharko-dev/keiko-memory-retrieval";
import {
  CONVERSATION_MEMORY_BLOCK_HEADER,
  CONVERSATION_MEMORY_FENCE_END,
  CONVERSATION_MEMORY_FENCE_START,
  CONVERSATION_PROFILE_BLOCK_HEADER,
  CONVERSATION_PROFILE_FENCE_END,
  CONVERSATION_PROFILE_FENCE_START,
  escapeConversationMemoryFenceMarkers,
  standingProfileLine,
} from "./conversation-prompt.js";
import {
  logMemoryAttemptRefused,
  logMemoryLeftOutOfAttempt,
  type MemoryAttemptRefusal,
} from "./memory-enablement-log.js";
import { renderedMemoryHolds } from "./memory-admission.js";
import { UiStoreError } from "./store/errors.js";

type Messages = GatewayCallRequest["messages"];

/** A memory the turn's prompt carries, and the text it carries it as. */
interface CarriedMemory {
  readonly memoryId: MemoryId;
  readonly rendered: string;
}

/** One fenced block of the prompt and how one of its memories is rendered inside it. */
interface MemoryFence {
  readonly opening: string;
  readonly closing: string;
  readonly carried: readonly CarriedMemory[];
  /** The only lines the fence carries before its memories (the retrieval's heading). */
  readonly header: ReadonlySet<string>;
  /** Splits the fence's inner text into its header lines and one text per rendered memory. */
  readonly split: (inner: string) => FenceParts;
}

interface FenceParts {
  readonly header: readonly string[];
  readonly items: readonly string[];
}

/**
 * What the turn's attempts decided about one memory result: each memory's rendered version
 * (undefined when it had none or did not hold when the turn was first protected), and the memories
 * an attempt already left out.
 */
interface TurnMemoryDelivery {
  readonly reads: Map<MemoryId, MemoryRenderedVersion | undefined>;
  readonly leftOut: Set<MemoryId>;
  /** An attempt went out with no memory because Memory was switched off while the turn waited. */
  withdrawn: boolean;
}

const deliveries = new WeakMap<ConversationMemoryResultWire, TurnMemoryDelivery>();

/** One attempt's refresh: the memories gone now and whose log line a refusal goes on. */
interface AttemptRefresh {
  readonly gone: ReadonlySet<MemoryId>;
  readonly correlationId: string | undefined;
}

/**
 * The request with a per-attempt refresh of its memory text, or the request itself when it
 * carries no memory or Keiko has no vault. `memoryOff` is asked first at every attempt: Memory
 * switched off while the turn waited leaves all of the turn's memory out of that attempt, and the
 * answer goes on without it (#4698 review). The refresh composes with any refresh the request
 * already had.
 */
export function withMemoryAttemptRefresh(
  vault: MemoryVaultStore | undefined,
  memory: ConversationMemoryResultWire,
  request: GatewayCallRequest,
  memoryOff: () => boolean = (): boolean => false,
): GatewayCallRequest {
  if (vault === undefined) return request;
  const delivery = deliveryOf(memory);
  const fences = memoryFences(vault, memory, delivery);
  if (fences.length === 0) return request;
  const previous = request.refreshAttemptMessages;
  const correlationId = request.logContext?.correlationId;
  return {
    ...request,
    refreshAttemptMessages: (messages): Messages => {
      const current = previous === undefined ? messages : previous(messages);
      if (memoryOff()) delivery.withdrawn = true;
      return refreshedMessages(vault, fences, delivery, current, correlationId);
    },
  };
}

function deliveryOf(memory: ConversationMemoryResultWire): TurnMemoryDelivery {
  const known = deliveries.get(memory);
  if (known !== undefined) return known;
  const delivery: TurnMemoryDelivery = { reads: new Map(), leftOut: new Set(), withdrawn: false };
  deliveries.set(memory, delivery);
  return delivery;
}

function memoryFences(
  vault: MemoryVaultStore,
  memory: ConversationMemoryResultWire,
  delivery: TurnMemoryDelivery,
): readonly MemoryFence[] {
  const fences: MemoryFence[] = [];
  const recalled = memory.context.memories.map((entry) =>
    carriedAs(vault, delivery, entry, renderedEntry(entry)),
  );
  const heading = groupedLines(memory.context.text, isEarlierValueLine).header;
  if (recalled.length > 0) fences.push(recalledFence(recalled, heading));
  const profile = (memory.context.profile?.entries ?? []).flatMap((entry) => {
    const line = standingProfileLine(entry.text);
    return line === undefined ? [] : [carriedAs(vault, delivery, entry, line)];
  });
  if (profile.length > 0) fences.push(profileFence(profile));
  return fences;
}

function renderedEntry(entry: ConversationMemoryContextEntryWire): string {
  return escapeConversationMemoryFenceMarkers(renderMemoryContextEntry(entry));
}

// The first protection of a memory result checks each memory against the version it was rendered
// from, nearest to its retrieval; a later protection of the same result (a context-window retry)
// keeps that first decision.
function carriedAs(
  vault: MemoryVaultStore,
  delivery: TurnMemoryDelivery,
  entry: RenderedMemory,
  rendered: string,
): CarriedMemory {
  const id = entry.memoryId as MemoryId;
  if (!delivery.reads.has(id)) delivery.reads.set(id, heldVersion(vault, entry, Date.now()));
  return { memoryId: id, rendered };
}

/** A recalled entry or a profile line, with the version retrieval rendered it from. */
interface RenderedMemory {
  readonly memoryId: string;
  readonly version?: MemoryRenderedVersion | undefined;
}

function heldVersion(
  vault: MemoryVaultStore,
  entry: RenderedMemory,
  nowMs: number,
): MemoryRenderedVersion | undefined {
  const { version } = entry;
  if (version === undefined) return undefined;
  return renderedMemoryHolds(vault, undefined, entry.memoryId as MemoryId, version, nowMs)
    ? version
    : undefined;
}

function stillHeld(
  vault: MemoryVaultStore,
  delivery: TurnMemoryDelivery,
  memoryId: MemoryId,
  nowMs: number,
): boolean {
  if (delivery.withdrawn || delivery.leftOut.has(memoryId)) return false;
  const version = delivery.reads.get(memoryId);
  return version !== undefined && renderedMemoryHolds(vault, undefined, memoryId, version, nowMs);
}

function recalledFence(
  carriedMemories: readonly CarriedMemory[],
  heading: readonly string[],
): MemoryFence {
  return {
    opening: `${CONVERSATION_MEMORY_BLOCK_HEADER}\n${CONVERSATION_MEMORY_FENCE_START}\n`,
    closing: `\n${CONVERSATION_MEMORY_FENCE_END}`,
    carried: carriedMemories,
    header: new Set(heading.map((line) => escapeConversationMemoryFenceMarkers(line))),
    split: (inner) => groupedLines(inner, isEarlierValueLine),
  };
}

// An entry is its `- (reason) excerpt` line and the indented lines of the values it replaced.
function isEarlierValueLine(line: string): boolean {
  return line.startsWith("  - ");
}

function profileFence(carriedMemories: readonly CarriedMemory[]): MemoryFence {
  return {
    opening: `${CONVERSATION_PROFILE_BLOCK_HEADER}\n${CONVERSATION_PROFILE_FENCE_START}\n`,
    closing: `\n${CONVERSATION_PROFILE_FENCE_END}`,
    carried: carriedMemories,
    header: new Set(),
    split: (inner) => groupedLines(inner, () => false),
  };
}

function groupedLines(inner: string, continues: (line: string) => boolean): FenceParts {
  const header: string[] = [];
  const items: string[] = [];
  for (const line of inner.split("\n")) {
    const last = items.length - 1;
    if (line.startsWith("- ")) items.push(line);
    else if (last >= 0 && continues(line)) items[last] = `${items[last] ?? ""}\n${line}`;
    else if (last < 0) header.push(line);
    else items.push(line);
  }
  return { header, items };
}

function refreshedMessages(
  vault: MemoryVaultStore,
  fences: readonly MemoryFence[],
  delivery: TurnMemoryDelivery,
  messages: Messages,
  correlationId: string | undefined,
): Messages {
  const nowMs = Date.now();
  const gone = new Set(
    fences.flatMap((fence) =>
      fence.carried
        .filter(({ memoryId }) => !stillHeld(vault, delivery, memoryId, nowMs))
        .map(({ memoryId }) => memoryId),
    ),
  );
  if (gone.size === 0) return messages;
  const attempt: AttemptRefresh = { gone, correlationId };
  const refresh = (content: string): string =>
    fences.reduce((text, fence) => withoutGoneMemories(text, fence, attempt), content);
  const refreshed = messages.map((message) => refreshedMessage(message, refresh));
  assertGoneTextLeft(refreshed, fences, attempt);
  for (const memoryId of gone) delivery.leftOut.add(memoryId);
  logMemoryLeftOutOfAttempt(gone.size, correlationId);
  return refreshed;
}

function refreshedMessage(message: ChatMessage, refresh: (content: string) => string): ChatMessage {
  const content = refresh(message.content);
  const parts = message.contentParts?.map((part) =>
    part.type === "text" ? { ...part, text: refresh(part.text) } : part,
  );
  return {
    ...message,
    content,
    ...(parts === undefined ? {} : { contentParts: parts }),
  };
}

/**
 * The text with the gone memories left out of this fence. The fence is the one occurrence of its
 * opening whose inner text is exactly this turn's rendered memories, so an opening quoted in the
 * person's message or a document is never mistaken for it. A fence that keeps no memory leaves the
 * text whole, with the blank line that separated it. When no occurrence, or more than one, reads
 * as this turn's fence, the attempt fails closed.
 */
function withoutGoneMemories(text: string, fence: MemoryFence, attempt: AttemptRefresh): string {
  const located = locatedFences(text, fence);
  if (located.length === 0) {
    if (text.includes(fence.opening)) throw refused("unknown-fence", attempt);
    return text;
  }
  const only = located[0];
  if (located.length > 1 || only === undefined) throw refused("ambiguous-fence", attempt);
  const kept = only.parts.items.filter((item) => keptText(fence, attempt.gone).has(item));
  const after = text.slice(only.end + fence.closing.length);
  if (kept.length === 0) {
    const before = withoutTrailingBlankLine(text.slice(0, only.start));
    return `${before}${before.length === 0 && after.startsWith("\n\n") ? after.slice(2) : after}`;
  }
  const inner = [...only.parts.header, ...kept].join("\n");
  return `${text.slice(0, only.innerStart)}${inner}${text.slice(only.end)}`;
}

interface LocatedFence {
  readonly start: number;
  readonly innerStart: number;
  readonly end: number;
  readonly parts: FenceParts;
}

// Every occurrence of the fence that holds only the turn's heading and memories it rendered.
function locatedFences(text: string, fence: MemoryFence): readonly LocatedFence[] {
  const rendered = new Set(fence.carried.map(({ rendered: item }) => item));
  const located: LocatedFence[] = [];
  for (let start = text.indexOf(fence.opening); start >= 0;) {
    const innerStart = start + fence.opening.length;
    const end = text.indexOf(fence.closing, innerStart);
    if (end >= 0) {
      const parts = fence.split(text.slice(innerStart, end));
      const ours =
        parts.header.every((line) => fence.header.has(line)) &&
        parts.items.every((item) => rendered.has(item));
      if (ours) located.push({ start, innerStart, end, parts });
    }
    start = text.indexOf(fence.opening, start + 1);
  }
  return located;
}

// Texts of memories that still hold. A gone memory rendered exactly like one that holds is the
// same text, so it may stay.
function keptText(fence: MemoryFence, gone: ReadonlySet<MemoryId>): ReadonlySet<string> {
  return new Set(
    fence.carried.filter(({ memoryId }) => !gone.has(memoryId)).map(({ rendered }) => rendered),
  );
}

// A gone memory's text that still stands anywhere in the attempt reached the prompt some other
// way than its fence: the attempt is not sent.
function assertGoneTextLeft(
  messages: Messages,
  fences: readonly MemoryFence[],
  attempt: AttemptRefresh,
): void {
  const texts = messages.flatMap((message) => [
    message.content,
    ...(message.contentParts ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])),
  ]);
  for (const fence of fences) {
    const kept = keptText(fence, attempt.gone);
    const left = fence.carried.some(
      ({ memoryId, rendered }) =>
        attempt.gone.has(memoryId) &&
        !kept.has(rendered) &&
        texts.some((text) => text.includes(rendered)),
    );
    if (left) throw refused("gone-text-remains", attempt);
  }
}

function withoutTrailingBlankLine(text: string): string {
  return text.endsWith("\n\n") ? text.slice(0, -2) : text;
}

function refused(reason: MemoryAttemptRefusal, attempt: AttemptRefresh): UiStoreError {
  logMemoryAttemptRefused(reason, attempt.gone.size, attempt.correlationId);
  return new UiStoreError(
    "INVALID_REQUEST",
    "A memory changed while the answer waited, and Keiko could not leave it out safely.",
    409,
  );
}

/**
 * The turn's memory result as its attempts actually sent it (#4698 review): without the memories
 * an attempt left out, or that no longer held when the turn's request was protected. A memory
 * changed after the last attempt went out was still sent, so it stays: the answer's disclosure
 * and use receipt say what the model received, never more and never less. A result no attempt
 * refreshed is judged as it reads now.
 */
export function memoryResultStillHeld(
  vault: MemoryVaultStore | undefined,
  memory: ConversationMemoryResultWire,
): ConversationMemoryResultWire {
  if (vault === undefined) return memory;
  const delivery = deliveries.get(memory);
  const nowMs = Date.now();
  const holds = (entry: RenderedMemory): boolean =>
    delivery === undefined
      ? heldVersion(vault, entry, nowMs) !== undefined
      : sentByAttempts(delivery, entry.memoryId as MemoryId);
  const { context } = memory;
  const memories = context.memories.filter(holds);
  const profile = context.profile;
  const profileEntries = profile?.entries.filter(holds) ?? [];
  const sameProfile = profileEntries.length === (profile?.entries.length ?? 0);
  if (memories.length === context.memories.length && sameProfile) return memory;
  return {
    ...memory,
    context: {
      ...context,
      text: contextTextOf(context.text, memories),
      memories,
      ...(profile === undefined ? {} : { profile: { ...profile, entries: profileEntries } }),
    },
  };
}

function sentByAttempts(delivery: TurnMemoryDelivery, memoryId: MemoryId): boolean {
  if (delivery.withdrawn || delivery.leftOut.has(memoryId)) return false;
  return delivery.reads.get(memoryId) !== undefined;
}

// The retrieval's text with only the kept entries; no entry left leaves no text.
function contextTextOf(
  text: string,
  memories: readonly ConversationMemoryContextEntryWire[],
): string {
  const kept = new Set(memories.map((entry) => renderMemoryContextEntry(entry)));
  const parts = groupedLines(text, isEarlierValueLine);
  const items = parts.items.filter((item) => kept.has(item));
  return items.length === 0 ? "" : [...parts.header, ...items].join("\n");
}

/** Whether an attempt of this turn went out without memory because Memory was switched off. */
export function memoryWithdrawnFromTurn(memory: ConversationMemoryResultWire): boolean {
  return deliveries.get(memory)?.withdrawn === true;
}
