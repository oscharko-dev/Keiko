import {
  ASK_HUMAN_KINDS,
  ASK_HUMAN_SURFACES,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { AskHumanRequestRecord, AskHumanRunRecord } from "./ports.js";

type Row = Readonly<Record<string, unknown>>;
type Data = Record<string, unknown>;

/** Stable column values both SQLite compositions persist for a request. */
export function writeRequestRecord(
  request: AskHumanRequestRecord,
): readonly [string, string, string, number, number, string, string] {
  const { requestId, surface, runId, revision, settlement, repeatDigest } = request;
  return [
    requestId,
    surface,
    runId,
    revision,
    Number(settlement !== undefined),
    repeatDigest,
    JSON.stringify(request),
  ];
}

const surfaces: ReadonlySet<unknown> = new Set(ASK_HUMAN_SURFACES);
const kinds: ReadonlySet<unknown> = new Set(ASK_HUMAN_KINDS);
const runStates: ReadonlySet<unknown> = new Set(["active", "stopped_asking", "ended"]);

function invalidRecord(): never {
  throw new Error("Invalid Ask Human database record.");
}

function object(value: unknown): value is Data {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function strings(
  data: Data,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  return (
    required.every((key) => typeof data[key] === "string") &&
    optional.every((key) => data[key] === undefined || typeof data[key] === "string")
  );
}

function only(data: Data, names: readonly string[]): boolean {
  return Object.keys(data).every((key) => names.includes(key));
}

function validTime(value: unknown): boolean {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    Number.isFinite(new Date(value).getTime())
  );
}

function safeInteger(data: unknown, min: number): boolean {
  return typeof data === "number" && Number.isSafeInteger(data) && data >= min;
}

function readRecord(row: Row): Data {
  if (typeof row.record !== "string") return invalidRecord();
  const data: unknown = JSON.parse(row.record);
  if (!object(data) || !surfaces.has(data.surface)) return invalidRecord();
  if (data.runId !== row.run_id || data.surface !== row.surface || data.revision !== row.revision)
    return invalidRecord();
  return data;
}

function validRun(data: Data): data is Data & AskHumanRunRecord {
  return (
    runStates.has(data.state) &&
    safeInteger(data.requestCount, 0) &&
    strings(data, ["runId"], ["openRequestId"])
  );
}

export function readRunRecord(row: Row | undefined): AskHumanRunRecord | undefined {
  if (row === undefined) return undefined;
  const data = readRecord(row);
  return validRun(data) ? data : invalidRecord();
}

function material(item: unknown): boolean {
  return (
    object(item) &&
    only(item, [
      "materialId",
      "provenance",
      "text",
      "title",
      "suppliedAt",
      "digest",
      "bytes",
      "reduced",
    ]) &&
    item.provenance === "human-supplied" &&
    typeof item.reduced === "boolean" &&
    safeInteger(item.bytes, 0) &&
    strings(item, ["materialId", "text", "suppliedAt", "digest"], ["title"])
  );
}

function answer(value: unknown): boolean {
  return (
    object(value) &&
    only(value, ["text", "material"]) &&
    list(value.material) &&
    value.material.every(material) &&
    strings(value, [], ["text"])
  );
}

function settlement(value: unknown): boolean {
  if (!object(value) || !validTime(value.settledAt)) return false;
  switch (value.outcome) {
    case "answered":
      return answer(value.answer);
    case "declined":
      return value.reason === "person_declined" || value.reason === "stopped_asking";
    case "dismissed":
    case "run_ended":
      return true;
    default:
      return false;
  }
}

function displayText(data: Data): boolean {
  if (
    !strings(
      data,
      ["requestId", "runId", "question", "why", "repeatDigest", "correlationId"],
      ["reference", "parentCorrelationId"],
    )
  )
    return false;
  const { asker } = data;
  return (
    asker === undefined || (object(asker) && strings(asker, [], ["clientLabel", "modelLabel"]))
  );
}

const REQUEST_FIELDS = [
  "surface",
  "runId",
  "requestId",
  "revision",
  "kind",
  "question",
  "why",
  "reference",
  "asker",
  "repeatDigest",
  "createdAt",
  "correlationId",
  "parentCorrelationId",
  "presentation",
  "settlement",
  "resumeClaimed",
];

function validRequest(data: Data, row: Row): data is Data & AskHumanRequestRecord {
  if (
    !only(data, REQUEST_FIELDS) ||
    data.requestId !== row.id ||
    data.repeatDigest !== row.repeat_digest
  )
    return false;
  if (!kinds.has(data.kind) || !validTime(data.createdAt)) return false;
  return displayText(data) && validRequestState(data, row.settled);
}

function validRequestState(data: Data, settled: unknown): boolean {
  if (data.presentation !== "pending" && data.presentation !== "shown") return false;
  if (typeof data.resumeClaimed !== "boolean") return false;
  if (settled === 1) return settlement(data.settlement);
  return data.settlement === undefined && !data.resumeClaimed;
}

export function readRequestRecord(row: Row | undefined): AskHumanRequestRecord | undefined {
  if (row === undefined) return undefined;
  const data = readRecord(row);
  return validRequest(data, row) ? data : invalidRecord();
}

export function readOpenRecords(rows: readonly Row[]): AskHumanRequestRecord[] {
  return rows.map((row) => readRequestRecord(row) ?? invalidRecord());
}
