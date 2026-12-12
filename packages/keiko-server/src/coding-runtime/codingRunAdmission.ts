export interface CodingRunAdmission {
  /** Claim a task before async admission. The caller releases it when the session is free. */
  readonly claim: (taskId: string, runId: string) => (() => void) | undefined;
  readonly owner: (taskId: string) => string | undefined;
}

/** One server-wide owner for a continuing Coding History task. */
export function createCodingRunAdmission(): CodingRunAdmission {
  const claims = new Map<string, { readonly runId: string }>();
  return {
    claim(taskId, runId): (() => void) | undefined {
      if (claims.has(taskId)) return undefined;
      const claim = { runId };
      claims.set(taskId, claim);
      return (): void => {
        if (claims.get(taskId) === claim) claims.delete(taskId);
      };
    },
    owner: (taskId): string | undefined => claims.get(taskId)?.runId,
  };
}
