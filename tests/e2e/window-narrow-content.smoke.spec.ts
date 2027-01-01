// Window content at the narrowest sizes the workspace allows (#4894).
//
// Two windows lost part of their text there: the Relationships inspector kept 80px beside a fixed
// 280px list, and the Workspace Trust heading broke a German word in the middle. Only a real layout shows either, so this journey renders both windows at their minimum
// width with the longest shipped copy (German) and measures them.
//
// Tagged @smoke so every engine in the required browser lanes proves the layout.

import { expect, test, type Locator, type Page } from "@playwright/test";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

async function openSeededWindow(page: Page, type: string, width: number): Promise<Locator> {
  const windows = [
    { id: "narrow-window", type, x: 80, y: 24, w: width, h: 520, z: 10, cfg: {}, max: false },
  ];
  await page.addInitScript(
    ({ argument, storageKeys }) => {
      window.localStorage.setItem("keiko.locale", "de");
      window.localStorage.setItem(storageKeys.workspace, JSON.stringify(argument));
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, windows),
  );
  await page.goto("/");
  const frame = page.locator('.window[data-window-id="narrow-window"]');
  await expect(frame).toBeVisible({ timeout: 30_000 });
  return frame;
}

const ENDPOINT_ID = "0123456789abcdef0123456789";
const RELATIONSHIP = {
  id: `rel-${ENDPOINT_ID}`,
  type: "reads-context",
  lifecycle: "active",
  // A path and an id without a break opportunity: the longest values a real endpoint carries.
  source: { kind: "workspace-path", id: "src/components/relationship_inspector_panel_helpers.ts" },
  target: { kind: "knowledge-capsule", id: `capsule_${ENDPOINT_ID.repeat(4)}` },
  schemaVersion: "1",
  workspaceId: "e2e",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  etag: 1,
};

// What the walk of the shown relationship answers: it always holds that relationship with both of its
// endpoints, and here one more relationship to a third endpoint, which is the impact.
const IMPACTED = {
  ...RELATIONSHIP,
  id: `rel-next-${ENDPOINT_ID}`,
  source: RELATIONSHIP.target,
  target: { kind: "workspace-path", id: "src/components/relationship_impact_card_of_the_panel.ts" },
};
const DEPENDENCIES = {
  rootRelationshipId: RELATIONSHIP.id,
  depthReached: 2,
  truncated: false,
  relationships: [RELATIONSHIP, IMPACTED],
  endpoints: [RELATIONSHIP.source, RELATIONSHIP.target, IMPACTED.target],
};

const HEALTH = {
  checkedAt: 1_760_000_000_000,
  truncated: false,
  totals: { active: 1, stale: 1 },
  findings: {
    orphanedEndpoints: [RELATIONSHIP.target],
    orphanedEndpointsTruncated: false,
    staleRelationships: [{ ...RELATIONSHIP, lifecycle: "stale" }],
    staleRelationshipsTruncated: false,
    blockedRelationships: [],
    failedRelationships: [],
    invalidReferences: [],
    cycleParticipants: [],
  },
};

// One stored relationship, so the list has a row and the inspector has something to show. Only the
// API is stubbed; the window renders its real panes.
async function stubRelationships(page: Page): Promise<void> {
  await page.route("**/api/relationships**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/relationships") {
      await route.fulfill({ json: { entries: [RELATIONSHIP], truncated: false } });
    } else if (path === "/api/relationships/health") {
      await route.fulfill({ json: HEALTH });
    } else if (path === `/api/relationships/${RELATIONSHIP.id}`) {
      await route.fulfill({ json: { relationship: RELATIONSHIP } });
    } else if (path.endsWith("/dependencies")) {
      await route.fulfill({ json: { report: DEPENDENCIES } });
    } else if (path.endsWith("/explain")) {
      await route.fulfill({ json: { decision: { allowed: true, reasons: [] }, lifecycle: [] } });
    } else {
      await route.fulfill({ status: 404, json: {} });
    }
  });
}

/** What a person cannot read without scrolling sideways, or reads broken in the middle of a word. */
async function unreadable(frame: Locator): Promise<readonly string[]> {
  return frame.evaluate((node) => {
    const found = [...node.querySelectorAll("div")]
      .filter((div) => /auto|scroll/u.test(getComputedStyle(div).overflowX))
      .filter((div) => div.scrollWidth > div.clientWidth + 1)
      .map((div) => `sideways ${String(div.scrollWidth)} of ${String(div.clientWidth)}`);
    const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let text = texts.nextNode(); text !== null; text = texts.nextNode()) {
      // Hyphenated words and ids may wrap; a plain word must stay on one line.
      for (const match of (text.textContent ?? "").matchAll(/(?<!\S)\p{L}+(?!\S)/gu)) {
        const range = document.createRange();
        range.setStart(text, match.index);
        range.setEnd(text, match.index + match[0].length);
        const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)));
        if (lines.size > 1) found.push(`broken word ${match[0]}`);
      }
    }
    return found;
  });
}

/** How far the window's body scrolls although its panes scroll on their own: a second scrollbar. */
async function windowOverscroll(frame: Locator): Promise<number> {
  return frame
    .locator(".win-body")
    .evaluate((body) => Math.max(0, body.scrollHeight - body.clientHeight));
}

for (const width of [360, 700]) {
  test(`Relationships window at ${String(width)}px @smoke — list and inspector stay readable`, async ({
    page,
  }) => {
    await stubRelationships(page);
    const frame = await openSeededWindow(page, "relationships", width);
    await expect(frame.getByText(/eine Beziehung aus der Liste/u)).toBeVisible();
    expect(await unreadable(frame)).toEqual([]);

    const row = frame.locator(".rel-row").first();
    const listPane = row.locator('xpath=ancestor::div[contains(@class, "cmpListPane")]');
    const before = await listPane.boundingBox();
    const explanation = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/relationships/${RELATIONSHIP.id}/explain`,
    );
    await row.click();
    expect((await explanation).ok()).toBe(true);
    await expect(frame.getByText("Kardinalität")).toBeVisible();
    // The clicked row stays where it was: selecting never resizes the list.
    expect(await listPane.boundingBox()).toEqual(before);
    // Read apart from the width: a headless Chromium draws no scrollbar that would take it.
    expect(await windowOverscroll(frame)).toBe(0);
    expect(await unreadable(frame)).toEqual([]);

    await frame.getByTestId("view-impact-btn").click();
    for (const direction of ["impact-downstream", "impact-upstream"]) {
      const impact = frame.getByTestId(direction);
      await expect(impact.getByText(`workspace-path: ${IMPACTED.target.id}`)).toBeVisible();
      await impact.locator("summary").click();
      await expect(impact.getByRole("button")).toBeVisible();
    }
    expect(await unreadable(frame)).toEqual([]);

    await frame.getByRole("button", { name: /health|integrität|graph/iu }).click();
    await expect(frame.getByText(/Geprüft am/u)).toBeVisible();
    expect(await unreadable(frame)).toEqual([]);
    expect(await windowOverscroll(frame)).toBe(0);
  });
}

test("narrow Workspace Trust window @smoke — the heading keeps its word whole", async ({
  page,
}) => {
  const frame = await openSeededWindow(page, "workspaceTrust", 320);
  const heading = frame.locator("#workspace-trust-panel-title");
  await expect(heading).toHaveText("Arbeitsbereichsvertrauen");

  const lines = await heading.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getClientRects().length;
  });

  expect(lines).toBe(1);
});
