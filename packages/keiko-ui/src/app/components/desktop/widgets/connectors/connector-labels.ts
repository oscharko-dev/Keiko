import type { WidgetMessageKey as MessageKey } from "@/lib/optional-widget-i18n";
// Issue #2245 (Epic #2238) — pure enum → catalog-key mappings for the Atlassian connector surfaces.
//
// Every function returns a typed `MessageKey`, so the compiler proves each mapped key exists in the
// central catalog (a missing key fails typecheck, not at runtime). Keeping the mappings here — out
// of the components — keeps each component small (≤50 lines) and makes the closed-union coverage
// unit-testable without rendering. No user-facing string is authored here; only key selection.

import type {
  AtlassianConnectorActionType,
  AtlassianConnectorActionDisposition,
  AtlassianConnectorActionReviewReason,
  AtlassianConnectorActivityReasonCode,
  AtlassianConnectorProvider,
  AtlassianConnectorWriteFailureReason,
  AtlassianSyncFailureReason,
  AtlassianSyncJobStatus,
  CodingWorkbenchApprovalRisk,
} from "@oscharko-dev/keiko-contracts";

import type { AtlassianConnectorVerifyStatus } from "@/lib/atlassian-connectors-api";

// The `lk-badge` global design-system class (globals.css, never edited) renders these `data-state`
// values with distinct, theme-aware colours. Reused verbatim so connector pods share the exact
// readiness vocabulary of the #1856 Local Knowledge pod surfaces.
export type ConnectorBadgeState = "ready" | "indexing" | "stale" | "error" | "draft";

// Notice tone drives the component-scoped `data-tone` styling (mirrors the ConnectorPicker guidance
// tones). `ok` is the only positive state; everything actionable is `warning` or `danger`.
export type ConnectorTone = "ok" | "warning" | "danger" | "muted";

const PROVIDER_LABEL: Readonly<Record<AtlassianConnectorProvider, MessageKey>> = {
  confluence: "atlassianConnectors.provider.confluence",
  jira: "atlassianConnectors.provider.jira",
};

export function providerLabelKey(provider: AtlassianConnectorProvider): MessageKey {
  return PROVIDER_LABEL[provider];
}

const VERIFY_LABEL: Readonly<Record<AtlassianConnectorVerifyStatus, MessageKey>> = {
  ok: "atlassianConnectors.verify.ok.label",
  "auth-failed": "atlassianConnectors.verify.auth-failed.label",
  "auth-unverified": "atlassianConnectors.verify.auth-unverified.label",
  busy: "atlassianConnectors.verify.busy.label",
  forbidden: "atlassianConnectors.verify.forbidden.label",
  unreachable: "atlassianConnectors.verify.unreachable.label",
  timeout: "atlassianConnectors.verify.timeout.label",
  "redirect-refused": "atlassianConnectors.verify.redirect-refused.label",
  "invalid-response": "atlassianConnectors.verify.invalid-response.label",
  "unsupported-version": "atlassianConnectors.verify.unsupported-version.label",
  "tls-failed": "atlassianConnectors.verify.tls-failed.label",
};

const VERIFY_COPY: Readonly<Record<AtlassianConnectorVerifyStatus, MessageKey>> = {
  ok: "atlassianConnectors.verify.ok.copy",
  "auth-failed": "atlassianConnectors.verify.auth-failed.copy",
  "auth-unverified": "atlassianConnectors.verify.auth-unverified.copy",
  busy: "atlassianConnectors.verify.busy.copy",
  forbidden: "atlassianConnectors.verify.forbidden.copy",
  unreachable: "atlassianConnectors.verify.unreachable.copy",
  timeout: "atlassianConnectors.verify.timeout.copy",
  "redirect-refused": "atlassianConnectors.verify.redirect-refused.copy",
  "invalid-response": "atlassianConnectors.verify.invalid-response.copy",
  "unsupported-version": "atlassianConnectors.verify.unsupported-version.copy",
  "tls-failed": "atlassianConnectors.verify.tls-failed.copy",
};

