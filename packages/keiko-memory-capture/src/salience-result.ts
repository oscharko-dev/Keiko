// Both gateway paths use this reader. A bad item cannot change the meaning or numbering of a
// sibling. Only a drop that belongs to a particular turn can be settled with that turn.
import { MEMORY_FACT_KINDS, type MemoryFactKind } from "@oscharko-dev/keiko-contracts/memory";
import {
  hasExactKeys,
  isPlainObject,
  rawDecision,
  type RawDecision,
} from "./decision-structure.js";
import { FACT_RELATION_LABELS, type FactRelationLabel, type KnownFact } from "./fact-relation.js";
import {
  MAX_MODEL_ITEMS,
  SALIENCE_FACT_TYPES,
  type SalienceWindowPlan,
} from "./salience-window.js";
import type { SalienceDropReason, SalienceCounts, SalienceSubjectLabelCounts } from "./types.js";

export const SALIENCE_LEVELS = ["high", "medium", "low"] as const;
export const SALIENCE_SUBJECTS = ["self", "team", "other", "unclear"] as const;
export const SALIENCE_CONFIDENCE = { high: 0.9, medium: 0.7 } as const;
const MAX_RESPONSE_CHARS = 64_000;
// Shared by the structured request and both readers. hasExactKeys compares in sorted order.
export const SALIENCE_ITEM_KEYS = [
  "about",
  "body",
  "decision",
  "earlier",
  "evidence",
  "kind",
  "related",
  "relation",
  "relevance",
  "state",
  "turn",
  "type",
] as const satisfies readonly (keyof RawSalienceItem | "turn")[];

export interface RawSalienceItem {
  readonly body: string;
  readonly evidence: string;
  readonly about: (typeof SALIENCE_SUBJECTS)[number];
  readonly type: (typeof SALIENCE_FACT_TYPES)[number];
  readonly kind: MemoryFactKind;
  readonly relevance: (typeof SALIENCE_LEVELS)[number];
  readonly relation: FactRelationLabel;
  readonly related: number | null;
  readonly earlier: number | null;
  readonly state: string | null;
  readonly decision: RawDecision | null;
}

export type SelectedItem = RawSalienceItem & {
  readonly relevance: keyof typeof SALIENCE_CONFIDENCE;
};

interface WindowEntry {
  readonly item: RawSalienceItem;
  readonly position: number;
}

interface TurnRead {
  readonly entries: WindowEntry[];
  readonly drops: Map<SalienceDropReason, number>;
  readonly unreadChoices: string[];
  attempted: number;
  truncated: number;
}

export interface SalienceWindowAnswer {
  readonly readable: boolean;
  readonly hasList: boolean;
  readonly exact: boolean;
  readonly unattributedCount: number;
  readonly turns: readonly TurnRead[];
  readonly known: readonly KnownFact[];
}

export interface SalienceTurnAnswer {
  readonly items: readonly SelectedItem[];
  readonly counts: SalienceCounts;
  readonly subjectLabels: SalienceSubjectLabelCounts;
  readonly shown: readonly KnownFact[];
  readonly positions: readonly number[];
  readonly unreadChoices: readonly string[];
  readonly drops: ReadonlyMap<SalienceDropReason, number>;
}

function emptyTurn(): TurnRead {
  return { entries: [], drops: new Map(), unreadChoices: [], attempted: 0, truncated: 0 };
}

type Entry = Record<string, unknown>;
type Check = RawSalienceItem | SalienceDropReason;

function countDrop(drops: Map<SalienceDropReason, number>, reason: SalienceDropReason): void {
  drops.set(reason, (drops.get(reason) ?? 0) + 1);
}

function targetOf(value: unknown, limit: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= limit
    ? value
    : undefined;
}

interface WindowRead {
  readonly turns: TurnRead[];
  readonly known: readonly KnownFact[];
  readonly envelope: boolean;
  readonly turnOf: Map<number, number>;
  unattributedCount: number;
  exact: boolean;
}

function validTarget(entry: Entry, turn: number, window: WindowRead): boolean {
  if (entry.relation === "new") return entry.related === null && entry.earlier === null;
  if (entry.earlier === null) return targetOf(entry.related, window.known.length) !== undefined;
  if (entry.related !== null || typeof entry.earlier !== "number") return false;
  const previous = window.turnOf.get(entry.earlier);
  return previous !== undefined && previous < turn;
}

