import type { ComponentProps, ReactNode } from "react";
import { isGitHubOwnerAndRepo } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type {
  GitDeliveryBlockReason,
  GitDeliveryExecutionErrorCode,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import type {
  GitMergeReadinessBlockerCode,
  GitMergeRecommendation,
  GitMergeRejectionReason,
} from "@oscharko-dev/keiko-contracts/runtime/git-merge";
import type {
  GitDeliveryMergeBlocker,
  GitDeliveryMergeExecuteResponse,
  GitDeliveryMergePreviewResponse,
  GitDeliveryMutationStatus,
} from "@/lib/api";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import { TechnicalDetails } from "./git-client/person-send-notice";
import { governedDeliveryOutcomeDetails } from "./governed-delivery-shared";
import { useMergeMessages, type MergeMessageKey } from "./governed-merge-i18n";

type Tone = NonNullable<ComponentProps<typeof InlineMessage>["tone"]>;
type Notice = readonly [tone: Tone, key: MergeMessageKey];

// Levels follow design-system/messages.html#mapping. A report that could not be read
// is a failure; a rule or requirement that blocks the next step has its own level.
const UNKNOWN_READINESS: Notice = ["hint", "unknownReadiness"];
const POLICY: Notice = ["info", "policy"];
const CONFLICTS: Notice = ["warn", "conflicts"];
const PROTECTION: Notice = ["info", "protection"];
const HEAD_CHANGED: Notice = ["warn", "headChanged"];
const FAILED: Notice = ["danger", "failed"];
const BLOCKERS = {
  "checks-failing": ["danger", "checks"],
  "approvals-missing": ["warn", "approvals"],
  conflicts: CONFLICTS,
  "branch-protection": PROTECTION,
  "merge-queue-position": ["info", "queue"],
  "provider-policy": ["info", "providerPolicy"],
  "pr-not-open": ["warn", "closed"],
  "pr-already-merged": ["ok", "alreadyMerged"],
  "draft-pr": ["warn", "draft"],
  "strategy-unavailable": ["warn", "strategy"],
  "readiness-unknown": UNKNOWN_READINESS,
  "provider-error": ["danger", "providerError"],
} as const satisfies Record<GitMergeReadinessBlockerCode, Notice>;

const POLICY_BLOCKS = {
  "policy-pack-blocked": POLICY,
  "authority-denied": ["info", "authority"],
  "checkout-busy": ["info", "checkout"],
  "protected-branch": PROTECTION,
  "provider-capability-absent": ["hint", "capability"],
  "approval-expired": ["warn", "approvalExpired"],
  "approver-not-authorized": ["info", "approver"],
  "risk-class-ceiling": POLICY,
  "head-hash-mismatch": HEAD_CHANGED,
  "no-applicable-rule": POLICY,
} as const satisfies Record<GitDeliveryBlockReason, Notice>;

const RECOMMENDATIONS = {
  "merge-allowed": ["ok", "ready"],
  "needs-approval": ["warn", "approval"],
  blocked: UNKNOWN_READINESS,
  "already-merged": BLOCKERS["pr-already-merged"],
} as const satisfies Record<GitMergeRecommendation, Notice>;

const REJECTIONS = {
  "not-mergeable": ["warn", "rejected"],
  "checks-failing": BLOCKERS["checks-failing"],
  "approvals-missing": BLOCKERS["approvals-missing"],
  conflict: CONFLICTS,
  "head-modified": HEAD_CHANGED,
  "strategy-unavailable": BLOCKERS["strategy-unavailable"],
  "branch-protection": PROTECTION,
  "already-merged": BLOCKERS["pr-already-merged"],
  "not-found": ["warn", "notFound"],
  "permission-denied": ["info", "access"],
  "rate-limited": ["warn", "rate"],
  "provider-unavailable": ["danger", "network"],
  unknown: FAILED,
} as const satisfies Record<GitMergeRejectionReason, Notice>;

const EXECUTION_ERRORS = {
  "provider-rejected": REJECTIONS["not-mergeable"],
  "network-failure": REJECTIONS["provider-unavailable"],
  conflict: CONFLICTS,
  "precondition-failed": ["warn", "blocked"],
  "switch-overwrite": ["warn", "blocked"],
  "signature-failed": FAILED,
  timeout: ["hint", "timeout"],
  "internal-error": FAILED,
} as const satisfies Record<GitDeliveryExecutionErrorCode, Notice>;

const OUTCOMES = {
  succeeded: ["ok", "merged"],
  blocked: ["warn", "blocked"],
  "approval-required": RECOMMENDATIONS["needs-approval"],
  failed: FAILED,
  "recovery-required": ["warn", "recovery"],
} as const satisfies Record<GitDeliveryMutationStatus, Notice>;

const ErrorIcon = Icons.error;
const WarningIcon = Icons.alert;
const InfoIcon = Icons.info;
const GLYPHS = {
  danger: Icons.error,
  warn: Icons.alert,
  hint: Icons.info,
  info: Icons.info,
  ok: Icons.success,
} as const satisfies Record<Tone, typeof Icons.info>;

function noticeFor(
  table: Readonly<Record<string, Notice>>,
  code: string,
  fallback: Notice,
): Notice {
  return Object.hasOwn(table, code) ? (table[code] ?? fallback) : fallback;
}

function blockerNotice(blocker: GitDeliveryMergeBlocker): Notice {
  if (blocker.code === "checks-failing" && blocker.severity === "advisory") {
    return ["warn", "advisoryChecks"];
  }
  return noticeFor(BLOCKERS, blocker.code, UNKNOWN_READINESS);
}

function previewNotices(preview: GitDeliveryMergePreviewResponse): readonly Notice[] {
  // The strategy field explains why nothing is offered or how to choose an eligible option.
  const blockers = preview.readiness.blockers
    .filter(({ code }) => code !== "strategy-unavailable")
    .map(blockerNotice);
  if (preview.policyOutcome === "blocked") {
    return [noticeFor(POLICY_BLOCKS, preview.policyBlockReason ?? "", POLICY), ...blockers];
  }
  if (preview.policyOutcome !== "allowed" && preview.policyOutcome !== "approval-gated")
    return [UNKNOWN_READINESS, ...blockers];
  if (!preview.readiness.mergeable) {
    return preview.readiness.blockers.length > 0 ? blockers : [UNKNOWN_READINESS];
  }
  if (preview.mergeAuthority !== "available") return blockers;
  return [noticeFor(RECOMMENDATIONS, preview.recommendation, UNKNOWN_READINESS), ...blockers];
}

function blockerCode(blocker: GitDeliveryMergeBlocker): string {
  const hint = blocker.actionHint === undefined ? "" : ` → ${blocker.actionHint}`;
  return `blocker: ${blocker.code} (${blocker.severity}, ${blocker.remediation})${hint}`;
}

function previewCodes(preview: GitDeliveryMergePreviewResponse): readonly string[] {
  return [
    `mergeable: ${String(preview.readiness.mergeable)}`,
    `recommendation: ${preview.recommendation}`,
    `risk: ${preview.riskClass} (severity ${String(preview.riskSeverity)})`,
    `policy: ${preview.policyOutcome}`,
    ...(preview.mergeAuthority === undefined ? [] : [`merge authority: ${preview.mergeAuthority}`]),
    `requires approval: ${String(preview.requiresApproval)}`,
    `requested strategy: ${preview.requestedStrategy} (eligible: ${String(preview.requestedStrategyEligible)})`,
    `eligible strategies: ${preview.eligibleStrategies.join(", ")}`,
    ...(preview.policyBlockReason === undefined ? [] : [`reason: ${preview.policyBlockReason}`]),
    ...preview.readiness.blockers.map(blockerCode),
  ];
}

function outcomeNotices(outcome: GitDeliveryMergeExecuteResponse): readonly Notice[] {
  if (outcome.status === "succeeded") return successfulMergeNotices(outcome);
  if (outcome.mergeRejectionReason !== undefined)
    return [noticeFor(REJECTIONS, outcome.mergeRejectionReason, FAILED)];
  const blockers = outcome.readinessBlockers ?? [];
  if (blockers.length > 0 && (outcome.blockReason ?? "protected-branch") === "protected-branch")
    return blockers.map(blockerNotice);
  if (outcome.blockReason !== undefined)
    return [noticeFor(POLICY_BLOCKS, outcome.blockReason, OUTCOMES.blocked)];
  if (outcome.executionErrorCode !== undefined)
    return [noticeFor(EXECUTION_ERRORS, outcome.executionErrorCode, FAILED)];
  return [noticeFor(OUTCOMES, outcome.status, FAILED)];
}

function successfulMergeNotices(outcome: GitDeliveryMergeExecuteResponse): readonly Notice[] {
  if (outcome.merged === false) return [OUTCOMES["recovery-required"]];
  if (outcome.branchDeleted === undefined) return [OUTCOMES.succeeded];
  return [OUTCOMES.succeeded, ["info", outcome.branchDeleted ? "branchDeleted" : "branchKept"]];
}

function outcomeCodes(outcome: GitDeliveryMergeExecuteResponse): readonly string[] {
  return [
    `status: ${outcome.status}`,
    ...Object.entries({
      merged: outcome.merged,
      "branch deleted": outcome.branchDeleted,
      reason: outcome.blockReason,
      mergeable: outcome.mergeable,
      policy: outcome.policyOutcome,
      confirmation: outcome.mergeConfirmation,
    }).flatMap(([label, value]) => (value === undefined ? [] : [`${label}: ${String(value)}`])),
    ...(outcome.readinessBlockers ?? []).map(blockerCode),
    ...governedDeliveryOutcomeDetails(outcome, outcome.mergeRejectionReason),
  ];
}

function MergeNoticeList({ notices }: { readonly notices: readonly Notice[] }): ReactNode {
  const messages = useMergeMessages();
  const unique = new Map(notices.map(([tone, key]) => [key, tone]));
  return [...unique].map(([key, tone]) => {
    const Glyph = GLYPHS[tone];
    return (
      <InlineMessage
        key={key}
        compact
        tone={tone}
        icon={<Glyph size={16} />}
        title={messages[key]}
      />
    );
  });
}

function pullRequestLink(
  preview: GitDeliveryMergePreviewResponse,
  repository: string,
): string | undefined {
  const endpoints = githubConnectionEndpoints(preview.server);
  const number = Number(preview.prExternalId);
  if (endpoints === undefined || !isGitHubOwnerAndRepo(repository)) return undefined;
  if (!Number.isSafeInteger(number) || number <= 0) return undefined;
  return endpoints.webUrl + "/" + repository + "/pull/" + String(number);
}

export function MergeAuthorityFeedback({
  preview,
  repository,
}: {
  readonly preview: GitDeliveryMergePreviewResponse;
  readonly repository: string;
}): ReactNode {
  const messages = useMergeMessages();
  if (preview.mergeAuthority === "available") return null;
  const href = pullRequestLink(preview, repository);
  return (
    <InlineMessage
      compact
      tone="info"
      icon={<InfoIcon size={16} />}
      title={
        preview.mergeAuthority === "no-code-task"
          ? messages.missingCodeTask
          : messages.mergeUnavailable
      }
      actions={
        href === undefined ? undefined : (
          <a className="dlg-btn" href={href} target="_blank" rel="noopener noreferrer">
            {messages.openPullRequest}
          </a>
        )
      }
    />
  );
}

export function MergeReadinessFeedback({
  preview,
  pending,
}: {
  readonly preview: GitDeliveryMergePreviewResponse;
  readonly pending: boolean;
}): ReactNode {
  return (
    <>
      {pending ? null : <MergeNoticeList notices={previewNotices(preview)} />}
      <TechnicalDetails codes={previewCodes(preview)} />
    </>
  );
}

export function MergeOutcomeFeedback({
  outcome,
  error,
  pendingMessage,
}: {
  readonly outcome: GitDeliveryMergeExecuteResponse | null;
  readonly error: string | null;
  readonly pendingMessage: string;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const messages = useMergeMessages();
  if (error !== null) {
    return (
      <InlineMessage
        compact
        tone="danger"
        announce="now"
        icon={<ErrorIcon size={16} />}
        title={t("governedDelivery.ui.mergeError")}
        body={messages.requestNext}
      >
        <TechnicalDetails codes={[error]} />
      </InlineMessage>
    );
  }
  if (pendingMessage === "" && outcome === null) return null;
  return (
    <div data-testid="gm-outcome">
      {pendingMessage === "" && outcome !== null ? (
        <MergeNoticeList notices={outcomeNotices(outcome)} />
      ) : (
        <InlineMessage
          compact
          tone="warn"
          icon={<WarningIcon size={16} />}
          title={pendingMessage}
        />
      )}
      <TechnicalDetails codes={outcome === null ? [] : outcomeCodes(outcome)} />
    </div>
  );
}
