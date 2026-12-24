interface Proof {
  id: string;
  passed: boolean;
}
export function candidateProof(all: unknown, selected: unknown, result: unknown): Proof;
export function findingReport(
  catalogue: unknown,
  all: unknown,
  receipts: unknown[],
  version: string,
  candidate?: Proof,
): {
  issue: number;
  named: boolean;
  calibrated: boolean;
  candidatePassed: boolean;
  proved: boolean;
}[];
export function rejectStaleCalibration<Receipt extends { labVersion: string }>(
  receipts: readonly Receipt[],
  report: (stale: readonly Receipt[]) => unknown,
): Promise<"none" | "passed">;
