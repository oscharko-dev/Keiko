import type { GitHubReviewEvent } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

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
export function requestedReplyComment(text: string): number | undefined {
  const command = text.trim().replace(/^(?:please|bitte)\s+/iu, "");
  const subject = command.replace(
    /^(?:reply to (?:review )?comment|antworte auf (?:review-)?kommentar)\s+/iu,
    "",
  );
  if (subject === command) return undefined;
  const match = /^#?(\d+)(?:\s*[:.]|\s+(?:with|mit)\s|$)/iu.exec(subject);
  const id = Number(match?.[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}
