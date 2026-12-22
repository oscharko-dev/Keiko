// Projections of a stored request: what a channel shows, and the body-free counts a log line takes.

import type { AskHumanPresentedRequest } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { AskHumanLineDetails } from "./log.js";
import type { AskHumanRequestRecord, AskHumanSettlement } from "./ports.js";

export function presentedRequest(record: AskHumanRequestRecord): AskHumanPresentedRequest {
  return {
    requestId: record.requestId,
    surface: record.surface,
    kind: record.kind,
    question: record.question,
    why: record.why,
    ...(record.reference === undefined ? {} : { reference: record.reference }),
    ...(record.options === undefined ? {} : { options: record.options }),
    ...(record.asker === undefined ? {} : { asker: record.asker }),
    createdAt: new Date(record.createdAt).toISOString(),
  };
}

/** Counts, sizes and the wait of a settled request; never its text. */
export function settlementDetails(
  record: AskHumanRequestRecord,
  settlement: AskHumanSettlement,
): AskHumanLineDetails {
  const waitMs = Math.max(0, settlement.settledAt - record.createdAt);
  if (settlement.outcome !== "answered") return { waitMs, openCount: 0 };
  const { material } = settlement.answer;
  return {
    waitMs,
    openCount: 0,
    attachmentCount: material.length,
    attachmentBytes: material.reduce((total, item) => total + item.bytes, 0),
    redactedAttachmentCount: material.filter((item) => item.reduced).length,
  };
}