// Red is for a real failure. A token that stopped working, a lost permission and a sign-in page in
// the way wait for the person, so they are amber (design-system/knowledge-pods.html, messages.html).
const VERIFY_TONE: Readonly<Record<AtlassianConnectorVerifyStatus, ConnectorTone>> = {
  ok: "ok",
  "auth-failed": "warning",
  "auth-unverified": "warning",
  busy: "warning",
  forbidden: "warning",
  unreachable: "warning",
  timeout: "warning",
  "redirect-refused": "warning",
  "invalid-response": "danger",
  "unsupported-version": "danger",
  "tls-failed": "danger",
};

export function verifyStatusLabelKey(status: AtlassianConnectorVerifyStatus): MessageKey {
  return VERIFY_LABEL[status];
}

export function verifyStatusCopyKey(status: AtlassianConnectorVerifyStatus): MessageKey {
  return VERIFY_COPY[status];
}

/** The states a new token repairs: it expired, was revoked or lost a permission. */
export function needsNewToken(status: AtlassianConnectorVerifyStatus): boolean {
  return status === "auth-failed" || status === "forbidden";
}

export function verifyStatusTone(status: AtlassianConnectorVerifyStatus): ConnectorTone {
  return VERIFY_TONE[status];
}

const SYNC_STATUS_LABEL: Readonly<Record<AtlassianSyncJobStatus, MessageKey>> = {
  pending: "atlassianConnectors.sync.status.pending",
  running: "atlassianConnectors.sync.status.running",
  succeeded: "atlassianConnectors.sync.status.succeeded",
  partial: "atlassianConnectors.sync.status.partial",
  failed: "atlassianConnectors.sync.status.failed",
  cancelled: "atlassianConnectors.sync.status.cancelled",
};

const SYNC_STATUS_BADGE: Readonly<Record<AtlassianSyncJobStatus, ConnectorBadgeState>> = {
  pending: "draft",
  running: "indexing",
  succeeded: "ready",
  partial: "stale",
  failed: "error",
  cancelled: "draft",
};

export function syncStatusLabelKey(status: AtlassianSyncJobStatus): MessageKey {
  return SYNC_STATUS_LABEL[status];
}

export function syncStatusBadgeState(status: AtlassianSyncJobStatus): ConnectorBadgeState {
  return SYNC_STATUS_BADGE[status];
}

const SYNC_REASON: Readonly<Record<AtlassianSyncFailureReason, MessageKey>> = {
  "auth-failed": "atlassianConnectors.sync.reason.auth-failed",
  "auth-unverified": "atlassianConnectors.sync.reason.auth-unverified",
  "permission-denied": "atlassianConnectors.sync.reason.permission-denied",
  "rate-limited": "atlassianConnectors.sync.reason.rate-limited",
  timeout: "atlassianConnectors.sync.reason.timeout",
  unavailable: "atlassianConnectors.sync.reason.unavailable",
  "scope-exceeded": "atlassianConnectors.sync.reason.scope-exceeded",
  "bounds-exceeded": "atlassianConnectors.sync.reason.bounds-exceeded",
  cancelled: "atlassianConnectors.sync.reason.cancelled",
  "malformed-payload": "atlassianConnectors.sync.reason.malformed-payload",
  "indexing-failed": "atlassianConnectors.sync.reason.indexing-failed",
  "search-model-change-open": "atlassianConnectors.sync.reason.search-model-change-open",
};

export function syncFailureReasonKey(reason: AtlassianSyncFailureReason): MessageKey {
  return SYNC_REASON[reason];
}

/** Every native action has the same catalog prefix; the return type checks the whole union. */
export function actionTypeLabelKey(actionType: AtlassianConnectorActionType): MessageKey {
  return `atlassianConnectors.action.${actionType}`;
}

