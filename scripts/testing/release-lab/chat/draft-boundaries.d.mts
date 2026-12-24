export function draftBoundary(
  encoding: string,
  offset: number,
): { input: string; bytes: number; accepted: boolean };
export function intact(expected: string, actual: unknown): void;
export function boundaryInputWitness(
  expected: string,
  content: unknown,
): { exactInput: boolean; bytes: number | null };
export function boundaryReplyFailureClass(cause: unknown): "history-format" | "reply-observation";
