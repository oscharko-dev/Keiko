// Document corpus lab (#4836): the negative control, part of every run.
//
// A copy of one cached PDF and one cached Office file is damaged on purpose at run time: the PDF is
// cut after its header, so no object and no cross-reference survives; the Office file loses the
// signature of its ZIP end-of-central-directory record, so no reader can find its parts. Each damaged
// copy must be reported as failed, with the cause fixed below, at exactly that entry. Otherwise the
// run's result does not count and the lab ends with exit code 2.
import { Buffer } from "node:buffer";

import { extensionOf } from "./corpus.mjs";

export const PDF_KEEP_BYTES = 64;
const OFFICE_EXTENSIONS = new Set(["docx", "xlsx", "pptx"]);
const EOCD_SIGNATURE = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

// Fixed before the first run: a damaged file is malformed input, and the product names that cause.
export const NEGATIVE_CONTROL_CAUSE = "DISCOVERY_FAILED:MALFORMED_INPUT";

/** The PDF cut after its first bytes: the header survives, nothing a reader could rebuild does. */
export function truncatePdf(bytes) {
  return Buffer.from(bytes.subarray(0, Math.min(PDF_KEEP_BYTES, bytes.length)));
}

/** The ZIP container with every end-of-central-directory signature overwritten by zeros. */
export function breakZipCentralDirectory(bytes) {
  const copy = Buffer.from(bytes);
  let index = copy.lastIndexOf(EOCD_SIGNATURE);
  if (index < 0) throw new Error("no ZIP end-of-central-directory record to damage");
  while (index >= 0) {
    copy.fill(0, index, index + EOCD_SIGNATURE.length);
    index = copy.lastIndexOf(EOCD_SIGNATURE, index - 1);
  }
  return copy;
}

function firstIndexed(available, accept) {
  return available.find(
    (entry) => entry.expected.outcome === "indexed" && accept(extensionOf(entry.url)),
  );
}

/**
 * The two entries the control damages: the first available PDF and the first available Office file
 * whose undamaged copy is expected to index. Missing one is a lab failure, not a finding.
 */
export function selectControlEntries(available) {
  const pdf = firstIndexed(available, (extension) => extension === "pdf");
  const office = firstIndexed(available, (extension) => OFFICE_EXTENSIONS.has(extension));
  if (pdf === undefined || office === undefined) return undefined;
  return [
    { entry: pdf, damage: "truncated-pdf-body", apply: truncatePdf },
    { entry: office, damage: "broken-zip-central-directory", apply: breakZipCentralDirectory },
  ];
}

/** Whether one damaged copy was reported red at the right place with the fixed cause. */
export function isRedAtRightPlace(observed) {
  return observed.outcome === "failed" && observed.cause === NEGATIVE_CONTROL_CAUSE;
}