function checkItem(entry: Entry, turn: number, window: WindowRead): Check {
  // Attribute each drop once. The admission level is required even if kind is absent too.
  const relevance = SALIENCE_LEVELS.find((value) => value === entry.relevance);
  if (relevance === undefined)
    return entry.relevance === undefined ? "missing-relevance" : "unknown-relevance";
  const kind = MEMORY_FACT_KINDS.find((value) => value === entry.kind);
  if (kind === undefined) return entry.kind === undefined ? "missing-kind" : "unknown-kind";
  const type = SALIENCE_FACT_TYPES.find((value) => value === entry.type);
  if (type === undefined) return "unknown-type";
  const relation = FACT_RELATION_LABELS.find((value) => value === entry.relation);
  if (relation === undefined) return "unknown-relation";
  const about = SALIENCE_SUBJECTS.find((value) => value === entry.about);
  if (about === undefined) return "unknown-subject";
  if (!validTarget(entry, turn, window)) return "invalid-target";
  return readFields(entry, window.envelope, { kind, relevance, type, relation, about });
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function readFields(
  entry: Entry,
  envelope: boolean,
  labels: Pick<RawSalienceItem, "kind" | "relevance" | "type" | "relation" | "about">,
): Check {
  const { body, evidence, state, related, earlier } = entry;
  if (!hasExactKeys(entry, SALIENCE_ITEM_KEYS)) return "malformed-item";
  if (!nonempty(body)) return "malformed-item";
  if (!nonempty(evidence)) return "no-evidence";
  if (state !== null && typeof state !== "string") return "malformed-item";
  const decision = rawDecision(entry.decision);
  if (!validChoice(entry, envelope, decision)) return "decision-unstructured";
  return {
    ...labels,
    body,
    evidence,
    state,
    decision,
    related: typeof related === "number" ? related : null,
    earlier: typeof earlier === "number" ? earlier : null,
  };
}

function marksChoice(entry: Entry): boolean {
  return entry.type === "decision" || (entry.decision !== null && entry.decision !== undefined);
}

export function isRejectedChoice(item: RawSalienceItem): boolean {
  return item.decision === null ? item.type === "decision" : item.decision.status !== "chosen";
}

function validChoice(entry: Entry, envelope: boolean, decision: RawDecision | null): boolean {
  if (!marksChoice(entry)) return true;
  return envelope && decision !== null;
}

function recordEntry(window: WindowRead, value: unknown, position: number): void {
  const turn = isPlainObject(value) ? targetOf(value.turn, window.turns.length) : undefined;
  const read = turn === undefined ? undefined : window.turns[turn - 1];
  if (turn === undefined || read === undefined || !isPlainObject(value)) {
    window.exact = false;
    window.unattributedCount += 1;
    return;
  }
  addToTurn(window, read, value, turn, position);
}

function addToTurn(
  window: WindowRead,
  read: TurnRead,
  value: Entry,
  turn: number,
  position: number,
): void {
  read.attempted += 1;
  if (read.attempted > MAX_MODEL_ITEMS) {
    read.truncated += 1;
    window.exact = false;
    return;
  }
  const item = checkItem(value, turn, window);
  if (typeof item === "string") {
    window.exact = false;
    countDrop(read.drops, item);
    if (marksChoice(value) && typeof value.evidence === "string")
      read.unreadChoices.push(value.evidence);
    return;
  }
  window.turnOf.set(position, turn);
  read.entries.push({ item, position });
}

function parseAnswer(raw: string, turns: number): unknown {
  if (raw.length > MAX_RESPONSE_CHARS * Math.max(1, turns)) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** Only an explicit empty list settles a window with no entries. Never recover a JSON fragment. */
export function splitSalienceWindowAnswer(
  raw: string,
  plan: Pick<SalienceWindowPlan, "turns" | "known">,
): SalienceWindowAnswer {
  const root = parseAnswer(raw, plan.turns.length);
  const wrapped = isPlainObject(root) && hasExactKeys(root, ["items"]);
  const items: unknown = wrapped ? root.items : root;
  const window: WindowRead = {
    turns: plan.turns.map(emptyTurn),
    known: plan.known,
    envelope: wrapped,
    turnOf: new Map(),
    unattributedCount: 0,
    exact: true,
  };
  if (Array.isArray(items)) {
    items.forEach((value: unknown, index: number) => {
      recordEntry(window, value, index + 1);
    });
  } else {
    window.exact = false;
    window.unattributedCount = 1;
  }
  return {
    readable: root !== undefined,
    hasList: Array.isArray(items),
    exact: window.exact,
    turns: window.turns,
    known: plan.known,
    unattributedCount: window.unattributedCount,
  };
}

type EarlierFact = (position: number) => KnownFact | undefined;

function resolveItem(
  item: RawSalienceItem,
  known: readonly KnownFact[],
  extra: KnownFact[],
  earlierFact: EarlierFact,
): RawSalienceItem | undefined {
  if (item.earlier === null) return item;
  const fact = earlierFact(item.earlier);
  if (fact === undefined) return undefined;
  const shownAt = extra.findIndex((shown) => shown.id === fact.id);
  if (shownAt === -1) extra.push(fact);
  const related = known.length + (shownAt === -1 ? extra.length : shownAt + 1);
  return { ...item, related, earlier: null };
}

function reportWindowDrops(
  answer: SalienceWindowAnswer,
  turnIndex: number,
  drops: Map<SalienceDropReason, number>,
): number {
  // Report items without a turn once on the opening extraction. They keep the whole window
  // pending, independently of the turn that carries the diagnostic.
  const unassigned = turnIndex === 0 && answer.hasList ? answer.unattributedCount : 0;
  if (unassigned > 0) drops.set("invalid-turn", unassigned);
  if (!answer.hasList && turnIndex === 0) drops.set("malformed-answer", 1);
  return unassigned;
}

/** Preserve answer positions when resolving an earlier item. A missing target never creates a fact. */
export function salienceTurnAnswer(
  answer: SalienceWindowAnswer,
  turnIndex: number,
  earlierFact: EarlierFact = () => undefined,
): SalienceTurnAnswer {
  const turn = answer.turns[turnIndex] ?? emptyTurn();
  const extra: KnownFact[] = [];
  const items: SelectedItem[] = [];
  const positions: number[] = [];
  const drops = new Map(turn.drops);
  const unassigned = reportWindowDrops(answer, turnIndex, drops);
  const unreadChoices = [...turn.unreadChoices];
  const valid: WindowEntry[] = [];
  for (const entry of turn.entries) {
    const item = resolveItem(entry.item, answer.known, extra, earlierFact);
    if (item === undefined) {
      countDrop(drops, "invalid-target");
      if (entry.item.decision !== null) unreadChoices.push(entry.item.evidence);
      continue;
    }
    valid.push(entry);
    if (item.relevance === "low") {
      countDrop(drops, "low-relevance");
      if (isRejectedChoice(item)) unreadChoices.push(item.evidence);
      continue;
    }
    positions.push(entry.position);
    items.push({ ...item, relevance: item.relevance });
  }
  const { truncated } = turn;
  if (truncated > 0) drops.set("truncated", truncated);
  return {
    items,
    positions,
    shown: [...answer.known, ...extra],
    unreadChoices,
    drops,
    ...countsOf({ ...turn, entries: valid, attempted: turn.attempted + unassigned }, drops),
  };
}

function countsOf(
  turn: TurnRead,
  drops: ReadonlyMap<SalienceDropReason, number>,
): Pick<SalienceTurnAnswer, "counts" | "subjectLabels"> {
  const counts = {
    attemptedCount: turn.attempted,
    truncatedCount: turn.truncated,
    malformedCount: 0,
    highCount: 0,
    mediumCount: 0,
    lowCount: 0,
    lastingCount: 0,
    eventCount: 0,
    planCount: 0,
    stateCount: 0,
  };
  for (const [reason, count] of drops)
    if (reason !== "truncated" && reason !== "low-relevance") counts.malformedCount += count;
  const subjectLabels = { self: 0, team: 0, other: 0, unclear: 0 };
  for (const { item } of turn.entries) {
    counts[`${item.kind}Count`] += 1;
    counts[`${item.relevance}Count`] += 1;
    subjectLabels[item.about] += 1;
  }
  return { counts, subjectLabels };
}
