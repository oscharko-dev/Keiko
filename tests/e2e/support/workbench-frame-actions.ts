import { expect, type Locator } from "@playwright/test";

export async function selectWorkbenchAction(
  workbench: Locator,
  name: "information" | "technical",
  locale: "en" | "de" = "en",
): Promise<void> {
  const menuName = locale === "de" ? "Aufgabenaktionen" : "Task actions";
  const labels =
    locale === "de"
      ? { information: "Informationen", technical: "Technische Ereignisse" }
      : { information: "Information", technical: "Technical events" };
  const trigger = workbench.getByRole("button", { name: menuName, exact: true });
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  await workbench.getByRole("menuitem", { name: labels[name], exact: true }).click();
}

export async function withWorkbenchInformation<T>(
  workbench: Locator,
  read: (panel: Locator) => Promise<T>,
): Promise<T> {
  const panel = workbench.getByRole("dialog", { name: "Coding Workbench information" });
  const alreadyOpen = await panel.isVisible();
  if (!alreadyOpen) {
    await selectWorkbenchAction(workbench, "information");
    await expect(panel).toBeVisible();
  }
  try {
    return await read(panel);
  } finally {
    if (!alreadyOpen) await workbench.page().keyboard.press("Escape");
  }
}
