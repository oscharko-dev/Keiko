export function critical(register: object): { id: string }[];
export function judgment(
  entry: object,
  automated: boolean,
  today: string,
): { id: string; current: boolean; automated: boolean; passed: boolean };
export function distinguish(entry: object): Promise<void>;
export function runGate(args: readonly string[], timeout?: number): boolean;
export function smokeUsearch(file: string, version: string): void;
export function gateState(
  id: string,
  scripts: Readonly<Record<string, string>>,
  run?: (args: readonly string[]) => boolean,
): boolean;
export function approvedCheckoutRun(run: object, target: object, commit: object): void;
export function requiredCheckoutSteps(job: object, names: readonly string[]): void;
export function allPassed(rows: readonly { passed: boolean }[]): boolean;
export function rehearsal(
  run?: (args: readonly string[]) => boolean,
  calibrate?: (entry: object) => object,
): Promise<{ passed: boolean; rows: { id: string; automated: boolean; passed: boolean }[] }>;
