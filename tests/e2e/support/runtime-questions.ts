import { expect, type Locator, type Page } from "@playwright/test";

/** The Workbench's place for the questions a run waits on. */
export function runtimeQuestions(page: Page): Locator {
  return page.getByRole("region", { name: "Runtime questions" });
}

// The scripted question has one listed choice, "Approve". A single question whose choices answer it
// shows each choice as its own button and needs no Send (CodingWorkbenchQuestions, #4923).
function approveChoice(page: Page): Locator {
  return runtimeQuestions(page)
    .getByRole("group", { name: "Approval", exact: true })
    .getByRole("button", { name: /^Approve\b/u });
}

/** Waits for the scripted blocking question; the agent loop halts on the server until its answer. */
export async function awaitApproveQuestion(page: Page): Promise<void> {
  await expect(approveChoice(page)).toBeVisible({ timeout: 90_000 });
}

// The script asks the same question more than once, so the answer is over when this request's own
// form is gone, not when no "Approve" is in view.
export async function answerApproveQuestion(page: Page): Promise<void> {
  await awaitApproveQuestion(page);
  const forms = runtimeQuestions(page).locator("form[data-question-request-id]");
  const id = await forms.getAttribute("data-question-request-id");
  if (id === null) throw new Error("the runtime question names no request");
  await approveChoice(page).click();
  await expect(
    runtimeQuestions(page).locator(`form[data-question-request-id=${JSON.stringify(id)}]`),
  ).toHaveCount(0, { timeout: 30_000 });
}
