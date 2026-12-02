import type { AtlassianTargetAdmission } from "./targetAdmission.js";

export type AtlassianCredentialReflectionReason =
  "reflected-secret" | "spelling-overflow" | "unsupported-secret" | "scan-budget-exhausted";

export interface AtlassianHttpActivity {
  readonly recordTargetAdmission: (
    correlationId: string,
    source: "saved-data-center" | "default-public",
    outcome: "admitted" | "blocked" | "failed",
    addressClass: AtlassianTargetAdmission["addressClass"] | undefined,
  ) => void;
  readonly recordCredentialReflection: (
    correlationId: string,
    status: number,
    reason: AtlassianCredentialReflectionReason,
    count: number,
  ) => void;
}

export type AtlassianHttpDiagnosticReporter = (correlationId: string, error: unknown) => void;
