"use client";

// Governed merge command center (Issue #478, Epic #470, ADR-0087). A per-project card, launched from the
// Pull Request section of the governed Git flow, that turns a review-ready pull request into a merged base
// branch through the governed merge gateway exposed by the BFF.
//
// It surfaces the merge target (repository / PR number / base + head branch), a STRATEGY SELECTOR populated
// from the preview's eligible strategies (policy ∩ provider capability — never a hard-coded default), a
// readiness summary (mergeable + severity-ranked blockers), the recommendation and policy decision, and a
// final high-risk approval affordance — then merges the PR. Provider failures are normalized into typed
// rejection / recovery states. Outcome is conveyed by TEXT + icon (WCAG 2.2 AA). The form uses the Keiko
// controls with a scoped layout backed by design tokens.

import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import { useCallback, useId, useState } from "react";
import type { ReactNode } from "react";
import type { GitMergeConfirmation } from "@oscharko-dev/keiko-contracts/runtime/git-merge";
import {
  fetchGitDeliveryMergeApprove,
  fetchGitDeliveryMergeExecute,
  fetchGitDeliveryMergePreview,
  type GitDeliveryMergeExecuteResponse,
  type GitDeliveryMergeInput,
  type GitDeliveryMergePreviewResponse,
  type GitDeliveryMergeStrategy,
} from "@/lib/api";
import { Icons } from "../../Icons";
import {
  GovernedEmpty,
  GovernedDeliveryOutcome,
  GovernedField,
  GovernedFieldRow,
  GovernedPolicyFacts,
  governedDeliveryLiveText,
  governedDeliveryOutcomeDetails,
  useGovernedDeliveryPreview,
} from "./governed-delivery-shared";
import styles from "./GovernedMergeCard.module.css";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const GitIcon = Icons.git;
const InfoIcon = Icons.info;
const CheckIcon = Icons.check;
const ChevronIcon = Icons.chevron;

// ─── Injected client (DI seam for tests) ────────────────────────────────────────────────────────

export interface GovernedMergeClient {
  readonly mergePreview: typeof fetchGitDeliveryMergePreview;
  // Mints the server-issued approval claim the default approval-gated merge policy requires. Before
  // this existed, nothing in the product could ever produce a claim execute would accept, so a
  // policy-gated merge was unreachable from this card by construction (issue: "Merge is unreachable
  // by construction"). onExecute below mints one immediately before execute whenever the loaded
  // preview says requiresApproval.
  readonly mergeApprove: typeof fetchGitDeliveryMergeApprove;
  readonly mergeExecute: typeof fetchGitDeliveryMergeExecute;
}

const DEFAULT_CLIENT: GovernedMergeClient = {
  mergePreview: fetchGitDeliveryMergePreview,
  mergeApprove: fetchGitDeliveryMergeApprove,
  mergeExecute: fetchGitDeliveryMergeExecute,
};

// The human-readable label for a merge strategy. The set is closed (validated server-side), so an
// unrecognized value falls back to the raw token rather than throwing.
const STRATEGY_LABELS = {
  squash: "governedDelivery.ui.strategySquash",
  rebase: "governedDelivery.ui.strategyRebase",
  "merge-commit": "governedDelivery.ui.strategyMergeCommit",
  "provider-default": "governedDelivery.ui.strategyProviderDefault",
} as const satisfies Readonly<Record<GitDeliveryMergeStrategy, string>>;

function strategyLabel(strategy: string, t: OptionalWidgetTranslate): string {
  const label = STRATEGY_LABELS[strategy as GitDeliveryMergeStrategy];
  return label === undefined ? strategy : t(label);
}

// ─── Form state ───────────────────────────────────────────────────────────────────────────────────

interface MergeForm {
  readonly ownerAndRepo: string;
  readonly prExternalId: string;
  readonly baseBranchName: string;
  readonly headBranchName: string;
  // Empty until a preview seeds the eligible-strategy selector with the preview's default (AC2).
  readonly mergeStrategy: string;
  readonly deleteBranchAfterMerge: boolean;
  // Empty until a preview reports the provider's current head SHA. Forwarded to execute as the
  // GitHub merge `sha` guard so the merge is PINNED to the exact head the readiness/approval decision
  // was made against — an unpinned merge would silently merge whatever the head has become by the
  // time execute runs, even if it advanced after the last preview.
  readonly expectedHeadRefHash: string;
}

