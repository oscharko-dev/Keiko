/** Shared registration fields for approval and PR-description events. */
export const GIT_DELIVERY_ACTIVITY_LOG_DEFAULTS = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  owner: "keiko-server",
  causal: "correlation",
  releaseImpact: "patch",
} as const;
