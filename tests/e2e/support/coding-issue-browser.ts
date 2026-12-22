import { workspaceStorageArgs } from "./workspace-storage.js";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts";
import { pairBrowserPage } from "./browser-pairing.js";
import { functionalChatModelId } from "../../../packages/keiko-server/src/test-support/functional-bff-server.js";
import { activateChatModel } from "./chat-model-activation.js";

export async function openCodingIssueWorkbench(
  page: Page,
  input: {
    readonly repository: string;
    readonly windowId: string;
    readonly launcherSecret: string;
  },
): Promise<void> {
  const { repository, windowId, launcherSecret } = input;
  // The storage keys and the model activation are human routes: pair first (#4673).
  await pairBrowserPage(page, launcherSecret);
  await page.addInitScript({ path: createRequire(import.meta.url).resolve("axe-core/axe.min.js") });
  await page.addInitScript(
    ({ argument: { root, windowId }, storageKeys }) => {
      localStorage.setItem("keiko.theme", "dark");
      localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: windowId,
            type: "coding",
            x: 40,
            y: 48,
            w: 1120,
            h: 900,
            z: 10,
            zoom: 1,
            cfg: { repositoryPath: root },
            max: false,
          },
        ]),
      );
    },
    await workspaceStorageArgs(page, { root: repository, windowId: windowId }),
  );
  // The journey's model starts inactive, as every chat model of a fresh server does; a person
  // activates it in Settings > Models before the Workbench offers Start (ADR-0171 D2).
  await activateChatModel(page.request, functionalChatModelId());
  await page.goto("/");
  await expect(page.locator('section[aria-label="Coding Workbench"][data-state]')).toBeVisible();
}

export async function expectUnpairedApprovalReview(
  request: APIRequestContext,
  runId: string | undefined,
): Promise<void> {
  if (!runId) throw new Error("Expected a run id for the approval review refusal");
  const response = await request.get(`/api/coding-workbench/runtime/runs/${runId}/approval-review`);
  const correlationId = response.headers()["x-keiko-correlation-id"];
  expect(response.status()).toBe(401);
  expect(correlationId).toBeTruthy();
  expect(await response.json()).toEqual({
    error: {
      code: "BROWSER_SESSION_REQUIRED",
      message: "Connect a browser to use this route.",
      correlationId,
    },
  });
}

export async function selectCodingIssueMode(page: Page, mode: CodingWorkbenchMode): Promise<void> {
  const names = {
    "governed-assist": /Ask for approval/u,
    "supervised-coding": /Supervised workspace/u,
    "autonomous-delivery": /Full access/u,
  };
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("region", { name: /^Settings/u })
    .getByRole("button", { name: "Security", exact: true })
    .click();
  await page.getByRole("radio", { name: names[mode] }).click();
  await expect(page.getByRole("radio", { name: names[mode] })).toBeChecked();
  await page.getByRole("button", { name: "Close Settings window", exact: true }).click();
}