function initialForm({
  headBranchName,
  ownerAndRepo,
  baseBranchName,
  prExternalId,
}: {
  readonly headBranchName?: string | undefined;
  readonly ownerAndRepo?: string | undefined;
  readonly baseBranchName?: string | undefined;
  readonly prExternalId?: string | undefined;
}): MergeForm {
  return {
    ownerAndRepo: ownerAndRepo ?? "",
    prExternalId: prExternalId ?? "",
    baseBranchName: baseBranchName ?? "",
    headBranchName: headBranchName ?? "",
    mergeStrategy: "",
    deleteBranchAfterMerge: false,
    expectedHeadRefHash: "",
  };
}

// A stable key over the merge-TARGET fields (not the strategy or delete flag). A loaded preview is only
// valid for the exact target it was run against; changing any target field invalidates the gate so the
// stale preview can never enable a merge of a different, never-previewed target (AC1 — visible gate).
function targetKeyOf(form: MergeForm): string {
  return [form.ownerAndRepo, form.prExternalId, form.baseBranchName, form.headBranchName].join(" ");
}

function pullKeyOf({
  ownerAndRepo,
  prExternalId,
}: Pick<MergeForm, "ownerAndRepo" | "prExternalId">): string {
  return `${ownerAndRepo.toLowerCase()}#${prExternalId}`;
}

// GitHub PR numbers are decimal digits; anything else can never resolve and only surfaces as an
// opaque provider error after the round-trip — reject it before the request leaves the card.
function isValidPrNumber(value: string): boolean {
  return /^\d+$/u.test(value);
}

function formToInput(form: MergeForm, projectId: string): GitDeliveryMergeInput {
  return {
    projectId,
    ownerAndRepo: form.ownerAndRepo,
    prExternalId: form.prExternalId,
    baseBranchName: form.baseBranchName,
    headBranchName: form.headBranchName,
    // The selector is only enabled once a preview has loaded an eligible value, so this is always a
    // member of the closed strategy set by the time execute is reachable.
    mergeStrategy: (form.mergeStrategy || "provider-default") as GitDeliveryMergeStrategy,
    deleteBranchAfterMerge: form.deleteBranchAfterMerge,
    ...(form.expectedHeadRefHash === "" ? {} : { expectedHeadRefHash: form.expectedHeadRefHash }),
  };
}

// ─── Async actions hook (seq-guarded; surfaces preview / outcome / error) ───────────────────────────

interface MergeAsyncState {
  readonly preview: GitDeliveryMergePreviewResponse | null;
  readonly outcome: GitDeliveryMergeExecuteResponse | null;
  readonly error: string | null;
  readonly busy: boolean;
  readonly pendingConfirmation: ReadonlyMap<string, GitMergeConfirmation>;
}

interface MergeAsync extends MergeAsyncState {
  readonly runPreview: (
    input: GitDeliveryMergeInput,
  ) => Promise<GitDeliveryMergePreviewResponse | null>;
  // `requiresApproval` mirrors the loaded preview's `requiresApproval` flag: when true, an approval
  // claim is minted (via client.mergeApprove) and attached to the SAME input before execute runs, so
  // the default approval-gated merge policy — which execute enforces unconditionally server-side — is
  // actually satisfiable from this card instead of failing every time with "approval-required".
  readonly runExecute: (input: GitDeliveryMergeInput, requiresApproval: boolean) => void;
}

