import type { Locator } from "@playwright/test";

/** Picks an option of the product select (KeikoSelect) the way a person does. */
export async function chooseKeikoOption(trigger: Locator, option: string): Promise<void> {
  await trigger.click();
  // Only one menu can be open; it sits at the end of the page, not beside its trigger.
  await trigger.page().getByRole("listbox").getByRole("option", { name: option }).click();
}
