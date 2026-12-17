// A Chat turn reads its memory once, but a slow gateway may send the turn's prompt many minutes
// later and more than once: every outage retry, correction and tool round is a new provider
// attempt (owner decision 2026-12-12, Keiko keeps waiting). A memory the person forgot or changed
// in between must not ride along on a later attempt, and the turn must not give up because of it
// (#4698 review). So each attempt asks, at its dispatch boundary, which of the turn's rendered
// memory occurrences still hold as the version retrieval rendered (`renderedMemoryHolds`, the rule
// Coding's send boundaries use too; a standing-profile line also still has to stand in the profile)
// and leaves the others out of Keiko's memory and profile blocks before the attempt is sent. Only
// Keiko's own fenced blocks are rewritten: the person's words and documents are composed with the
// fence markers escaped, so every fence in the turn's composed messages is Keiko's, and nothing
// else in the prompt is touched. A memory without a rendered version is never sent. The turn's
// memory result is first narrowed to what the assembled prompt carries (`memoryAsAssembled`), so
// the answer's disclosure and use receipt follow exactly the occurrences the attempts sent
// (`memoryResultStillHeld`).

import type {
  ConversationMemoryContextEntryWire,
  ConversationMemoryResultWire,
  ConversationStandingProfileEntryWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ChatMessage } from "@oscharko-dev/keiko-contracts";
import type { MemoryId } from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryRenderedVersion } from "@oscharko-dev/keiko-contracts/memory-workflow-port";
import type { GatewayCallRequest } from "@oscharko-dev/keiko-model-gateway";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import {
  estimateTokens,
  isMemoryContextContinuationLine,
  renderMemoryContextEntry,
  standingProfileIneligibility,
} from "@oscharko-dev/keiko-memory-retrieval";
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
import {
  chatMemoryRenderedVersion,
  renderedMemoryHolds,
  type MemoryPlacementRule,
} from "./memory-admission.js";
import { UiStoreError } from "./store/errors.js";

type Messages = GatewayCallRequest["messages"];

/** Where the prompt renders a memory: in the recalled block, or as a standing-profile line. */
type MemoryPlacement = "recall" | "profile";

/** One rendered occurrence of a memory, keyed by its placement: each is decided on its own. */
type OccurrenceKey = `${MemoryPlacement}:${string}`;

function occurrenceKey(placement: MemoryPlacement, memoryId: string): OccurrenceKey {
  return `${placement}:${memoryId}`;
}

/** A memory occurrence the turn's prompt carries, and the text it carries it as. */
interface CarriedMemory {
  readonly key: OccurrenceKey;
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
 * What the turn's attempts decided about one memory result, per rendered occurrence: its version
 * (undefined when it had none or did not hold when the turn was first protected), and the
 * occurrences an attempt already left out.
 */
interface TurnMemoryDelivery {
  readonly reads: Map<OccurrenceKey, MemoryRenderedVersion | undefined>;
  readonly leftOut: Set<OccurrenceKey>;
  /** An attempt went out with no memory because Memory was switched off while the turn waited. */
  withdrawn: boolean;
}

const deliveries = new WeakMap<ConversationMemoryResultWire, TurnMemoryDelivery>();

/** One attempt's refresh: the occurrences gone now and whose log line a refusal goes on. */
interface AttemptRefresh {
  readonly gone: ReadonlySet<OccurrenceKey>;
  readonly correlationId: string | undefined;
}

/**
 * What one attempt sends: whether Memory is off now, and whether the attempt carries the turn's
 * memory at all. Only an attempt that carries it changes what the turn delivered (#4698 review): a
 * grounded turn's judge sends its own proof prompt with no memory block, so Memory switched off or
 * a memory withdrawn before the judge leaves the answer's delivery as the answer sent it.
 */
interface AttemptSend {
  readonly off: boolean;
  readonly carries: boolean;
}

/** A standing-profile line also needs its record to stand in the profile now (#4698 review). */
const PLACEMENT_RULES: Readonly<Record<MemoryPlacement, MemoryPlacementRule | undefined>> = {
  recall: undefined,
  profile: (record, nowMs) => standingProfileIneligibility(record, nowMs) === undefined,
};

/**
 * The turn's memory result as the assembled prompt carries it (#4698 review): only the recalled
 * entries the prompt allocator kept, and the standing profile only when the prompt carries the
 * turn's continuity context. The disclosure and use receipt start from this, never from a memory
 * the model was not sent.
 */
export function memoryAsAssembled(
  memory: ConversationMemoryResultWire,
  assembled: {
    readonly memoryEntries: readonly ConversationMemoryContextEntryWire[];
    readonly continuityIncluded: boolean;
  },
): ConversationMemoryResultWire {
  const included = new Set(assembled.memoryEntries);
  const { context } = memory;
  const memories = context.memories.filter((entry) => included.has(entry));
  const profileEntries = assembled.continuityIncluded ? (context.profile?.entries ?? []) : [];
  return projectDeliveredMemory(memory, memories, profileEntries);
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
      const send: AttemptSend = { off: memoryOff(), carries: carriesTurnMemory(current, fences) };
      return refreshedMessages(vault, fences, delivery, current, { send, correlationId });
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
    carriedAs(vault, delivery, "recall", entry, renderedEntry(entry)),
  );
  const heading = groupedLines(memory.context.text, isMemoryContextContinuationLine).header;
  if (recalled.length > 0) fences.push(recalledFence(recalled, heading));
  const profile = (memory.context.profile?.entries ?? []).flatMap((entry) => {
    const line = standingProfileLine(entry.text);
    return line === undefined ? [] : [carriedAs(vault, delivery, "profile", entry, line)];
  });
  if (profile.length > 0) fences.push(profileFence(profile));
  return fences;
}

