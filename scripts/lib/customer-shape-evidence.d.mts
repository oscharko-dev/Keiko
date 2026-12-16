// Type-only bridge for the native TS fixture to share the qualification script's wire checks.
export interface NpmRuntimeRunStartRejection {
  readonly status: number;
  readonly code?: string;
}

export function assertCustomerShapeModelActivation(
  status: number,
  modelId: string,
  readBody: () => unknown,
): Promise<void>;

export function assertNpmRuntimeRunStart(
  status: number,
  readBody: () => unknown,
  recordRejection: (rejection: NpmRuntimeRunStartRejection) => void,
): Promise<void>;
