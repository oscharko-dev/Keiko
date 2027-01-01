/**
 * What the model is told when a confirmed GitHub write does not happen, in Chat and through the
 * standalone server. Every refusal says whether GitHub changed and what the model may do next, so a
 * refused action is reported to the person instead of being asked for again in the same turn
 * (#4614; the #4659 lab merge refused after its base moved was asked for a second time because the
 * refusal carried only its reason). Chat replaces a declined result with its own turn-wide message.
 */
const NOTHING_CHANGED = "Nothing was changed on GitHub.";
const ASK_AGAIN = "Do it only when the person asks for it again in a new message.";

const CONFIRMED_GITHUB_WRITE_MESSAGES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    "invalid-arguments": "Use the declared arguments and types for this operation.",
    "confirmation-required": `This action needs the person's own confirmation for exactly this change. ${NOTHING_CHANGED} ${ASK_AGAIN}`,
    "confirmation-unavailable": `Keiko cannot show a confirmation in this session. ${NOTHING_CHANGED} Tell the person.`,
    "confirmation-conflict": `Another confirmation is waiting for this action. ${NOTHING_CHANGED} Let the person finish it first.`,
    "approval-expired": `The confirmation expired. ${NOTHING_CHANGED} Ask the person whether to try again.`,
    "approval-stale": `The confirmed action no longer matches GitHub or the session's authority. ${NOTHING_CHANGED} Tell the person. ${ASK_AGAIN}`,
    "pull-request-changed": `The pull request or its base branch changed after the person confirmed. ${NOTHING_CHANGED} Tell the person what changed. ${ASK_AGAIN}`,
    "merge-blocked": `GitHub does not allow this merge now; blockers names why. ${NOTHING_CHANGED} Tell the person the blockers instead of trying again.`,
    "merge-rejected": `GitHub rejected the merge. Tell the person and read the pull request's state before anything else. ${ASK_AGAIN}`,
    "branch-default": `The repository's default branch is never deleted. ${NOTHING_CHANGED}`,
    "branch-protected": `The branch is protected. ${NOTHING_CHANGED} Tell the person.`,
    "branch-open-base": `An open pull request targets this branch. ${NOTHING_CHANGED} Tell the person.`,
    "branch-changed": `The branch moved after the person confirmed. ${NOTHING_CHANGED} ${ASK_AGAIN}`,
    "run-in-progress": `The workflow run has not finished. ${NOTHING_CHANGED} Tell the person to wait until it ends.`,
    "run-not-current": `This is not the current workflow run at the pull request's head. ${NOTHING_CHANGED} Read the current run first.`,
    "removal-preview-sensitive": `The labels or assignees this update removes cannot be shown safely. ${NOTHING_CHANGED} Tell the person.`,
    "storage-unavailable":
      "Keiko could not record the action safely, so nothing was sent to GitHub. Tell the person to check local storage.",
    "turn-blocked": `Another write in this turn is still running or unverified. ${NOTHING_CHANGED} Check its result before anything else.`,
    "turn-capacity": `This turn has reached its write limit. ${NOTHING_CHANGED} The person can ask in a new message.`,
    "issue-state-present":
      "GitHub already shows the requested issue state. No new change was sent. Report the observed state and do not retry.",
    "outcome-unknown":
      "Keiko could not verify whether GitHub applied the change. Do not repeat it; tell the person to check it on GitHub.",
  }),
);

const OTHER_REFUSAL = `Keiko did not perform this GitHub action. ${NOTHING_CHANGED} Tell the person the reason. ${ASK_AGAIN}`;

// A merge is never the model's own idea: it needs the person's current, explicit merge command.
const MERGE_NOT_REQUESTED = `Keiko merges only when the person's own current message asks for exactly this merge. ${NOTHING_CHANGED} Do not ask for a merge yourself.`;

export function confirmedGitHubWriteMessage(operation: string, reason: string): string {
  if (operation === "github.merge-pull-request" && reason === "confirmation-required")
    return MERGE_NOT_REQUESTED;
  return CONFIRMED_GITHUB_WRITE_MESSAGES.get(reason) ?? OTHER_REFUSAL;
}