function renderedEntry(entry: ConversationMemoryContextEntryWire): string {
  return escapeConversationMemoryFenceMarkers(renderMemoryContextEntry(entry));
}

// The first protection of a memory result checks each occurrence against the version it was
// rendered from, nearest to its retrieval; a later protection of the same result (a context-window
// retry) keeps that first decision.
function carriedAs(
  vault: MemoryVaultStore,
  delivery: TurnMemoryDelivery,
  placement: MemoryPlacement,
  entry: RenderedMemory,
  rendered: string,
): CarriedMemory {
  const key = occurrenceKey(placement, entry.memoryId);
  if (!delivery.reads.has(key))
    delivery.reads.set(key, heldVersion(vault, placement, entry, Date.now()));
  return { key, rendered };
}

/** A recalled entry or a profile line, with the version retrieval rendered it from. */
interface RenderedMemory {
  readonly memoryId: string;
}

function heldVersion(
  vault: MemoryVaultStore,
  placement: MemoryPlacement,
  entry: RenderedMemory,
  nowMs: number,
): MemoryRenderedVersion | undefined {
  const version = chatMemoryRenderedVersion(entry);
  if (version === undefined) return undefined;
  const id = entry.memoryId as MemoryId;
  return renderedMemoryHolds(vault, undefined, id, version, nowMs, PLACEMENT_RULES[placement])
    ? version
    : undefined;
}

function stillHeld(
  vault: MemoryVaultStore,
  delivery: TurnMemoryDelivery,
  key: OccurrenceKey,
  nowMs: number,
): boolean {
  if (delivery.withdrawn || delivery.leftOut.has(key)) return false;
  const version = delivery.reads.get(key);
  if (version === undefined) return false;
  const [placement, memoryId] = splitKey(key);
  const rule = PLACEMENT_RULES[placement];
  return renderedMemoryHolds(vault, undefined, memoryId, version, nowMs, rule);
}

