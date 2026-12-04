import type { ChatToolAuthorityEnvelope } from "@oscharko-dev/keiko-contracts";
import type { GitHubReviewEvent } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

type ReviewMode = ChatToolAuthorityEnvelope["effectiveMode"];

export function gitHubReplyRequiresConfirmation(mode: ReviewMode): boolean {
  return mode !== "autonomous-delivery";
}

export function requestedChatReplyComment(text: string, mode: ReviewMode): number | undefined {
  return requestedReplyComment(text, !gitHubReplyRequiresConfirmation(mode));
}

/** Bind publication to a short affirmative command in the human's own message. */
export function requestedReviewEvent(text: string): GitHubReviewEvent | undefined {
  const command = text
    .trim()
    .toLowerCase()
    .replace(/^(?:please|bitte)\s+/u, "");
  if (
    /^(?:publish|submit|post)(?: it| the (?:draft|review|draft review))?(?: as a comment)?\.?$/u.test(
      command,
    ) ||
    /^veröffentliche(?: ihn| den entwurf| die review)?(?: als kommentar)?\.?$/u.test(command)
  )
    return "COMMENT";
  if (
    /^(?:approve(?: it| the (?:pr|pull request))?|genehmige(?: den pull request)?)\.?$/u.test(
      command,
    )
  )
    return "APPROVE";
  if (/^(?:request changes|fordere änderungen an)\.?$/u.test(command)) return "REQUEST_CHANGES";
  return undefined;
}

/** The reply must name the exact parent comment in an explicit human instruction. */
export function requestedReplyComment(text: string, bareCommand = false): number | undefined {
  const command = text.trim().replace(/^(?:please|bitte)\s+/iu, "");
  const subject = command.replace(
    /^(?:reply to (?:review )?comment|antworte auf (?:review-)?kommentar)\s+/iu,
    "",
  );
  if (subject === command) return undefined;
  const match = /^#?(\d+)/u.exec(subject);
  if (match === null || !replySuffixAccepted(subject.slice(match[0].length), bareCommand))
    return undefined;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function replySuffixAccepted(suffix: string, bareCommand: boolean): boolean {
  if (suffix === "" || suffix === ".") return true;
  if (bareCommand) return false;
  const description = suffix.replace(/^(?:[ \t]*:[ \t]*|[ \t]+(?:with|mit)[ \t]+)/iu, "");
  return (
    description !== suffix && /^[^.!?\r\n]+[.!?]?$/u.test(description) && !draftOnly(description)
  );
}

const DRAFT_ONLY_CLAUSES = [
  "only draft",
  "draft only",
  "as a draft",
  "do not send",
  "do not post",
  "do not publish",
  "don t send",
  "don t post",
  "don t publish",
  "als entwurf",
  "nur entwerfen",
  "nicht senden",
  "nicht abschicken",
  "nicht veröffentlichen",
];

function draftOnly(description: string): boolean {
  const words = ` ${description
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .join(" ")} `;
  return DRAFT_ONLY_CLAUSES.some((clause) => words.includes(` ${clause} `));
}
