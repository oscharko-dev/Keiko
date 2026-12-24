import { isDeepStrictEqual } from "node:util";
import { expect } from "@playwright/test";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { check, mustReject } from "../desktop/proof.mjs";

export const capsules = "/api/local-knowledge/capsules";
const share = /\b(?:share|sharing|publish|invite)\b/iu;

async function localSurface(view) {
  const count = await view.getByText(share).count();
  const button = await view.getByRole("button", { name: share }).count();
  const option = await view.getByRole("menuitem", { name: share }).count();
  check(count + button + option === 0, "pod-sharing");
}

/** @public Named assertion bound by the release-lab contract inventory. */
export async function assertNameOnly(dialog) {
  const inputs = dialog.locator(
    'input:not([type="hidden"]),textarea,select,[role="combobox"],[role="switch"],[contenteditable="true"]',
  );
  check((await inputs.count()) === 1, "pod-extra-input");
  await expect(dialog.getByRole("textbox", { name: "Knowledge Pod display name" })).toBeVisible();
  await localSurface(dialog);
}

async function rejectControl(dialog, tag, code) {
  const control = await dialog.evaluateHandle((target, name) => {
    const field = target.ownerDocument.createElement(name);
    field.type = name === "input" ? "checkbox" : "button";
    field.setAttribute("aria-label", "Share this pod");
    target.appendChild(field);
    return field;
  }, tag);
  try {
    await mustReject(code, () => assertNameOnly(dialog));
  } finally {
    await control.evaluate((element) => element.remove());
    await control.dispose();
  }
}

// Visible fault injection is confined to this unsubmitted dialog.
/** @public Named assertion bound by the release-lab contract inventory. */
export async function rejectSharing(dialog) {
  await rejectControl(dialog, "input", "pod-extra-input");
  await rejectControl(dialog, "button", "pod-sharing");
}

export function assertCreated(input, pod, displayName) {
  check(isDeepStrictEqual(input, { displayName }), "pod-creation-overrides");
  check(
    pod.id &&
      pod.displayName === displayName &&
      pod.lifecycleState === "draft" &&
      pod.sourceIds.length === 0,
    "pod-state",
  );
  check(
    pod.modelUsePolicy.mode === "standard" &&
      isDeepStrictEqual(pod.modelUsePolicy, standardPodModelUsePolicy()),
    "pod-default",
  );
}

export async function detail(page, id) {
  const result = await page.request.get(capsules + "/" + encodeURIComponent(id));
  check(result.ok(), "pod-read");
  return result.json();
}

async function assertLocalMenu(page, name) {
  await page.getByRole("button", { name: "Back to all Knowledge Pods", exact: true }).click();
  const item = page.getByRole("article", { name: "Knowledge Pod: " + name, exact: true });
  await expect(item).toBeVisible();
  await localSurface(item);
  await item.getByRole("button", { name: "More for " + name, exact: true }).click();
  const menu = item.getByRole("menu");
  await expect(menu).toBeVisible();
  await localSurface(menu);
  await page.keyboard.press("Escape");
}

export async function createLocalPod(page, displayName) {
  const rail = page.getByRole("button", { name: "Knowledge Pods", exact: true });
  if ((await rail.getAttribute("aria-pressed")) !== "true") await rail.click();
  await expect(page.getByRole("heading", { name: "Knowledge Pods", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Create pod", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Documents/u }).click();
  const dialog = page.getByRole("dialog", { name: "Create Knowledge Pod" });
  await expect(dialog).toBeVisible();
  await assertNameOnly(dialog);
  await rejectSharing(dialog);
  const submit = dialog.getByRole("button", { name: "Create Knowledge Pod" });
  await submit.click();
  await expect(dialog.getByRole("alert")).toHaveText("Pod display name is required.");
  await dialog.getByLabel("Knowledge Pod display name").fill("  " + displayName + "  ");
  const [created] = await Promise.all([
    page.waitForResponse(
      (item) => item.request().method() === "POST" && item.url().endsWith(capsules),
    ),
    submit.click(),
  ]);
  check(created.status() === 201, "pod-create");
  const { capsule } = await created.json();
  const input = created.request().postDataJSON();
  assertCreated(input, capsule, displayName);
  await rejectOverride(input, capsule, displayName);
  await expect(page.getByRole("heading", { name: displayName, exact: true })).toBeVisible();
  await assertLocalMenu(page, displayName);
  const stored = await detail(page, capsule.id);
  assertCreated(input, stored.capsule, displayName);
  return capsule;
}

export async function rejectOverride(input, capsule, displayName) {
  await mustReject("pod-creation-overrides", () =>
    assertCreated({ ...input, modelUsePolicy: capsule.modelUsePolicy }, capsule, displayName),
  );
}