function splitKey(key: OccurrenceKey): readonly [MemoryPlacement, MemoryId] {
  const separator = key.indexOf(":");
  return [key.slice(0, separator) as MemoryPlacement, key.slice(separator + 1) as MemoryId];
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
    split: (inner) => groupedLines(inner, isMemoryContextContinuationLine),
  };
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
  options: { readonly send: AttemptSend; readonly correlationId: string | undefined },
): Messages {
  const { send, correlationId } = options;
  const nowMs = Date.now();
  const gone = new Set(
    fences.flatMap((fence) =>
      fence.carried
        .filter(({ key }) => send.off || !stillHeld(vault, delivery, key, nowMs))
        .map(({ key }) => key),
    ),
  );
  if (gone.size === 0) return messages;
  const attempt: AttemptRefresh = { gone, correlationId };
  let refreshed = messages;
  for (const fence of fences) {
    if (fence.carried.some(({ key }) => gone.has(key)))
      refreshed = withoutGoneOccurrences(refreshed, fence, attempt);
  }
  if (!send.carries) return refreshed;
  if (send.off) delivery.withdrawn = true;
  for (const key of gone) delivery.leftOut.add(key);
  logMemoryLeftOutOfAttempt(gone.size, correlationId);
  return refreshed;
}

// Whether the attempt carries one of the turn's fences where Keiko composes it.
function carriesTurnMemory(messages: Messages, fences: readonly MemoryFence[]): boolean {
  const owned = keikoComposed(messages);
  return messages.some(
    (message, index) => owned(index) && fences.some((fence) => fencesSentBy(message, fence) > 0),
  );
}

// The messages where Keiko composes a memory fence: the system messages and the turn's latest user
// message. One rule for rewriting a fence and for telling whether an attempt carries one.
function keikoComposed(messages: Messages): (index: number) => boolean {
  const latestUser = latestUserIndex(messages);
  return (index) => index === latestUser || messages[index]?.role === "system";
}

/**
 * The messages with the fence's gone occurrences left out. The fence is rewritten only where Keiko
 * composes it: the system messages and the turn's latest user message, whose person-written text
 * has the fence markers escaped. There it must read at most once as this turn's fence (its heading
 * and the occurrences it rendered), and never only somewhere else; otherwise the attempt fails
 * closed. Every other text, the person's quotes and documents included, stays as it is.
 */
function withoutGoneOccurrences(
  messages: Messages,
  fence: MemoryFence,
  attempt: AttemptRefresh,
): Messages {
  const owned = keikoComposed(messages);
  let found = 0;
  const refreshed = messages.map((message, index) => {
    if (!owned(index)) return message;
    // A message with text parts sends those parts; its content mirrors them for accounting, so
    // the fence counts once per message, from the text that is sent.
    found += fencesSentBy(message, fence);
    return refreshedMessage(message, (text) => {
      const located = locatedFences(text, fence);
      return located.length === 1 ? withoutGone(text, fence, located[0], attempt) : text;
    });
  });
  if (found > 1) throw refused("ambiguous-fence", attempt);
  // A call that carries no such block at all (a grounded turn's judge, for one) has nothing to
  // leave out. This turn's exact block standing anywhere else would go out unchanged: refuse.
  if (found === 0 && fenceUnreadable(messages, fence, owned))
    throw refused("unknown-fence", attempt);
  return refreshed;
}

// No block of this turn read where Keiko composes it, yet one is there: its opening stands where
// Keiko composes it (where only Keiko writes it, so it holds something this turn did not render),
// or this turn's exact block stands somewhere Keiko does not rewrite.
function fenceUnreadable(
  messages: Messages,
  fence: MemoryFence,
  owned: (index: number) => boolean,
): boolean {
  return messages.some((message, index) =>
    owned(index)
      ? textsOf(message).some((text) => text.includes(fence.opening))
      : fencesSentBy(message, fence) > 0,
  );
}

function textsOf(message: ChatMessage): readonly string[] {
  return [
    message.content,
    ...(message.contentParts ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])),
  ];
}

function fencesSentBy(message: ChatMessage, fence: MemoryFence): number {
  const parts = message.contentParts?.filter((part) => part.type === "text");
  if (parts === undefined || parts.length === 0)
    return locatedFences(message.content, fence).length;
  return parts.reduce((count, part) => count + locatedFences(part.text, fence).length, 0);
}

