import { expect, type Locator, type Page } from "@playwright/test";

/** The Workbench's place for the questions a run waits on. */
export function runtimeQuestions(page: Page): Locator {
  return page.getByRole("region", { name: "Runtime questions" });
}

// A single listed choice can answer immediately. Native forms that also accept a custom value
// present the same choice as a radio and use the form's Send answer button.
function approvalChoices(scope: Locator): { button: Locator; radio: Locator } {
  const group = scope.getByRole("group", { name: "Approval", exact: true });
  const label = /^Approve\b/u;
  return {
    button: group.getByRole("button", { name: label }),
    radio: group.getByRole("radio", { name: label }),
  };
}

/** Waits for the scripted blocking question; the agent loop halts on the server until its answer. */
export async function awaitApproveQuestion(page: Page): Promise<void> {
  const { button, radio } = approvalChoices(runtimeQuestions(page));
  await expect(button.or(radio)).toBeVisible({ timeout: 90_000 });
}

// The script asks the same question more than once, so the answer is over when this request's own
// form is gone, not when no "Approve" is in view.
export async function answerApproveQuestion(page: Page): Promise<void> {
  await awaitApproveQuestion(page);
  const form = runtimeQuestions(page)
    .locator("form[data-question-request-id]")
    .filter({
      has: page.getByRole("group", { name: "Approval", exact: true }),
    });
  const id = await form.getAttribute("data-question-request-id");
  if (id === null) throw new Error("the runtime question names no request");
  const { button, radio } = approvalChoices(form);
  if (await button.isVisible()) {
    await button.click();
  } else {
    await radio.check();
    await form.getByRole("button", { name: "Send answer", exact: true }).click();
  }
  await expect(
    runtimeQuestions(page).locator(`form[data-question-request-id=${JSON.stringify(id)}]`),
  ).toHaveCount(0, { timeout: 30_000 });
}
