import { expect, type Page } from "@playwright/test";
import type {
  CodingWorkbenchCodexAuthStatus,
  CodingWorkbenchExecutionLocation,
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeStateName,
} from "@oscharko-dev/keiko-contracts";
import { createRuntimeFixture } from "./coding-workbench-live-runtime-fixtures.js";
import { installRuntimeRoutes } from "./coding-workbench-live-runtime-routes.js";

type FixtureAuthStatus = Extract<
  CodingWorkbenchCodexAuthStatus,
  "connected" | "missing" | "expired" | "redistribution-unapproved"
>;

export interface LiveRuntimeFixtureOptions {
  readonly initialState?: CodingWorkbenchRuntimeStateName;
  readonly deploymentCeiling?: CodingWorkbenchMode;
  readonly requestedMode?: CodingWorkbenchMode;
  readonly eventCount?: number;
  readonly authStatus?: FixtureAuthStatus;
  readonly runtimeAvailable?: boolean;
  readonly disconnectStreamOnce?: boolean;
  /** The work locations readiness offers (#4068); absent, readiness names none, as on macOS. */
  readonly executionLocations?: readonly CodingWorkbenchExecutionLocation[] | undefined;
  /** A start the server refuses with this wire code and HTTP 409, before any run exists (#4068). */
  readonly startRefusalCode?: string | undefined;
  /** A recovery Retry the server refuses with this wire code and HTTP 409, before any run (#4698). */
  readonly retryRefusalCode?: string | undefined;
  /** How many selected MCP servers the run's stream reports still starting, after its events. */
  readonly startingMcpServerCount?: number | undefined;
  /**
   * Whether readiness says the runtime serves Pods (#4698 review). Absent, it does not: the fixture
   * runtime is a mapped profile, which carries no Pod tools.
   */
  readonly podTools?: boolean | undefined;
}

export interface LiveRuntimeFixture {
  readonly open: () => Promise<void>;
  readonly openInformation: () => Promise<void>;
  readonly closeInformation: () => Promise<void>;
  readonly requestMode: (label: RegExp) => Promise<void>;
  readonly workbench: ReturnType<Page["locator"]>;
  readonly autonomySettings: ReturnType<Page["locator"]>;
  readonly approvalDecisionCount: () => number;
  readonly editorSnapshotRegistrationCount: () => number;
  readonly streamConnectionCount: () => number;
  readonly assertValidRequests: () => void;
}

export async function installLiveCodingWorkbenchRuntime(
  page: Page,
  options: LiveRuntimeFixtureOptions = {},
): Promise<LiveRuntimeFixture> {
  const fixture = createRuntimeFixture(options);
  await installRuntimeRoutes(page, options, fixture);
  return {
    open: async (): Promise<void> => {
      await page.goto("/");
      const launcher = page.getByRole("button", { name: "Coding Workbench", exact: true });
      const heading = page.getByRole("heading", { name: "Coding Workbench", exact: true });
      // Exact names avoid the window controls; retry only while a pre-hydration click is ignored.
      // The launcher opens one more Workbench per click, so it is clicked only while none is open.
      await expect(launcher).toBeVisible();
      await expect(async () => {
        if ((await heading.count()) === 0) await launcher.click();
        await expect(heading).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
      await expect(heading).toBeVisible({ timeout: 15_000 });
    },
    // The session context (task id · branch · health) and the server-confirmed effective mode
    // moved into an information popover in #3494. Callers that need to assert either fact must
    // reveal them first — this opens the popover and waits until the dialog is present.
    openInformation: async (): Promise<void> => {
      const trigger = page.getByRole("button", { name: "Open Coding Workbench information" });
      await expect(trigger).toBeVisible();
      if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
      await expect(
        page.getByRole("dialog", { name: "Coding Workbench information" }),
      ).toBeVisible();
    },
    // Callers that opened the popover to read a fact must close it before driving the composer —
    // at narrow viewports the popover overlaps the composer and intercepts pointer events, so a
    // subsequent `Start coding run` click times out. Toggle via the trigger; the popover matches
    // the button's `aria-expanded` state.
    closeInformation: async (): Promise<void> => {
      const trigger = page.getByRole("button", { name: "Open Coding Workbench information" });
      if ((await trigger.getAttribute("aria-expanded")) === "true") await trigger.click();
      await expect(page.getByRole("dialog", { name: "Coding Workbench information" })).toBeHidden();
    },
    // #2644 moved the product-wide autonomy modes out of the Workbench into Settings → Security.
    // A request made here must still be answered by the server's clamp, never by the surface that
    // made it, so the tests drive the real control instead of projecting a mode locally.
    // The radio is server-controlled: it only flips once the policy channel confirms the request,
    // so this clicks and lets the caller assert the settled state instead of using check(), which
    // demands an immediate local state change and would mask a projected selection.
    requestMode: async (label: RegExp): Promise<void> => {
      await page.getByRole("button", { name: "Settings" }).click();
      const settings = page.getByRole("region", { name: /^Settings/u });
      await settings.getByRole("button", { name: "Security" }).click();
      await page.getByRole("radio", { name: label }).click();
      await expect(page.getByRole("radio", { name: label })).toBeChecked();
    },
    autonomySettings: page.locator('section[aria-labelledby="settings-autonomy-title"]'),
    workbench: page.locator('section[aria-label="Coding Workbench"][data-state]'),
    approvalDecisionCount: () => fixture.approvalDecisions,
    editorSnapshotRegistrationCount: () => fixture.editorSnapshotRegistrations,
    streamConnectionCount: () => fixture.streamConnections,
    assertValidRequests: (): void => {
      expect(fixture.validationErrors).toEqual([]);
    },
  };
}
