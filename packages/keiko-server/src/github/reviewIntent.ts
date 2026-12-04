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
  const match =
    /^(?:(?:please|bitte)\s+)?(?:reply to (?:review )?comment|antworte auf (?:review-)?kommentar)\s+#?(\d+)(?:\s*[:.]|\s+(?:with|mit)\s|$)/iu.exec(
      text.trim(),
    );
  const id = Number(match?.[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}
