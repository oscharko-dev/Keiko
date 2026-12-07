import {
  GIT_DELIVERY_BLOCK_REASONS,
  GIT_DELIVERY_EXECUTION_ERROR_CODES,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import { GIT_PREFLIGHT_FINDING_CODES } from "@oscharko-dev/keiko-contracts/runtime/git-preflight";
import { GIT_SYNC_OUTCOMES } from "@oscharko-dev/keiko-contracts/runtime/git-sync";
import { ACTIVITY_LOG_OPERATION_REGISTRY } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { GIT_PUBLISH_REJECTION_REASONS } from "@oscharko-dev/keiko-tools";
import { describe, expect, it } from "vitest";

function fieldValues(op: string, field: string): readonly string[] {
  const operation = ACTIVITY_LOG_OPERATION_REGISTRY.find((entry) => entry.op === op);
  const values = (operation?.fields as Record<string, { readonly values?: readonly string[] }>)[
    field
  ]?.values;
  if (values === undefined) throw new Error(`${op}.${field} declares no closed values`);
  return values;
}

// The chat.git.write line restates the reasons of the owners whose results it settles. A value an
// owner adds and this line does not declare is recorded as `other`, and the person reads a generic
// sentence; this pin makes such a value fail here instead (#4644 review).
describe("chat.git.write declares every reason its producers settle with", () => {
  const declared = new Set([
    ...fieldValues("chat.git.write", "reason"),
    ...fieldValues("chat.git.write", "kernelReason"),
  ]);
  // `unknown` reports the kernel's own result unchanged; `destination-changed` settles as
  // `changed-since-review`, the refusal a remote re-pointed while the card was open gives.
  const settledElsewhere = new Set(["unknown", "destination-changed"]);

  it.each([
    ["the Git Delivery policy block reasons", GIT_DELIVERY_BLOCK_REASONS],
    ["the preflight finding codes", GIT_PREFLIGHT_FINDING_CODES],
    ["the execution error codes", GIT_DELIVERY_EXECUTION_ERROR_CODES],
    ["the sync outcomes", GIT_SYNC_OUTCOMES],
    ["the publish rejection reasons", GIT_PUBLISH_REJECTION_REASONS],
    ["the initialization outcomes", fieldValues("git.repository.initialize", "outcome")],
  ])("%s", (_owner, values: readonly string[]) => {
    const missing = values.filter((value) => !declared.has(value) && !settledElsewhere.has(value));
    expect(missing).toEqual([]);
  });
});
