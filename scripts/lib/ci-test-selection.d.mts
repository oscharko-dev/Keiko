export function testPlanScope(packages: readonly string[] | null): string;
export function keepPlatformClassification(
  graph: ReadonlyMap<string, ReadonlySet<string>>,
  paths: readonly string[],
): boolean;
export function coverageSelection(value?: string): string[] | null;
export const ROOT_TEST_GLOB: string;
export const SCRIPT_TEST_GLOB: string;
export const UI_TEST_GLOBS: string[];
export function workspaceTestGlobs(selection: string[] | null): string[];
export function scopedScriptGuards(
  selection: string[] | null,
  complement?: string[] | null,
): readonly string[];
