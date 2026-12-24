export function activationEvidence(
  rows: unknown[],
  previous: string,
  current: string,
  sent: readonly { readonly correlationId: string; readonly modelId: string }[],
  settings: readonly { readonly correlationId: string; readonly modelId: string }[],
): void;
export function assertActive(expected: boolean, observed: boolean): void;
export function assertRestoredModelAnswer(content: unknown, expected: string): void;
