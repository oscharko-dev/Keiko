export function run(options: { id: string; root: string }): Promise<{
  status: "passed";
  negativeControl: "passed";
  publication: object;
}>;
export function requireActionCounts(actions: readonly string[]): void;
export function requireActionTiming(
  action: { accepted_at: string; visible_at: string },
  emitter: { started_at: string; completed_at: string },
  observer: { observedAt: string; step: { started_at: string; completed_at: string } },
): void;
export function requireAdvanceConcurrency(
  concurrency: { "cancel-in-progress": boolean; group: string },
  jobCondition: string,
): void;
export function requireAttemptMix(attempts: readonly number[]): void;
export function requireObservation(
  counts: { tags: number; versions: number; writes: number },
  attempts: number,
): void;
export function requireLegs(jobs: readonly object[], runId: number, skipped: boolean): void;
export function requireProofLoss(before: ReadonlySet<string>, after: ReadonlySet<string>): void;
export function assertDesktopPlatformEvidence(capture: object): string;
export function rejectDesktopPlatformMutations(capture: object): Promise<void>;
export function desktopPlatformEvidence(options: { evidence?: string }): Promise<{
  status: "passed";
  negativeControl: "passed";
  desktopPlatforms: object;
}>;