function useGovernedMergeActions(client: GovernedMergeClient): MergeAsync {
  const requestPreview = useCallback(
    (input: GitDeliveryMergeInput): Promise<GitDeliveryMergePreviewResponse> =>
      client.mergePreview(input),
    [client],
  );
  const { state, setState, begin, isCurrent, handleError, runPreview } = useGovernedDeliveryPreview<
    GitDeliveryMergeInput,
    GitDeliveryMergePreviewResponse,
    MergeAsyncState
  >(
    {
      preview: null,
      outcome: null,
      error: null,
      busy: false,
      pendingConfirmation: new Map<string, GitMergeConfirmation>(),
    },
    requestPreview,
    withMergePreview,
  );

  const runExecute = useCallback(
    (input: GitDeliveryMergeInput, requiresApproval: boolean): void => {
      const token = begin();
      setState((s) => ({ ...s, busy: true, error: null, outcome: null }));
      // When the loaded preview requires final approval, mint the claim FIRST and attach it to the
      // identical input before calling execute — the mint route binds to that exact typed command, so
      // the claim it returns is redeemable only for this same target/strategy/delete-flag combination.
      const readyToExecute = requiresApproval
        ? client
            .mergeApprove(input)
            .then((approved): GitDeliveryMergeInput => ({ ...input, approval: approved.approval }))
        : Promise.resolve(input);
      void readyToExecute
        .then((executeInput) => client.mergeExecute(executeInput))
        .then((outcome) => {
          if (!isCurrent(token)) return;
          setState((s) => withMergeOutcome(s, input, outcome));
        })
        .catch((err: unknown) => {
          handleError(err, token);
        });
    },
    [begin, client, handleError, isCurrent, setState],
  );

  return { ...state, runPreview, runExecute };
}

function withMergePreview(
  state: MergeAsyncState,
  input: GitDeliveryMergeInput,
  preview: GitDeliveryMergePreviewResponse,
): MergeAsyncState {
  const pendingConfirmation = new Map(state.pendingConfirmation);
  if (preview.recommendation === "already-merged") pendingConfirmation.delete(pullKeyOf(input));
  return {
    ...state,
    busy: false,
    preview,
    pendingConfirmation,
    outcome: state.outcome?.mergeConfirmation === undefined ? state.outcome : null,
  };
}

function withMergeOutcome(
  state: MergeAsyncState,
  input: GitDeliveryMergeInput,
  outcome: GitDeliveryMergeExecuteResponse,
): MergeAsyncState {
  const settled = { ...state, busy: false, outcome };
  if (outcome.mergeConfirmation === undefined) return settled;
  const pendingConfirmation = new Map(state.pendingConfirmation);
  pendingConfirmation.set(pullKeyOf(input), outcome.mergeConfirmation);
  return {
    ...settled,
    preview: null,
    pendingConfirmation,
  };
}

// ─── Merge target editor section ─────────────────────────────────────────────────────────────────

interface FieldsProps {
  readonly form: MergeForm;
  readonly busy: boolean;
  readonly onChange: <K extends keyof MergeForm>(key: K, value: MergeForm[K]) => void;
}

function MergeBranchFields({ form, busy, onChange }: FieldsProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <GovernedFieldRow
      disabled={busy}
      className={styles.cmpFieldRow}
      inputClassName="dlg-input"
      fields={[
        {
          label: t("governedDelivery.ui.baseBranch"),
          value: form.baseBranchName,
          onChange: (v) => onChange("baseBranchName", v),
        },
        {
          label: t("governedDelivery.ui.headBranch"),
          value: form.headBranchName,
          onChange: (v) => onChange("headBranchName", v),
        },
      ]}
    />
  );
}

function MergeTargetFields({ form, busy, onChange }: FieldsProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const prNumberHintId = useId();
  const prIdInvalid = form.prExternalId !== "" && !isValidPrNumber(form.prExternalId);
  return (
    <section className={styles.cmpSection} aria-label={t("governedDelivery.ui.mergeTarget")}>
      <h3 className={styles.cmpHeading}>
        <GitIcon size={12} /> {t("governedDelivery.ui.mergeTarget")}
      </h3>
      <div className={styles.cmpFieldRow}>
        <GovernedField
          label={t("governedDelivery.ui.repository")}
          value={form.ownerAndRepo}
          disabled={busy}
          inputClassName="dlg-input"
          onChange={(v) => onChange("ownerAndRepo", v)}
        />
        <label className={styles.cmpLabel}>
          {t("governedDelivery.ui.prNumber")}{" "}
          <input
            className="dlg-input"
            value={form.prExternalId}
            disabled={busy}
            onChange={(e) => onChange("prExternalId", e.target.value)}
            aria-label={t("governedDelivery.ui.prNumber")}
            inputMode="numeric"
            aria-invalid={prIdInvalid}
            aria-describedby={prIdInvalid ? prNumberHintId : undefined}
          />
          {prIdInvalid ? (
            <p
              id={prNumberHintId}
              data-testid="gm-pr-number-hint"
              className={styles.cmpWarningFact}
            >
              {t("governedDelivery.ui.prNumberHint")}
            </p>
          ) : null}
        </label>
      </div>
      <MergeBranchFields form={form} busy={busy} onChange={onChange} />
    </section>
  );
}

