import { expect, test } from "@playwright/test";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

// Owner decision 2026-12-18 (#4846): the interface offers no way into the Prompt Enhancer, Quality
// Intelligence, Figma Snapshot or MemoriaViva until each is re-decided before 2.0. The features stay
// in the product (their BFF routes keep working); only the way in through the interface is closed.

const HIDDEN_RAIL_BUTTONS = [
  "Prompt Enhancer",
  "Quality Intelligence",
  "Figma Snapshot",
  "MemoriaViva",
] as const;

test.describe("Hidden interface surfaces (#4846) @smoke", () => {
  test("offers no rail button and restores no window for the hidden surfaces", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const memoryEnablementReads: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/memory/enablement") {
        memoryEnablementReads.push(request.method());
      }
    });
    await page.addInitScript(
      ({ argument: { key } }) => {
        window.localStorage.setItem("keiko.locale", "en");
        const window_ = (id: string, type: string, x: number): Record<string, unknown> => ({
          id,
          type,
          x,
          y: 48,
          w: 420,
          h: 420,
          z: 10,
          cfg: {},
          max: false,
        });
        window.localStorage.setItem(
          key,
          JSON.stringify([
            window_("promptEnhancer", "promptEnhancer", 20),
            window_("quality", "quality", 460),
            window_("figma", "figma", 900),
            window_("memoria", "memoria", 1340),
          ]),
        );
      },
      await workspaceStorageArgs(page, { key: "keiko.workspace.v4" }),
    );
    await page.goto("/");

    const rail = page.getByRole("navigation", { name: "Primary workspace navigation" });
    // Positive control: the rail itself is there and still offers the tools that stay.
    await expect(rail.getByRole("button", { name: "Git", exact: true })).toBeVisible();
    for (const name of HIDDEN_RAIL_BUTTONS) {
      await expect(rail.getByRole("button", { name, exact: true })).toHaveCount(0);
    }
    for (const id of ["promptEnhancer", "quality", "figma", "memoria"]) {
      await expect(page.locator(`[data-window-id="${id}"]`)).toHaveCount(0);
    }
    await page.waitForLoadState("networkidle");
    // Hidden MemoriaViva asks the server nothing: no surface reads whether memory is allowed.
    expect(memoryEnablementReads).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
