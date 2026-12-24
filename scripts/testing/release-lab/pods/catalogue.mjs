import { join } from "node:path";
import { expect } from "@playwright/test";
import { isClientDiagnosticKnowledgeCatalog } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { logRows } from "../chat/draft-evidence.mjs";
import { openChat } from "../chat/session.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";

const counts = {
  podCount: 1,
  readyPodCount: 0,
  setCount: 0,
  boundCount: 0,
  missingCount: 0,
  notReadyCount: 0,
};

export function assertPicker(row, pod) {
  check(
    row.level === "warn" &&
      row.correlationId &&
      row.loss === "none" &&
      row.completeness === "complete",
    "pod-picker-line",
  );
  const values = Object.fromEntries(Object.keys(counts).map((key) => [key, row[key]]));
  check(
    isClientDiagnosticKnowledgeCatalog(values) &&
      Object.entries(counts).every(([key, count]) => values[key] === count),
    "pod-picker-counts",
  );
  check(
    ![pod.id, pod.displayName, pod.storageReference]
      .filter(Boolean)
      .some((value) => JSON.stringify(row).includes(value)),
    "pod-picker-identity",
  );
}

export async function rejectPickerLoss(row, pod) {
  for (const key of Object.keys(counts))
    await mustReject("pod-picker-counts", () => assertPicker({ ...row, [key]: row[key] + 1 }, pod));
  await mustReject("pod-picker-identity", () =>
    assertPicker({ ...row, extra: { name: pod.displayName } }, pod),
  );
}

async function observeUnavailablePicker(chat, pod, root) {
  const picker = chat.region.getByLabel("Grounding mode");
  await picker.click();
  await expect(chat.page.getByRole("listbox")).toBeVisible();
  const rows = () =>
    logRows(join(root, "state")).filter((row) => row.op === "client.knowledge-catalog.unavailable");
  // Until the catalogue read settles, the option is absent for the wrong reason.
  await expect.poll(() => rows().length).toBeGreaterThan(0);
  await expect(
    chat.page.getByRole("option", { name: "Knowledge Pod: " + pod.displayName }),
  ).toHaveCount(0);
  for (const row of rows()) {
    assertPicker(row, pod);
    await rejectPickerLoss(row, pod);
  }
}

export async function unavailablePicker(session, pod, root) {
  const chat = await openChat(session, "Pending documents");
  await withCaseCleanup(observeUnavailablePicker(chat, pod, root), () => chat.page.close());
}
