// Type-only bridge for the native TS fixture to share the qualification script's wire checks.
import type { CodingWorkbenchRuntimeSnapshot } from "../../packages/keiko-contracts/dist/coding-workbench-runtime-api.js";

export type NpmRuntimeRunStartFailure =
  | { readonly kind: "no-response" }
  | { readonly kind: "invalid-snapshot"; readonly status: 200 }
  | { readonly kind: "http-rejection"; readonly status: number; readonly code?: string };

interface QualificationRunStartResponse {
  readonly status: number;
  readonly requestId: string | null;
  readonly readBody: () => unknown;
}

export function assertCustomerShapeModelActivation(
  status: number,
  modelId: string,
  readBody: () => unknown,
): Promise<void>;

export function assertNpmRuntimeRunStart(
  dispatch: () => Promise<QualificationRunStartResponse>,
  recordFailure: (failure: NpmRuntimeRunStartFailure, requestId: string | undefined) => void,
): Promise<CodingWorkbenchRuntimeSnapshot & { readonly runId: string }>;
