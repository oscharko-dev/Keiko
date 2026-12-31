interface ReviewedControl {
  readonly name: string;
  readonly accepted: boolean;
  readonly problems: readonly string[];
}
interface AuditResult {
  readonly obligations: number;
  readonly trackedHigh: readonly string[];
  readonly problems: string[];
}
export function report(
  controls: { readonly reviewedSourceControls: () => readonly ReviewedControl[] },
  audit?: () => AuditResult,
): void;
