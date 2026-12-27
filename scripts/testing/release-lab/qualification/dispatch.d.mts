interface Plan {
  id: string;
  driver: string;
  model: string;
  ui: boolean;
  evidenceKind?: string;
}
type CaseTheme = "light" | "dark";
interface CaseResults {
  passed: boolean;
  rows: (Plan & { theme?: CaseTheme; status: string; failureCode?: string })[];
}
type Exercise = (
  plan: Plan,
  options: {
    theme?: CaseTheme;
    root: string;
    configPath?: string;
    modelCredentials?: Record<string, string>;
    env?: Record<string, string>;
  },
) => Promise<unknown>;
export function cases(): Plan[];
export function validateReleaseSelection(ids: string[]): void;
export function runCases(ids: string[], options: object, exercise?: Exercise): Promise<CaseResults>;
export function nativeFolderCases(
  ids: string[],
  evidence: string,
  exercise: Exercise,
): Promise<CaseResults>;
export function validateInputs(values: object, options?: { release?: boolean }): void;
