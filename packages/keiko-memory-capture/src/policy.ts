// Sensitivity classification + per-call policy decisions for keiko-memory-capture.
//
// Sensitivity is a SOURCE-side label (lives on MemoryProvenance per ADR-0019 contracts) — once
// assigned, the audit and retention layers honour it without re-classifying. This module's job
// is therefore two-fold:
//
//   1. Pick the initial sensitivity for a body. Only the secret floor's structural identifier
//      check (checksummed IBANs, tax and card numbers in secret-patterns.ts) marks a body
//      `confidential`. Owner decisions 33 and 34 (#4205, 2026-12-17) removed the marker words
//      ("confidential", "vertraulich", …) and the email and phone shapes: deciding what is worth
//      remembering belongs to the model, and memory keeps no content filter beyond secrets.
//   2. Decide whether the resulting candidate must be gated behind explicit user approval before
//      it can land in storage. ANY non-public sensitivity flips the approval flag — `confidential`
//      requires a confirmation prompt; `restricted` is rejected upstream (see capture.ts).

import type { MemorySensitivity } from "@oscharko-dev/keiko-contracts/memory";
import { looksLikeEuDePii } from "./secret-patterns.js";

interface ApplyPolicyInput {
  readonly defaultSensitivity?: MemorySensitivity;
}

export interface PolicyDecision {
  readonly sensitivity: MemorySensitivity;
  readonly requiresApproval: boolean;
}

// Returns the sensitivity class for `body`. `defaultSensitivity` is the floor for benign text —
// it never DEMOTES a body that triggered a marker. `"restricted"` is intentionally NOT a valid
// default: a deployment that wants every capture to require approval should pass
// `"confidential"`. `applyPolicy` enforces this with a thrown CaptureRejection-style error.
export function classifySensitivity(
  body: string,
  defaultSensitivity: MemorySensitivity = "public",
): MemorySensitivity {
  return looksLikeEuDePii(body) ? "confidential" : defaultSensitivity;
}

// Returns the policy decision for `body`: sensitivity + whether downstream must show an approval
// prompt. `restricted` is reserved for caller-side rejection (see capture.ts) — passing it as
// the default would silently swallow the rejection path here, so we throw a programmer-error.
export function applyPolicy(body: string, options: ApplyPolicyInput = {}): PolicyDecision {
  if (options.defaultSensitivity === "restricted") {
    throw new Error(
      "policy.defaultSensitivity must not be 'restricted'; capture rejects restricted candidates upstream",
    );
  }
  const sensitivity = classifySensitivity(body, options.defaultSensitivity);
  return { sensitivity, requiresApproval: sensitivity !== "public" };
}
