import { join } from "node:path";
import { expect } from "@playwright/test";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import { mockBarrier } from "./mock-barrier.mjs";
import { activePicker, rejectInactive } from "./picker.mjs";

async function open(page, id) {
  await page.goto("/");
  const settings = page.getByRole("region", { name: /^Settings/u });
  await expect(page.locator("main.workspace")).toBeVisible();
  const toggle = page.getByRole("button", { name: "Settings", exact: true });
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  await expect(settings).toBeVisible();
  const status = settings.getByTestId("model-status-" + id);
  await expect(status).toBeVisible();
  return {
    status,
    row: settings
      .locator("li[data-model-row]")
      .filter({ has: page.getByTestId("model-status-" + id) }),
  };
}

function assertReleased(status) {
  check(status === 200, "deactivation-denied");
}

async function checkRace(page, barrier, row) {
  const { state, modelId } = barrier;
  const ready = page.waitForResponse(
    (item) => item.url().endsWith("/api/gateway/readiness") && item.request().method() === "POST",
  );
  // The click or the race below may fail first. The awaited read at the end still reports it.
  void ready.catch(() => undefined);
  state.held = true;
  try {
    await row.getByRole("button", { name: "Check again", exact: true }).click();
    await expect.poll(() => state.arrived).toBe(true);
    const conflict = await page.request.post("/api/gateway/readiness/deactivation", {
      headers: { "X-Keiko-CSRF": "1" },
      data: { modelId },
    });
    check(conflict.status() === 409, "deactivation-race");
    await mustReject("deactivation-denied", () => assertReleased(conflict.status()));
  } finally {
    barrier.release();
  }
  check((await ready).ok(), "running-check-failed");
}

export async function rejectDuringCheck(page, barrier) {
  const { status, row } = await open(page, barrier.modelId);
  check(barrier.state.count === 0, "unexpected-startup-probe");
  await row.getByRole("button", { name: "Activate", exact: true }).click();
  await expect(status).toHaveText(/^Active/u, { timeout: 30000 });
  check(barrier.state.count > 0, "missing-activation");
  await checkRace(page, barrier, row);
  await expect(status).toHaveText(/^Active/u);
}

export async function acceptAfterCheck(desktop, barrier) {
  const { page } = desktop;
  const before = barrier.state.count;
  // Opening the Chat in another tab can replace the saved window layout.
  await page.bringToFront();
  const { row } = await open(page, barrier.modelId);
  await row.getByRole("button", { name: "More actions for " + barrier.modelId }).click();
  const [response] = await Promise.all([
    page.waitForResponse((item) => item.url().endsWith("/api/gateway/readiness/deactivation")),
    page.getByRole("menuitem", { name: "Deactivate", exact: true }).click(),
  ]);
  assertReleased(response.status());
  await expect(row.getByRole("button", { name: "Activate", exact: true })).toBeVisible();
  await desktop.restart();
  const { status } = await open(page, barrier.modelId);
  await expect(status).toHaveText(/^Not active/u);
  check(before === barrier.state.count, "deactivation-sent-probe");
}

async function exerciseDeactivation(desktop, barrier, root, theme) {
  await rejectDuringCheck(desktop.page, barrier);
  await expect(desktop.page.locator("html")).toHaveAttribute("data-theme", theme);
  const before = barrier.state.count;
  const selected = await activePicker(desktop, barrier.modelId, root, theme);
  await acceptAfterCheck(desktop, barrier);
  await rejectInactive(selected, barrier.modelId);
  check(before === barrier.state.count, "picker-started-probe");
}

async function runDeactivation({ root, artifact, theme }, barrier, stateDir) {
  const desktop = await startInstalledDesktop({
    artifact,
    theme,
    stateDir,
    configPath: barrier.configPath,
  });
  return withCaseCleanup(exerciseDeactivation(desktop, barrier, root, theme), () => desktop.stop());
}

export async function deactivation(options) {
  const { root } = options;
  const barrier = await mockBarrier(root);
  const stateDir = join(root, "state");
  await withCaseCleanup(runDeactivation(options, barrier, stateDir), () => barrier.stop());
  const lines = logRows(stateDir).filter((item) => item.op === "gateway.readiness.deactivation");
  check(
    lines.length === 2 &&
      lines[0].outcome === "check-running" &&
      lines[1].outcome === "deactivated",
    "deactivation-history",
  );
  check(
    lines.every(
      (row) => row.correlationId && row.loss === "none" && row.completeness === "complete",
    ),
    "deactivation-evidence",
  );
  return { status: "passed", negativeControl: "passed" };
}
