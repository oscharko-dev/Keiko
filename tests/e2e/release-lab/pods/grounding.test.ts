import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { expect, it } from "vitest";
import {
  assertCreated,
  rejectOverride,
} from "../../../../scripts/testing/release-lab/pods/create.mjs";
import {
  assertBoth,
  assertPreviewWorkerType,
  assertReady,
} from "../../../../scripts/testing/release-lab/pods/grounding.mjs";

it("LAB-0012 refuses a client choice of policy and an incorrect stored default", async () => {
  const input = { displayName: "Shipments" };
  const capsule = {
    ...input,
    id: "collection",
    sourceIds: [],
    lifecycleState: "draft",
    modelUsePolicy: standardPodModelUsePolicy(),
  };
  assertCreated(input, capsule, input.displayName);
  await rejectOverride(input, capsule, input.displayName);
  for (const delta of [{ mode: "standard", operations: {} }, { mode: "sealed" }]) {
    expect(() => {
      assertCreated(input, { ...capsule, modelUsePolicy: delta }, input.displayName);
    }).toThrow("pod-default");
  }
});

it("LAB-0012 rejects a module worker served as binary data after a successful response", () => {
  assertPreviewWorkerType("text/javascript; charset=utf-8");
  for (const value of ["application/octet-stream", "text/html", null]) {
    expect(() => {
      assertPreviewWorkerType(value);
    }).toThrow("pod-preview-worker-mime");
  }
});

it("LAB-0012 demands complete indexing even when the job reports success", () => {
  const health = {
    documentCount: 2,
    chunkCount: 4,
    vectorCount: 4,
    failedDocuments: 0,
    skippedDocuments: 0,
    unsupportedDocuments: 0,
  };
  const snapshot = {
    capsule: { lifecycleState: "ready" },
    health,
    indexingJobs: [{ status: "succeeded" }],
  };
  assertReady(snapshot, 2);
  for (const delta of [
    { documentCount: 1 },
    { vectorCount: 3 },
    { chunkCount: 0 },
    { skippedDocuments: 1 },
    { failedDocuments: 1 },
    { unsupportedDocuments: 1 },
  ]) {
    expect(() => {
      assertReady({ ...snapshot, health: { ...health, ...delta } }, 2);
    }).toThrow();
  }
  expect(() => {
    assertReady({ ...snapshot, indexingJobs: [{ status: "cancelled" }] }, 2);
  }).toThrow("pod-job");
});

it("LAB-0012 refuses a complete looking answer with the same fact twice", () => {
  const witnesses = [{ witness: "FIRST" }, { witness: "SECOND" }];
  assertBoth("FIRST / SECOND", witnesses);
  expect(() => {
    assertBoth("FIRST / FIRST", witnesses);
  }).toThrow("pod-missing-fact");
  expect(() => {
    assertBoth("FIRST", [{ witness: "FIRST" }, { witness: "FIRST" }]);
  }).toThrow("invalid-witnesses");
});
