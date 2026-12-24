export interface Selection {
  success: boolean;
  results: { id: string; passed: boolean }[];
}
export function reconcile(run: unknown): Selection;
export function inventory(report: unknown): Map<string, unknown>;
export function execution(
  catalogue: unknown,
  run: unknown,
): Selection & {
  journeys: { id: string; complete: boolean }[];
  complete: boolean;
};
