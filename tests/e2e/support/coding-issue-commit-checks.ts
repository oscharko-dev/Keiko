/** The fixture operations that run one declared project check through the run's verification tool. */
export const COMMIT_CHECK_OPERATIONS = ["verify-tests", "verify-typecheck"] as const;
export type CommitCheckOperation = (typeof COMMIT_CHECK_OPERATIONS)[number];
