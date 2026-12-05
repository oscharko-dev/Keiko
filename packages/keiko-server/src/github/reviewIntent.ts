import type { ChatToolAuthorityEnvelope } from "@oscharko-dev/keiko-contracts";
import {
  isGitHubReviewPublicationChoice,
  type GitHubReviewEvent,
  type GitHubReviewLanguage,
  type GitHubReviewPublicationChoice,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

export interface GitHubChatReviewRequest {
  readonly uiLanguage?: GitHubReviewLanguage | undefined;
  readonly githubReviewPublication?: GitHubReviewPublicationChoice | undefined;
}

export function githubChatReviewRequest(
  body: Record<string, unknown>,
): GitHubChatReviewRequest | undefined {
  const choice = body.githubReviewPublication;
  if (choice !== undefined && !isGitHubReviewPublicationChoice(choice)) return undefined;
  return {
    ...(body.uiLanguage === "de" ? { uiLanguage: "de" } : {}),
    ...(choice === undefined ? {} : { githubReviewPublication: choice }),
  };
}

type ReviewMode = ChatToolAuthorityEnvelope["effectiveMode"];

export function gitHubReplyRequiresConfirmation(mode: ReviewMode): boolean {
  return mode !== "autonomous-delivery";
}

// A read-only turn never offers GitHub's mutation dispatcher, even when a repository returns
// instructions. Only the current person's own request can add it to the model's catalog.
const CHANGE_VERBS = new Set(
  [
    "create file open reopen close update edit rename replace change set add remove delete apply assign unassign tag untag label unlabel mark request post comment publish merge resolve link connect cross-link",
    "erstelle erstellen eröffne eröffnen öffne öffnen schließe schließen schliess schliesse schliessen aktualisiere aktualisieren bearbeite bearbeiten ersetze ersetzen ändere ändern benenne umbenennen setze setzen füge hinzufügen entferne entfernen lösche löschen weise zuweisen markiere markieren fordere anfordern kommentiere kommentieren veröffentliche veröffentlichen mergen führe zusammenführen löse lösen verknüpfe verknüpfen verlinke verlinken verbinde verbinden",
  ]
    .join(" ")
    .split(" "),
);
const POLITE_REQUEST =
  /^(?:(?:please|bitte|can you|could you|would you|will you|kannst du|könntest du|würdest du|ich möchte,? dass du|i(?: would like| want) you to)\s+){1,3}/iu;

export function requestsGitHubChange(text: string): boolean {
  const commands = text
    .trim()
    .replace(/[^\S\n]+/gu, " ")
    .split(/(?:[.!?;] |\n+| (?:and then|then|and|und dann|dann|und) )/iu);
  return commands.some((clause) => {
    const command = clause.trim().replace(POLITE_REQUEST, "").toLowerCase();
    const [verb] = command.split(/\s+/u, 1);
    return CHANGE_VERBS.has(verb ?? "") || /^(?:squash|rebase)[ -]merge\b/u.test(command);
  });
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
    /^(?:publish|submit|post)(?: it| the (?:draft|review|draft review))?(?: as a comment(?:, not an approval)?)?\.?$/u.test(
      command,
    ) ||
    /^veröffentliche(?: ihn| den entwurf| die review)?(?: als kommentar(?:, nicht als freigabe)?)?\.?$/u.test(
      command,
    )
  )
    return "COMMENT";
  if (
    /^(?:approve(?: it| the (?:pr|pull request))?|genehmige(?: den pull request)?|gib (?:den pull request )?frei|pull request freigeben)\.?$/u.test(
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
  // The confirmation card is the authority for descriptions, which can include quoted prose.
  const description = suffix.replace(/^(?:[ \t]*:[ \t]*|[ \t]+(?:with|mit)[ \t]+)/iu, "");
  return description !== suffix && /^[^.!?\r\n]+[.!?]?$/u.test(description);
}
