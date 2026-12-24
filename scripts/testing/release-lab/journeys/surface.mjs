import { runAxe, seriousOrCritical } from "../../../../tests/e2e/support/axe.ts";
import { mustReject } from "../desktop/proof.mjs";
import { clientHealth } from "./observations.mjs";

// Count unexpected events from navigation onwards. Never collect the text of an exception.
export function observePage(page) {
  const totals = { errors: 0, consoleErrors: 0 };
  page.on("pageerror", () => {
    totals.errors += 1;
  });
  page.on("console", (event) => {
    if (event.type() === "error") totals.consoleErrors += 1;
  });
  return async () => {
    const violations = seriousOrCritical(await runAxe(page, "body")).length;
    clientHealth({ ...totals, violations });
  };
}

export async function assertBrokenDialogIsCaught(page, scan) {
  await page.evaluate(() => {
    const dialog = globalThis.document.createElement("dialog");
    dialog.id = "lab-dialog";
    dialog.append(globalThis.document.createElement("button"));
    globalThis.document.body.append(dialog);
    dialog.showModal();
  });
  try {
    await mustReject("accessibility", scan);
  } finally {
    await page.locator("#lab-dialog").evaluate((element) => element.remove());
  }
  await scan();
}

export async function assertPageErrorIsCaught(page, scan) {
  await Promise.all([
    page.waitForEvent("pageerror"),
    page.evaluate(() =>
      globalThis.queueMicrotask(() => {
        throw new Error("release lab control");
      }),
    ),
  ]);
  await mustReject("page-error", scan);
}
