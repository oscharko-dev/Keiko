export function assertProjection(value: object, input: object): void;
export function assertPrivate(rows: readonly object[], inputs: readonly object[]): void;
export function inspectIndex(stateDir: string, input: object): void;
export function inspectPurgedIndex(stateDir: string, input: { id: string; marker: string }): void;