const RISK_LABEL: Readonly<Record<CodingWorkbenchApprovalRisk, MessageKey>> = {
  low: "atlassianConnectors.risk.low",
  medium: "atlassianConnectors.risk.medium",
  high: "atlassianConnectors.risk.high",
  critical: "atlassianConnectors.risk.critical",
};

export function riskLabelKey(risk: CodingWorkbenchApprovalRisk): MessageKey {
  return RISK_LABEL[risk];
}

const DISPOSITION_LABEL: Readonly<Record<AtlassianConnectorActionDisposition, MessageKey>> = {
  allowed: "atlassianConnectors.disposition.allowed",
  "review-required": "atlassianConnectors.disposition.review-required",
  denied: "atlassianConnectors.disposition.denied",
};

export function dispositionLabelKey(disposition: AtlassianConnectorActionDisposition): MessageKey {
  return DISPOSITION_LABEL[disposition];
}

const REVIEW_REASON: Readonly<Record<AtlassianConnectorActionReviewReason, MessageKey>> = {
  "mode-approval-required": "atlassianConnectors.reviewReason.mode-approval-required",
  "deterministic-risk-approval-required":
    "atlassianConnectors.reviewReason.deterministic-risk-approval-required",
};

export function reviewReasonCopyKey(reason: AtlassianConnectorActionReviewReason): MessageKey {
  return REVIEW_REASON[reason];
}

const WRITE_FAILURE_REASON: Readonly<Record<AtlassianConnectorWriteFailureReason, MessageKey>> = {
  "auth-failed": "atlassianConnectors.result.reason.auth-failed",
  "auth-unverified": "atlassianConnectors.result.reason.auth-unverified",
  "permission-denied": "atlassianConnectors.result.reason.permission-denied",
  "effect-denied": "atlassianConnectors.result.reason.effect-denied",
  cancelled: "atlassianConnectors.result.reason.cancelled",
  "not-found": "atlassianConnectors.result.reason.not-found",
  "rate-limited": "atlassianConnectors.result.reason.rate-limited",
  timeout: "atlassianConnectors.result.reason.timeout",
  unavailable: "atlassianConnectors.result.reason.unavailable",
  "malformed-payload": "atlassianConnectors.result.reason.malformed-payload",
  "bounds-exceeded": "atlassianConnectors.result.reason.bounds-exceeded",
  conflict: "atlassianConnectors.result.reason.conflict",
  "invalid-transition": "atlassianConnectors.result.reason.invalid-transition",
  "field-validation": "atlassianConnectors.result.reason.field-validation",
};

export function writeFailureReasonKey(reason: AtlassianConnectorWriteFailureReason): MessageKey {
  return WRITE_FAILURE_REASON[reason];
}

// Denied dispositions carry a content-free reason code. The registry's approve-time revalidation
// yields an authority or connector-scope reason; other closed reason codes fall back to a generic
// policy-denied line so no raw provider text is ever surfaced.
const DENIED_REASON: Partial<Record<AtlassianConnectorActivityReasonCode, MessageKey>> = {
  "authority-invalid": "atlassianConnectors.denied.reason.authority-invalid",
  "authority-expired": "atlassianConnectors.denied.reason.authority-expired",
  "authority-budget-exceeded": "atlassianConnectors.denied.reason.authority-budget-exceeded",
  // KEIKO-0547: distinct message for a mid-flight-revoked envelope rather than falling back to
  // the generic policy-denied line.
  "authority-revoked": "atlassianConnectors.denied.reason.authority-revoked",
  "connector-access-denied": "atlassianConnectors.denied.reason.connector-access-denied",
  "connector-write-denied": "atlassianConnectors.denied.reason.connector-write-denied",
};

export function deniedReasonCopyKey(
  reasonCode: AtlassianConnectorActivityReasonCode | undefined,
): MessageKey {
  return (
    (reasonCode === undefined ? undefined : DENIED_REASON[reasonCode]) ??
    "atlassianConnectors.denied.reason.generic"
  );
}
