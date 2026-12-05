import { gitHubJsonObject as object } from "./reviewPull.js";
import type { GitDeliveryMergeStrategyHint } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";

export type MergeStrategy = Exclude<GitDeliveryMergeStrategyHint, "provider-default">;
export const MERGE_STRATEGIES: readonly MergeStrategy[] = ["squash", "rebase", "merge-commit"];
type Row = Readonly<Record<string, unknown>>;

interface Check {
  readonly name: string;
  readonly app?: number;
}
export interface MergePolicy {
  linear: boolean;
  requiresReview: boolean;
  queue: boolean;
  threads: boolean;
  unsupported: boolean;
  allowed: readonly MergeStrategy[];
  required: Check[];
}

function requiredCheck(name: unknown, app: unknown): Check | undefined {
  if (typeof name !== "string" || name.length === 0) return undefined;
  if (app === null || app === undefined || app === -1) return { name };
  return typeof app === "number" && Number.isSafeInteger(app) && app > 0
    ? { name, app }
    : undefined;
}

function requiredFrom(raw: unknown, classic: boolean): Check | undefined {
  const row = object(raw);
  if (!row) return undefined;
  if (!classic) return requiredCheck(row.context, row.integration_id);
  const app = row.app === null ? null : object(row.app)?.databaseId;
  return app === undefined ? undefined : requiredCheck(row.context, app);
}

function appendChecks(policy: MergePolicy, values: unknown, classic: boolean): boolean {
  if (!Array.isArray(values)) return false;
  const checks = values.map((value: unknown) => requiredFrom(value, classic));
  if (!checks.every((check) => check !== undefined)) return false;
  policy.required.push(...checks);
  return true;
}

function classicRule(policy: MergePolicy, raw: unknown): boolean {
  if (raw === null) return true;
  const rule = object(raw);
  if (
    typeof rule?.requiresLinearHistory !== "boolean" ||
    typeof rule.requiresApprovingReviews !== "boolean" ||
    typeof rule.requiresStatusChecks !== "boolean" ||
    typeof rule.requiresConversationResolution !== "boolean"
  )
    return false;
  policy.linear = rule.requiresLinearHistory;
  policy.threads = rule.requiresConversationResolution;
  policy.requiresReview = rule.requiresApprovingReviews && rule.requiredApprovingReviewCount !== 0;
  return !rule.requiresStatusChecks || appendChecks(policy, rule.requiredStatusChecks, true);
}

function pullRule(policy: MergePolicy, parameters: Row | undefined): boolean {
  if (parameters === undefined) return false;
  const count = parameters.required_approving_review_count;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return false;
  policy.requiresReview ||= count > 0 || parameters.require_code_owner_review === true;
  policy.threads ||= parameters.required_review_thread_resolution === true;
  const allowed = parameters.allowed_merge_methods;
  if (allowed === undefined) return true;
  if (!Array.isArray(allowed)) return false;
  policy.allowed = policy.allowed.filter((strategy) =>
    allowed.includes(strategy === "merge-commit" ? "merge" : strategy),
  );
  return true;
}

function activeRule(policy: MergePolicy, row: Row | undefined): boolean {
  if (typeof row?.type !== "string") return false;
  const params = object(row.parameters);
  switch (row.type) {
    case "required_linear_history":
      policy.linear = true;
      break;
    case "merge_queue":
      policy.queue = true;
      break;
    case "required_status_checks":
      return appendChecks(policy, params?.required_status_checks, false);
    case "pull_request":
      return pullRule(policy, params);
    default:
      // Creation, deletion and history rewrites do not apply to a normal PR merge.
      if (!["creation", "deletion", "non_fast_forward"].includes(row.type))
        policy.unsupported = true;
  }
  return true;
}

/** Classic branch protection and every active repository/organization ruleset apply together. */
export function mergePolicy(classic: unknown, rules: readonly unknown[]): MergePolicy | undefined {
  const policy: MergePolicy = {
    linear: false,
    requiresReview: false,
    queue: false,
    threads: false,
    unsupported: false,
    allowed: MERGE_STRATEGIES,
    required: [],
  };
  if (!classicRule(policy, classic)) return undefined;
  return rules.every((value) => activeRule(policy, object(value))) ? policy : undefined;
}

interface CheckResult extends Check {
  readonly passing: boolean;
  readonly required: boolean;
}

function runCheck(row: Row): CheckResult | undefined {
  if (
    typeof row.name !== "string" ||
    typeof row.status !== "string" ||
    typeof row.isRequired !== "boolean"
  )
    return undefined;
  const app = object(object(row.checkSuite)?.app)?.databaseId;
  const check = requiredCheck(row.name, app);
  return check === undefined
    ? undefined
    : {
        ...check,
        required: row.isRequired,
        passing:
          row.status === "COMPLETED" &&
          ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(row.conclusion)),
      };
}

function statusCheck(row: Row): CheckResult | undefined {
  return typeof row.context === "string" &&
    typeof row.state === "string" &&
    typeof row.isRequired === "boolean"
    ? { name: row.context, required: row.isRequired, passing: row.state === "SUCCESS" }
    : undefined;
}

function parseCheck(raw: unknown): CheckResult | undefined {
  const row = object(raw);
  if (row?.__typename === "CheckRun") return runCheck(row);
  return row?.__typename === "StatusContext" ? statusCheck(row) : undefined;
}

function matches(requirement: Check, result: CheckResult): boolean {
  return (
    requirement.name === result.name &&
    (requirement.app === undefined || requirement.app === result.app)
  );
}

export function requiredChecksPass(
  expected: readonly Check[],
  rows: readonly unknown[],
): boolean | undefined {
  const checks = rows.map(parseCheck);
  if (!checks.every((row) => row !== undefined)) return undefined;
  if (checks.some((row) => row.required && !row.passing)) return false;
  return expected.every((need) =>
    checks.some((row) => matches(need, row) && row.required && row.passing),
  );
}
