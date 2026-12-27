// The notices whose words or markup changed with the shared message card, as an installed release
// may show them. Each value holds the earlier and the current form, never a looser one, because
// the lab compares releases on both sides of the change.

/** Title and body stand in elements of their own on the message card, in one line before it. */
export const sourcesUpdating = /Updating connected sources(?:\. )?Your draft is preserved\./u;
export const sourcesNotUpdated = /Could not update connected sources\.|Sources not updated/u;
export const answerCopied = /^(?:Answer copied|Copied)$/u;
export const answerNotCopied =
  /^(?:Clipboard access failed\. Select the answer manually and copy it\.|Not copied\. Select the text and copy it\.)$/u;
export const errorNotice = ".ui-error-notice, [data-error-notice]";

/** The Chat's notice about its sources: a failed update is announced as an alert, once a status. */
export function sourcesNotice(region, words) {
  return region.getByRole("status").or(region.getByRole("alert")).filter({ hasText: words });
}
