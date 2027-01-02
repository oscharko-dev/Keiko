import {
  GIT_DELIVERY_BLOCK_REASONS,
  GIT_DELIVERY_EXECUTION_ERROR_CODES,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import { GIT_PREFLIGHT_FINDING_CODES } from "@oscharko-dev/keiko-contracts/runtime/git-preflight";
import {
  GIT_SYNC_BLOCK_REASONS,
  GIT_SYNC_OUTCOMES,
} from "@oscharko-dev/keiko-contracts/runtime/git-sync";
import { ACTIVITY_LOG_OPERATION_REGISTRY } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  GIT_MUTATION_FAILURE_CATEGORIES,
  GIT_PUBLISH_REJECTION_REASONS,
} from "@oscharko-dev/keiko-tools";
import { describe, expect, it } from "vitest";
import { KERNEL_REASON_ERROR_KIND } from "./chatGitWrite.js";
import { CHAT_GIT_PLAN_REASONS, CHAT_GIT_SETTLED_PUBLISH_REJECTIONS } from "./chatGitWritePlans.js";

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
    ...fieldValues("chat.git.write", "syncOutcome"),
    ...fieldValues("chat.git.write", "kernelReason"),
  ]);
  // The planner owns which publish rejections it settles as another result.
  const settledElsewhere = new Set(CHAT_GIT_SETTLED_PUBLISH_REJECTIONS.keys());

  it("keeps the sync-only field to sync outcomes no other owner settles with", () => {
    const reasons = new Set(fieldValues("chat.git.write", "reason"));
    for (const value of fieldValues("chat.git.write", "syncOutcome")) {
      expect(GIT_SYNC_OUTCOMES).toContain(value);
      expect(reasons.has(value)).toBe(false);
    }
  });

  it("keeps every closed field within the registry's bound of 64 values", () => {
    for (const field of ["reason", "syncOutcome", "kernelReason"])
      expect(fieldValues("chat.git.write", field).length).toBeLessThanOrEqual(64);
  });

  it("logs a push that waited for the sign-in as a timeout, not as unknown", () => {
    expect(KERNEL_REASON_ERROR_KIND["sign-in-waiting"]).toBe("timeout");
  });

  it("settles a publish rejection only as a declared reason", () => {
    for (const settled of CHAT_GIT_SETTLED_PUBLISH_REJECTIONS.values())
      if (settled?.reason !== undefined) expect(declared.has(settled.reason)).toBe(true);
  });

  it.each([
    ["the Git Delivery policy block reasons", GIT_DELIVERY_BLOCK_REASONS],
    ["the preflight finding codes", GIT_PREFLIGHT_FINDING_CODES],
    ["the execution error codes", GIT_DELIVERY_EXECUTION_ERROR_CODES],
    // `ChatGitWriteReason` admits only these owners' closed types, so the compiler sends every
    // planner reason through one of these rows.
    ["the planner's own reasons", CHAT_GIT_PLAN_REASONS],
    ["the kernel's failure categories", GIT_MUTATION_FAILURE_CATEGORIES],
    ["the sync block reasons", GIT_SYNC_BLOCK_REASONS],
    ["the sync outcomes", GIT_SYNC_OUTCOMES],
    ["the publish rejection reasons", GIT_PUBLISH_REJECTION_REASONS],
    ["the initialization outcomes", fieldValues("git.repository.initialize", "outcome")],
  ])("%s", (_owner, values: readonly string[]) => {
    const missing = values.filter((value) => !declared.has(value) && !settledElsewhere.has(value));
    expect(missing).toEqual([]);
  });
});
