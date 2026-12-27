export declare function assertFiles(
  expected: Record<string, string>,
  observed: Record<string, string>,
): void;
export declare function assertPaths(expected: readonly string[], observed: readonly string[]): void;
export declare function assertLimit(
  response: { status: number; paths?: readonly string[]; code?: string },
  expected: 200 | 400,
  names: readonly string[],
): void;
