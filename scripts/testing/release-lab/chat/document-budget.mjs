import { Buffer } from "node:buffer";
import { MAX_DOCUMENT_CONTEXT_ENTRIES as count } from "../../../../packages/keiko-server/dist/chat-document-context.js";
import { MAX_AGGREGATE_DOCUMENT_BYTES as total } from "../../../../packages/keiko-server/dist/conversation-validation.js";
import { check } from "../desktop/proof.mjs";

export const marker = "\n…[truncated]";
const markerBytes = Buffer.byteLength(marker);
const part = total / 4;

function file(index, text) {
  // Byte budgeting applies to extracted text. CSV is a parsed table whose projection
  // contains additional row coordinates, so use two lossless browser text formats here.
  const plain = index % 2 === 0;
  return {
    name: "sample" + String(index) + (plain ? ".txt" : ".log"),
    mimeType: "text/plain",
    buffer: Buffer.from(text),
  };
}

export function countScenario(offset) {
  const files = Array.from({ length: count + offset }, (_, index) =>
    file(index, "Inventory reference " + String(index)),
  );
  return { files, expected: files.slice(0, count), truncated: false };
}

// Chat always reserves the marker, so the last file is whole up to the room without it.
export function byteScenario(offset) {
  const files = Array.from({ length: 3 }, (_, index) =>
    file(index, String(index) + " ".repeat(part - 2) + "."),
  );
  const last = "文" + " ".repeat(part - markerBytes - 4 + offset) + ".";
  files.push(file(3, last));
  if (offset <= 0) return { files, expected: files, truncated: false };
  const tail = last.slice(0, -offset);
  return { files, expected: [...files.slice(0, 3), file(3, tail)], truncated: true };
}

export function utf8EdgeScenario() {
  const first = Array.from({ length: 3 }, (_, index) =>
    file(index, String(index) + " ".repeat(part - 2) + "."),
  );
  const prefix = "A" + " ".repeat(part - markerBytes - 2);
  return {
    files: [...first, file(3, prefix + "文.")],
    expected: [...first, file(3, prefix)],
    truncated: true,
  };
}

function entryMatches(actual, expected, cut) {
  check(actual.displayName === expected.name, "document-order");
  check(
    actual.truncated === cut && actual.truncationMarker === (cut ? marker : undefined),
    "document-marker",
  );
  check(
    actual.extractedBytes === expected.buffer.length &&
      Buffer.from(actual.text).equals(expected.buffer),
    "document-bytes",
  );
  return actual.extractedBytes + Buffer.byteLength(actual.truncationMarker ?? "");
}

export function exactBudget(documents, scenario) {
  const { expected, truncated } = scenario;
  check(documents.length === expected.length, "document-count");
  const sum = documents.reduce(
    (used, item, index) =>
      used + entryMatches(item, expected[index], truncated && index === expected.length - 1),
    0,
  );
  const expectedTotal = expected.reduce(
    (used, file) => used + file.buffer.length,
    truncated ? markerBytes : 0,
  );
  check(sum === expectedTotal && sum <= total, "document-total");
}