function latestUserIndex(messages: Messages): number {
  for (let index = messages.length - 1; index >= 0; index -= 1)
    if (messages[index]?.role === "user") return index;
  return -1;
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

// The text with the gone occurrences left out of its one located fence. A fence that keeps none
// leaves the text whole, with the blank line that separated it.
function withoutGone(
  text: string,
  fence: MemoryFence,
  only: LocatedFence | undefined,
  attempt: AttemptRefresh,
): string {
  if (only === undefined) return text;
  const retained = fence.carried
    .filter(({ key }) => !attempt.gone.has(key))
    .map(({ rendered }) => rendered);
  const kept = matchRenderedOccurrences(only.parts.items, retained);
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

// The rendered text limits how many copies can remain. Traverse the surviving records in their
// ranked order so an equivalent excerpt keeps the position of its retained record.
function matchRenderedOccurrences(
  items: readonly string[],
  retained: readonly string[],
): readonly string[] {
  const remaining = new Map<string, number>();
  for (const item of items) remaining.set(item, (remaining.get(item) ?? 0) + 1);
  return retained.filter((item) => {
    const count = remaining.get(item) ?? 0;
    if (count === 0) return false;
    remaining.set(item, count - 1);
    return true;
  });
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
 * The turn's memory result as its attempts actually sent it (#4698 review): each recalled entry
 * and each profile line on its own occurrence, without those an attempt left out or that no longer
 * held when the turn's request was protected. A memory changed after the last attempt went out was
 * still sent, so it stays: the answer's disclosure and use receipt say what the model received,
 * never more and never less. A result no attempt refreshed is judged as it reads now.
 */
export function memoryResultStillHeld(
  vault: MemoryVaultStore | undefined,
  memory: ConversationMemoryResultWire,
): ConversationMemoryResultWire {
  if (vault === undefined) return memory;
  const delivery = deliveries.get(memory);
  const nowMs = Date.now();
  const holds =
    (placement: MemoryPlacement) =>
    (entry: RenderedMemory): boolean =>
      delivery === undefined
        ? heldVersion(vault, placement, entry, nowMs) !== undefined
        : sentByAttempts(delivery, occurrenceKey(placement, entry.memoryId));
  const { context } = memory;
  const memories = context.memories.filter(holds("recall"));
  const profileEntries = context.profile?.entries.filter(holds("profile")) ?? [];
  return projectDeliveredMemory(memory, memories, profileEntries);
}

/** Price the same retained text that the answer can disclose, without changing its budget limit. */
function projectDeliveredMemory(
  memory: ConversationMemoryResultWire,
  memories: readonly ConversationMemoryContextEntryWire[],
  profileEntries: readonly ConversationStandingProfileEntryWire[],
): ConversationMemoryResultWire {
  const { context } = memory;
  const { profile } = context;
  const recallChanged = memories.length !== context.memories.length;
  const profileChanged = profileEntries.length !== (profile?.entries.length ?? 0);
  if (!recallChanged && !profileChanged) return memory;
  const text = recallChanged ? contextTextOf(context.text, memories) : context.text;
  return {
    ...memory,
    context: {
      ...context,
      text,
      memories,
      ...(recallChanged ? { budget: { ...context.budget, used: estimateTokens(text) } } : {}),
      ...(profile !== undefined && profileChanged
        ? {
            profile: {
              ...profile,
              entries: profileEntries,
              tokens: profileEntries.reduce(
                (total, entry) => total + estimateTokens(entry.text),
                0,
              ),
            },
          }
        : {}),
    },
  };
}

function sentByAttempts(delivery: TurnMemoryDelivery, key: OccurrenceKey): boolean {
  if (delivery.withdrawn || delivery.leftOut.has(key)) return false;
  return delivery.reads.get(key) !== undefined;
}

// The retrieval's text with only the kept entries; no entry left leaves no text.
function contextTextOf(
  text: string,
  memories: readonly ConversationMemoryContextEntryWire[],
): string {
  const parts = groupedLines(text, isMemoryContextContinuationLine);
  const items = matchRenderedOccurrences(
    parts.items,
    memories.map((entry) => renderMemoryContextEntry(entry)),
  );
  return items.length === 0 ? "" : [...parts.header, ...items].join("\n");
}

/** Whether an attempt of this turn went out without memory because Memory was switched off. */
export function memoryWithdrawnFromTurn(memory: ConversationMemoryResultWire): boolean {
  return deliveries.get(memory)?.withdrawn === true;
}
