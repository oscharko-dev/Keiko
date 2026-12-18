import { describe, expect, it } from "vitest";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { memoryTextSecretEgressRejectionReason } from "@oscharko-dev/keiko-memory-capture";
import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import { memoryCapturePolicyForDeps } from "./memory-capture-policy.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore } from "./store/index.js";

function deps(overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: createInMemoryEvidenceStore(),
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    ...overrides,
  };
}

describe("memory category denylist provisioning", () => {
  // Owner decisions 33 and 34 (#4205, 2026-12-17): Keiko ships no built-in health or third-party
  // phrase categories; only a deployment's own configured categories refuse a body.
  it("ships no built-in denied categories", () => {
    const policy = memoryCapturePolicyForDeps(deps());
    expect(policy.deniedCategoryMatchers).toBeUndefined();
    expect(memoryTextSecretEgressRejectionReason("The medical record changed.", policy)).toBeNull();
    expect(
      memoryTextSecretEgressRejectionReason("My colleague is moving teams.", policy),
    ).toBeNull();
  });

  it("applies a deployment's own configured category", () => {
    const memoryDeniedCategoryMatchers = [
      { category: "deployment-specific", matchers: [/\brestricted fixture category\b/iu] },
    ];
    const policy = memoryCapturePolicyForDeps(deps({ memoryDeniedCategoryMatchers }));
    expect(
      memoryTextSecretEgressRejectionReason("A restricted fixture category is present.", policy),
    ).toBe("denied-category");
    expect(
      memoryTextSecretEgressRejectionReason("My colleague is moving teams.", policy),
    ).toBeNull();
  });
});
