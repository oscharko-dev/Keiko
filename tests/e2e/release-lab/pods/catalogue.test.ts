import { it, expect } from "vitest";
import {
  assertPicker,
  rejectPickerLoss,
} from "../../../../scripts/testing/release-lab/pods/catalogue.mjs";

it("LAB-0012 detects each changed picker count and an identity nested in diagnostics", async () => {
  const pod = {
    id: "private-capsule",
    displayName: "Private title",
    storageReference: "private-folder",
  };
  const row = {
    completeness: "complete",
    loss: "none",
    correlationId: "joined",
    level: "warn",
    podCount: 1,
    readyPodCount: 0,
    setCount: 0,
    boundCount: 0,
    missingCount: 0,
    notReadyCount: 0,
  };
  assertPicker(row, pod);
  await rejectPickerLoss(row, pod);
  for (const delta of [
    { level: "info" },
    { correlationId: "" },
    { loss: "unknown" },
    { completeness: "partial" },
    { boundCount: undefined },
    { extra: { id: pod.id } },
    { extra: { path: pod.storageReference } },
  ]) {
    expect(() => {
      assertPicker({ ...row, ...delta }, pod);
    }).toThrow();
  }
});
