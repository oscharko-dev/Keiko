/** Select a reference option through the same interactions as a reader.
 * @param {import("@playwright/test").Locator} control
 * @param {string} value */
export async function chooseReferenceOption(control, value) {
  await control.getByRole("button").click();
  await control
    .getByRole("option")
    .and(control.locator("[data-value=" + JSON.stringify(value) + "]"))
    .click();
}