function MergeCheckbox({
  label,
  checked,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onChange: (checked: boolean) => void;
}): ReactNode {
  return (
    <label className={`c-check ${styles.cmpCheckbox}${disabled ? " is-disabled" : ""}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="bx" aria-hidden="true">
        <CheckIcon size={12} />
      </span>
      <span>{label}</span>
    </label>
  );
}

// ─── Strategy selector (populated from preview.eligibleStrategies — no hard-coded default; AC2) ──────

function MergeStrategyField({
  value,
  eligible,
  busy,
  onChange,
}: {
  readonly value: string;
  readonly eligible: readonly GitDeliveryMergeStrategy[];
  readonly busy: boolean;
  readonly onChange: (value: string) => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <label className={styles.cmpLabel}>
      {t("governedDelivery.ui.mergeStrategy")}{" "}
      <span className={styles.cmpSelect}>
        <select
          className="dlg-input"
          value={value}
          disabled={busy || eligible.length === 0}
          onChange={(e) => onChange(e.target.value)}
          aria-label={t("governedDelivery.ui.mergeStrategy")}
          data-testid="gm-strategy"
        >
          {eligible.length === 0 ? (
            <option value="">{t("governedDelivery.ui.runPreview")}</option>
          ) : (
            eligible.map((strategy) => (
              <option key={strategy} value={strategy}>
                {strategyLabel(strategy, t)}
              </option>
            ))
          )}
        </select>
        <span className={styles.cmpChevron} aria-hidden="true">
          <ChevronIcon size={14} />
        </span>
      </span>
    </label>
  );
}

function StrategySelector({
  form,
  preview,
  busy,
  onChange,
}: {
  readonly form: MergeForm;
  readonly preview: GitDeliveryMergePreviewResponse | null;
  readonly busy: boolean;
  readonly onChange: <K extends keyof MergeForm>(key: K, value: MergeForm[K]) => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const eligible = preview?.eligibleStrategies ?? [];
  const requestedIneligible = preview !== null && !preview.requestedStrategyEligible;
  return (
    <section className={styles.cmpSection} aria-label={t("governedDelivery.ui.mergeStrategy")}>
      <h3 className={styles.cmpHeading}>
        <GitIcon size={12} /> {t("governedDelivery.ui.strategy")}
      </h3>
      <MergeStrategyField
        value={form.mergeStrategy}
        eligible={eligible}
        busy={busy}
        onChange={(value) => onChange("mergeStrategy", value)}
      />
      {requestedIneligible ? (
        <p className={styles.cmpFact} role="note" data-field="strategy-ineligible">
          {t("governedDelivery.ui.strategyIneligible", {
            strategy: strategyLabel(preview.requestedStrategy, t),
          })}{" "}
          {preview.selectedDefaultStrategy !== undefined
            ? t("governedDelivery.ui.strategyDefault", {
                strategy: strategyLabel(preview.selectedDefaultStrategy, t),
              })
            : ""}
        </p>
      ) : null}
      <MergeCheckbox
        label={t("governedDelivery.ui.deleteBranch")}
        checked={form.deleteBranchAfterMerge}
        disabled={busy}
        onChange={(checked) => onChange("deleteBranchAfterMerge", checked)}
      />
    </section>
  );
}

// ─── Readiness + recommendation + policy panel (pure projection) ─────────────────────────────────────

function MergeReadinessPanel({
  preview,
}: {
  readonly preview: GitDeliveryMergePreviewResponse;
}): ReactNode {
  const tUi = useOptionalWidgetTranslate();
  return (
    <section
      className={styles.cmpSection}
      aria-label={tUi("governedDelivery.ui.readiness")}
      aria-live="polite"
      data-testid="gm-readiness"
    >
      <h3 className={styles.cmpHeading}>
        <InfoIcon size={12} /> {tUi("governedDelivery.ui.readiness")}
      </h3>
      <p className={styles.cmpFact} data-field="mergeable">
        {tUi("governedDelivery.ui.mergeable", {
          value: tUi(
            preview.readiness.mergeable ? "governedDelivery.ui.yes" : "governedDelivery.ui.no",
          ),
        })}
      </p>
      <GovernedPolicyFacts
        recommendation={preview.recommendation}
        policyOutcome={preview.policyOutcome}
        policyBlockReason={preview.policyBlockReason}
      />
      <p className={styles.cmpFact} data-field="risk">
        {tUi("governedDelivery.ui.riskSeverity", {
          riskClass: preview.riskClass,
          severity: preview.riskSeverity,
        })}
      </p>
      <p className={styles.cmpFact} data-field="approval">
        {tUi("governedDelivery.ui.approvalRequired", {
          value: tUi(
            preview.requiresApproval ? "governedDelivery.ui.yes" : "governedDelivery.ui.no",
          ),
        })}
      </p>
      {preview.readiness.blockers.length > 0 ? (
        <ul style={{ margin: 0, paddingLeft: "var(--space-4)", fontSize: "var(--text-caption)" }}>
          {preview.readiness.blockers.map((blocker) => (
            <li key={blocker.code} style={{ color: "var(--fg-muted)" }} data-blocker={blocker.code}>
              {tUi("governedDelivery.ui.blocker", {
                code: blocker.code,
                remediation: blocker.remediation,
              })}
              {blocker.actionHint !== undefined ? ` → ${blocker.actionHint}` : ""}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

// ─── Final high-risk approval affordance (gates the local UI; server still enforces the token) ───────

function MergeApprovalGate({
  confirmed,
  busy,
  onChange,
  server,
}: {
  readonly confirmed: boolean;
  readonly server: string | undefined;
  readonly busy: boolean;
  readonly onChange: (next: boolean) => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <section
      className={styles.cmpSection}
      aria-label={t("governedDelivery.ui.highRiskAria")}
      data-testid="gm-approval"
    >
      <h3 className={styles.cmpHeading}>
        <InfoIcon size={12} /> {t("governedDelivery.ui.highRisk")}
      </h3>
      <p className={styles.cmpFact}>{t("governedDelivery.ui.highRiskHint")}</p>
      {server === undefined ? null : (
        <p className={styles.cmpFact}>{t("governedDelivery.ui.mergeServer", { server })}</p>
      )}
      <MergeCheckbox
        label={t("governedDelivery.ui.confirmHighRisk")}
        checked={confirmed}
        disabled={busy}
        onChange={onChange}
      />
    </section>
  );
}

// ─── Outcome banner (text + icon; never colour alone) ──────────────────────────────────────────────

function outcomeCodes(outcome: GitDeliveryMergeExecuteResponse): readonly string[] {
  return [
    ...(outcome.merged !== undefined ? [`merged: ${outcome.merged ? "yes" : "no"}`] : []),
    ...(outcome.branchDeleted !== undefined
      ? [`branch deleted: ${outcome.branchDeleted ? "yes" : "no"}`]
      : []),
    ...(outcome.blockReason !== undefined ? [`reason: ${outcome.blockReason}`] : []),
    ...(outcome.mergeable !== undefined ? [`mergeable: ${outcome.mergeable ? "yes" : "no"}`] : []),
    ...(outcome.readinessBlockers ?? []).map((b) => {
      const actionHintSuffix = b.actionHint !== undefined ? ` → ${b.actionHint}` : "";
      return `blocker: ${b.code}${actionHintSuffix}`;
    }),
    ...governedDeliveryOutcomeDetails(outcome, outcome.mergeRejectionReason),
  ];
}

function MergeOutcome({
  outcome,
  error,
  pendingMessage,
}: {
  readonly outcome: GitDeliveryMergeExecuteResponse | null;
  readonly error: string | null;
  readonly pendingMessage: string;
}): ReactNode {
  if (pendingMessage !== "" && error === null) {
    return (
      <p
        data-testid="gm-outcome"
        style={{ fontSize: "var(--text-body-sm)", color: "var(--text-body)", margin: 0 }}
      >
        <InfoIcon size={12} /> {pendingMessage}
      </p>
    );
  }
  return (
    <GovernedDeliveryOutcome
      testId="gm-outcome"
      result={outcome}
      error={error}
      details={outcome === null ? [] : outcomeCodes(outcome)}
    />
  );
}

function mergeConfirmationMessage(
  confirmation: GitMergeConfirmation | undefined,
  translate: ReturnType<typeof useOptionalWidgetTranslate>,
): string {
  if (confirmation === undefined) return "";
  return translate(
    confirmation === "unconfirmed"
      ? "governedDelivery.ui.mergeUnconfirmed"
      : "governedDelivery.ui.mergeOutcomeUnknown",
  );
}

// ─── Card body ─────────────────────────────────────────────────────────────────────────────────────

function GovernedMergeBody({
  client,
  projectId,
  headBranchName,
  ownerAndRepo,
  baseBranchName,
  prExternalId,
  titleId,
  liveId,
}: {
  readonly client: GovernedMergeClient;
  readonly projectId: string;
  readonly headBranchName: string | undefined;
  readonly ownerAndRepo?: string | undefined;
  readonly baseBranchName?: string | undefined;
  readonly prExternalId?: string | undefined;
  readonly titleId: string;
  readonly liveId: string;
}): ReactNode {
  const tUi = useOptionalWidgetTranslate();
  const t = useOptionalWidgetTranslate();
  const [form, setForm] = useState<MergeForm>(() =>
    initialForm({ headBranchName, ownerAndRepo, baseBranchName, prExternalId }),
  );
  const [confirmed, setConfirmed] = useState(false);
  // The merge-target key the loaded preview is valid for. Empty until a preview loads.
  const [previewedKey, setPreviewedKey] = useState("");
  // The merge-target key of the last STARTED action: an outcome or error is rendered only while
  // the form still names the exact target it was produced for (same rule as the preview gate).
  const [actionKey, setActionKey] = useState("");
  const async = useGovernedMergeActions(client);
  const onChange = useCallback(<K extends keyof MergeForm>(key: K, value: MergeForm[K]): void => {
    setForm((f) => ({ ...f, [key]: value }));
  }, []);

  const onPreview = useCallback((): void => {
    const previewedTarget = targetKeyOf(form);
    setActionKey(previewedTarget);
    void async.runPreview(formToInput(form, projectId)).then((preview) => {
      if (preview === null) return;
      // Default the selection to the preview's chosen default strategy (AC2 — never a hard-coded UI
      // default). When the preview offers no default, fall back to the first eligible value.
      const next = preview.selectedDefaultStrategy ?? preview.eligibleStrategies[0] ?? "";
      // Pin the merge to the exact head the readiness decision was made against (fixes the previously
      // unpinned merge — see execute request construction in formToInput above).
      setForm((f) => ({
        ...f,
        mergeStrategy: next,
        expectedHeadRefHash: preview.headRefHash ?? "",
      }));
      // This preview is valid only for the target it was run against; a later target edit re-gates.
      setPreviewedKey(previewedTarget);
      // A fresh preview re-arms the high-risk confirmation.
      setConfirmed(false);
    });
  }, [async, form, projectId]);

  // The loaded preview must be for the CURRENT target — editing a target field after a preview re-gates
  // the merge until a fresh preview confirms the new target's readiness/approval (AC1).
  const targetKey = targetKeyOf(form);
  const confirmation = async.pendingConfirmation.get(pullKeyOf(form));
  const pendingMessage = mergeConfirmationMessage(confirmation, t);
  const preview = previewedKey === targetKey ? async.preview : null;
  const requiresApproval = preview?.requiresApproval ?? false;

  const onExecute = useCallback((): void => {
    setActionKey(targetKeyOf(form));
    const digest = preview?.repositoryDigest;
    const input = formToInput(form, projectId);
    async.runExecute(
      digest === undefined ? input : { ...input, expectedRepositoryDigest: digest },
      requiresApproval,
    );
  }, [async, form, preview?.repositoryDigest, projectId, requiresApproval]);

  // Preview needs the full target; execute additionally requires a loaded preview, a chosen strategy, a
  // mergeable PR, and — when the policy gates approval — the explicit high-risk confirmation.
  const canPreview =
    form.ownerAndRepo !== "" &&
    isValidPrNumber(form.prExternalId) &&
    form.baseBranchName !== "" &&
    form.headBranchName !== "";
  const mergeable = preview?.readiness.mergeable ?? false;
  const previewMatchesTarget = preview !== null;
  const visibleOutcome = actionKey === targetKey ? async.outcome : null;
  const visibleError = actionKey === targetKey ? async.error : null;
  const canExecute =
    canPreview &&
    previewMatchesTarget &&
    form.mergeStrategy !== "" &&
    mergeable &&
    confirmation === undefined &&
    (!requiresApproval || confirmed);
  return (
    <div
      className={styles.cmpForm}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--space-3)",
        padding: "var(--space-3)",
        overflow: "auto",
        height: "100%",
      }}
      aria-labelledby={titleId}
    >
      <h2 id={titleId} className={styles.cmpTitle}>
        <GitIcon size={14} /> {tUi("governedDelivery.ui.merge")}
      </h2>
      <p
        id={liveId}
        data-testid="gm-live"
        role="status"
        aria-live="polite"
        style={{
          position: "absolute",
          width: 1,
          height: 1,
          overflow: "hidden",
          clip: "rect(0 0 0 0)",
        }}
      >
        {governedDeliveryLiveText(
          { busy: async.busy, error: visibleError, outcome: visibleOutcome, preview },
          tUi,
          pendingMessage,
        )}
      </p>
      <MergeTargetFields form={form} busy={async.busy} onChange={onChange} />
      <StrategySelector form={form} preview={preview} busy={async.busy} onChange={onChange} />
      {preview !== null ? <MergeReadinessPanel preview={preview} /> : null}
      {requiresApproval ? (
        <MergeApprovalGate
          confirmed={confirmed}
          busy={async.busy}
          server={preview?.server}
          onChange={setConfirmed}
        />
      ) : null}
      <div className={styles.cmpActionRow}>
        <button
          type="button"
          className="dlg-btn"
          disabled={async.busy || !canPreview}
          onClick={onPreview}
        >
          {tUi("governedDelivery.ui.preview")}
        </button>
        <button
          type="button"
          className="dlg-btn dlg-primary"
          disabled={async.busy || !canExecute}
          onClick={onExecute}
          data-testid="gm-submit"
        >
          {t("governedDelivery.ui.mergePr")}
        </button>
      </div>
      <MergeOutcome outcome={visibleOutcome} error={visibleError} pendingMessage={pendingMessage} />
    </div>
  );
}

export interface GovernedMergeCardProps {
  /** The active project workspace root (acts as projectId). When absent, an empty state renders. */
  readonly projectId?: string | undefined;
  /** The head branch under review, carried from the governed Git flow Pull Request section. */
  readonly headBranchName?: string | undefined;
  /** Optional safe GitHub owner/repo inferred from configured remotes. */
  readonly ownerAndRepo?: string | undefined;
  /** Optional base branch inferred from upstream/current branch metadata. */
  readonly baseBranchName?: string | undefined;
  /** Optional PR number when a branch already has a known PR context. */
  readonly prExternalId?: string | undefined;
  /** DI seam; defaults to the real BFF client. */
  readonly client?: GovernedMergeClient;
}

export function GovernedMergeCard({
  projectId,
  headBranchName,
  ownerAndRepo,
  baseBranchName,
  prExternalId,
  client = DEFAULT_CLIENT,
}: GovernedMergeCardProps): ReactNode {
  const titleId = useId();
  const liveId = useId();
  const t = useOptionalWidgetTranslate();
  if (projectId === undefined || projectId === "") {
    return <GovernedEmpty testId="gm-empty" text={t("governedDelivery.ui.selectProjectMerge")} />;
  }
  return (
    <GovernedMergeBody
      client={client}
      projectId={projectId}
      headBranchName={headBranchName}
      ownerAndRepo={ownerAndRepo}
      baseBranchName={baseBranchName}
      prExternalId={prExternalId}
      titleId={titleId}
      liveId={liveId}
    />
  );
}
