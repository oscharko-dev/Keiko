"use client";

import {
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
  type WidgetMessageKey as MessageKey,
} from "@/lib/optional-widget-i18n";

// Governed GitHub pull request command center (Issue #477, Epic #470, ADR-0064). A per-project card,
// launched from the Publish section of the governed Git flow, that turns a published branch into a
// review-ready GitHub pull request through the governed PR gateway exposed by the BFF.
//
// It surfaces a deterministic, USER-EDITABLE metadata draft (title / body / risk narrative synthesized
// from the actual branch + risk context), a readiness summary that distinguishes "remote PR object
// exists" from "ready for review", the draft-vs-ready recommendation, reviewer/label/linkage
// suggestions, and the policy decision — then opens or updates the PR. Every answer is one of the shared
// messages: design-system/git-window.html#pull-request.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import type {
  GitPersonPullRequestReview,
  GitPersonSendRefused,
} from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import {
  isGitPersonSendRefused,
  fetchGitDeliveryPrApprove,
  fetchGitDeliveryPrExecute,
  fetchGitDeliveryPrPreview,
  fetchGitDeliveryPrDescriptionApply,
  fetchGitDeliveryPrDescriptionApprove,
  fetchGitDeliveryPrDescriptionPreview,
  fetchGitDeliveryPrDescriptionReview,
  fetchGitDeliveryPrDescriptionStatus,
  type GitDeliveryPrDescriptionProposalInput,
  type GitDeliveryPrDescriptionPreviewInput,
  type GitDeliveryPrDescriptionTarget,
  type GitDeliveryPrExecuteResponse,
  type GitDeliveryPrInput,
  type GitDeliveryPrKind,
  type GitDeliveryPrPreviewResponse,
  type PrDescriptionApplicationResultWire,
  type PrDescriptionApplicationStatus,
  type PrDescriptionLanguage,
} from "@/lib/api";
// `PR_DESCRIPTION_LANGUAGES` is a real value, not a type, so it stays a genuine runtime import.
// Sourced from the contract's own runtime subpath directly (never re-exported through `./api`,
// which is first-load-reachable from the desktop shell) so this small enum-of-languages value never
// drags `pr-description`'s validator module into the eager chunk (epic #3384 final-audit F18) —
// this card is already behind the `next/dynamic({ ssr: false })` boundary in widgets/repositoryHosts.tsx.
import { isBrowserSessionWait } from "@/lib/browser-session-wait";
import { sendOnce, UnansweredSendError } from "@/lib/unanswered-send";
import { isGitDeliveryRiskClass } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import {
  isGitPullRequestReadinessBlockerCode,
  isGitPullRequestRecommendation,
} from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import { PR_DESCRIPTION_LANGUAGES } from "@oscharko-dev/keiko-contracts/runtime/pr-description";

import { Icons } from "../../Icons";
import { restoreModalTriggerFocus } from "../../hooks/useModalInteractionLock";
import { BrowserSessionWait } from "../../BrowserSessionWait";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import { PersonPullRequestConfirmDialog } from "./git-client/PersonSendConfirmDialog";
import {
  knownRefusal,
  PersonSendNotice,
  PullRequestSentNotice,
  TechnicalDetails,
  type PersonSendReason,
  type PersonSendSteps,
} from "./git-client/person-send-notice";
import { GovernedEmpty, formatGovernedDeliveryError } from "./governed-delivery-shared";
import { failedAnswer, pullRequestAnswer, type PullRequestAnswer } from "./pull-request-answer";
import styles from "./GovernedPullRequestCard.module.css";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const GitIcon = Icons.git;
const CheckIcon = Icons.check;

// ─── Injected client (DI seam for tests) ────────────────────────────────────────────────────────

export interface GovernedPullRequestClient {
  readonly prPreview: typeof fetchGitDeliveryPrPreview;
  // #3387: the create/update mutation now requires an actually consumed, server-issued approval
  // claim unconditionally (epic #3384 correction 5) — never mode-denied merely because the mode is
  // lower. `runExecute` mints it from the identical command and attaches it before calling execute.
  // Optional only for compatibility with narrow injected clients. Execution fails closed when it
  // is absent; no caller may downgrade to an unapproved request.
  readonly prApprove: typeof fetchGitDeliveryPrApprove | undefined;
  readonly prExecute: typeof fetchGitDeliveryPrExecute;
  // #3399: the governed PR-description preview -> approve -> apply lifecycle. Optional for the same
  // reason as `prApprove` above — the panel renders nothing when a caller's client omits any of them.
  readonly prDescriptionPreview?: typeof fetchGitDeliveryPrDescriptionPreview;
  readonly prDescriptionReview?: typeof fetchGitDeliveryPrDescriptionReview;
  readonly prDescriptionApprove?: typeof fetchGitDeliveryPrDescriptionApprove;
  readonly prDescriptionApply?: typeof fetchGitDeliveryPrDescriptionApply;
  // #3390: the read-only status observation. Optional like `prDescriptionReview` — the panel simply
  // renders no status control for a client that omits it, and the preview -> approve -> apply
  // lifecycle above is unaffected either way.
  readonly prDescriptionStatus?: typeof fetchGitDeliveryPrDescriptionStatus;
}

const DEFAULT_CLIENT: GovernedPullRequestClient = {
  prPreview: fetchGitDeliveryPrPreview,
  prApprove: fetchGitDeliveryPrApprove,
  prExecute: fetchGitDeliveryPrExecute,
  prDescriptionPreview: fetchGitDeliveryPrDescriptionPreview,
  prDescriptionReview: fetchGitDeliveryPrDescriptionReview,
  prDescriptionApprove: fetchGitDeliveryPrDescriptionApprove,
  prDescriptionApply: fetchGitDeliveryPrDescriptionApply,
  prDescriptionStatus: fetchGitDeliveryPrDescriptionStatus,
};

// ─── Form state ───────────────────────────────────────────────────────────────────────────────────

// #3389 (epic #3384 correction 1): "to-ready" (mark ready) is deliberately NOT a member of this
// union. The draft->ready transition now requires the dedicated pr-mark-ready one-use approval,
// bound to base/head SHAs and a readiness digest this generic command-center card never resolves —
// it is offered only from the Coding Workbench's journey outcome, where those facts are already on
// hand from the journey read. "to-draft" (ready->draft) is unaffected; it stays a plain pr-update.
interface PrForm {
  readonly kind: GitDeliveryPrKind;
  readonly ownerAndRepo: string;
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly title: string;
  readonly body: string;
  readonly isDraft: boolean;
  readonly prExternalId: string;
  readonly draftTransition: "none" | "to-draft";
}
type PrFormChange = <K extends keyof PrForm>(key: K, value: PrForm[K]) => void;

type PrText = Readonly<Record<"title" | "body", string>>;
type TypedTarget = Partial<Omit<PrForm, keyof PrText>>;
const { alert: AlertIcon, error: ErrorIcon } = Icons;
const NO_TEXT: PrText = { title: "", body: "" };

type KnownTarget = Partial<
  Readonly<Record<"headBranchName" | "ownerAndRepo" | "baseBranchName", string | undefined>>
>;

/** What the person typed wins; a new pull request always takes the branch and repository in use. */
function currentForm(known: KnownTarget, typed: TypedTarget, text: PrText): PrForm {
  const form: PrForm = {
    kind: "pr-create",
    ownerAndRepo: known.ownerAndRepo ?? "",
    headBranchName: known.headBranchName ?? "",
    baseBranchName: known.baseBranchName ?? "",
    ...text,
    isDraft: false,
    prExternalId: "",
    draftTransition: "none",
    ...typed,
  };
  if (form.kind === "pr-update") return form;
  return {
    ...form,
    ownerAndRepo: known.ownerAndRepo ?? form.ownerAndRepo,
    headBranchName: known.headBranchName ?? form.headBranchName,
  };
}

function formToInput(form: PrForm, projectId: string): GitDeliveryPrInput {
  const shared = {
    projectId,
    ownerAndRepo: form.ownerAndRepo,
    headBranchName: form.headBranchName,
    baseBranchName: form.baseBranchName,
    title: form.title,
    body: form.body,
  };
  if (form.kind === "pr-create") {
    return { ...shared, kind: "pr-create", isDraft: form.isDraft };
  }
  return {
    ...shared,
    kind: "pr-update",
    prExternalId: form.prExternalId,
    convertToDraft: form.draftTransition === "to-draft",
    convertFromDraft: false,
  };
}

// A stable key over the PR-TARGET fields (not title/body, which the preview itself seeds). A
// loaded preview or finished outcome is only meaningful for the exact target it ran against;
// changing the action kind or any target field hides it, so a stale readiness panel or success
// banner can never describe a different, never-executed target (mirrors the merge card's gate).
function prTargetKeyOf(form: PrForm): string {
  return [
    form.kind,
    form.ownerAndRepo,
    form.headBranchName,
    form.baseBranchName,
    form.kind === "pr-update" ? form.prExternalId : "",
  ].join(" ");
}

// GitHub PR numbers are decimal digits; anything else can never resolve and only surfaces as an
// opaque provider error after the round-trip — reject it before the request leaves the card.
function isValidPrNumber(value: string): boolean {
  return /^\d+$/u.test(value);
}

// ─── Async actions hook (seq-guarded; surfaces preview / answer) ────────────────────────────────────

interface PrAsyncState {
  readonly preview: GitDeliveryPrPreviewResponse | null;
  /** What became of the last request: the pull request, or why there is none. */
  readonly answer: PullRequestAnswer | null;
  readonly busy: boolean;
  /** The new pull request the person is asked to confirm. */
  readonly ask: {
    readonly input: GitDeliveryPrInput;
    readonly review: GitPersonPullRequestReview;
  } | null;
}

interface PrAsync extends PrAsyncState {
  readonly runPreview: (input: GitDeliveryPrInput) => Promise<GitDeliveryPrPreviewResponse | null>;
  readonly runExecute: (input: GitDeliveryPrInput) => void;
  /** Reads what the person confirms before a new pull request is created. */
  readonly runAsk: (input: GitDeliveryPrInput) => void;
  readonly dropAsk: () => void;
  readonly dropAnswer: () => void;
}

// #3387: mints the approval the create/update mutation requires FIRST, from the exact same input,
// then attaches the returned claim to that input before execute: the claim is redeemable only for
// this same target, title and body. `prApprove` is optional on the client, but absence fails closed.
async function mintAndExecute(
  client: GovernedPullRequestClient,
  input: GitDeliveryPrInput,
): Promise<GitDeliveryPrExecuteResponse | GitPersonSendRefused> {
  if (client.prApprove === undefined) throw new Error("pr-approval-client-unavailable");
  const approved = await client.prApprove(input);
  if (isGitPersonSendRefused(approved)) return approved;
  return sendOnce(() => client.prExecute({ ...input, approval: approved.approval }));
}

const PR_IDLE: PrAsyncState = { preview: null, answer: null, busy: false, ask: null };

async function sendAnswer(
  client: GovernedPullRequestClient,
  input: GitDeliveryPrInput,
): Promise<PullRequestAnswer> {
  try {
    const outcome = await mintAndExecute(client, input);
    return isGitPersonSendRefused(outcome)
      ? { kind: "stopped", reason: knownRefusal(outcome.refusal) }
      : pullRequestAnswer(input, outcome);
  } catch (error) {
    if (error instanceof UnansweredSendError) return { kind: "stopped", reason: "no-answer" };
    return failedAnswer(error, input.kind === "pr-create" ? "not-created" : "not-updated");
  }
}

/** One request at a time: only the newest answer is shown. */
function usePrRequests(): {
  readonly state: PrAsyncState;
  readonly patch: (next: Partial<PrAsyncState>) => void;
  readonly run: (request: () => Promise<Partial<PrAsyncState>>) => Promise<boolean>;
} {
  const [state, setState] = useState(PR_IDLE);
  const newest = useRef(0);
  const patch = useCallback(
    (next: Partial<PrAsyncState>): void => setState((s) => ({ ...s, ...next })),
    [],
  );
  const run = useCallback(
    async (request: () => Promise<Partial<PrAsyncState>>): Promise<boolean> => {
      const token = (newest.current += 1);
      patch({ busy: true, answer: null, ask: null });
      const settled = await request();
      if (token !== newest.current) return false;
      patch({ ...settled, busy: false });
      return true;
    },
    [patch],
  );
  return { state, patch, run };
}

function useGovernedPrActions(client: GovernedPullRequestClient): PrAsync {
  const { state, patch, run } = usePrRequests();
  const runPreview = useCallback(
    async (input: GitDeliveryPrInput): Promise<GitDeliveryPrPreviewResponse | null> => {
      let preview: GitDeliveryPrPreviewResponse | null = null;
      const shown = await run(async () => {
        try {
          preview = await client.prPreview(input);
          return { preview };
        } catch (error) {
          return { answer: failedAnswer(error, "no-preview") };
        }
      });
      return shown ? preview : null;
    },
    [client, run],
  );
  const runExecute = useCallback(
    (input: GitDeliveryPrInput): void => {
      void run(async () => ({ answer: await sendAnswer(client, input) }));
    },
    [client, run],
  );
  const runAsk = useCallback(
    (input: GitDeliveryPrInput): void => {
      const own = { ...input, userInitiated: true as const };
      void run(async () => {
        try {
          return reviewedAsk(own, await client.prPreview(own));
        } catch (error) {
          return { answer: failedAnswer(error, "not-created") };
        }
      });
    },
    [client, run],
  );
  const dropAsk = useCallback((): void => patch({ ask: null }), [patch]);
  const dropAnswer = useCallback((): void => patch({ answer: null }), [patch]);

  return { ...state, runPreview, runExecute, runAsk, dropAsk, dropAnswer };
}

/** The question to the person, or why the pull request can't be created. */
function reviewedAsk(
  input: GitDeliveryPrInput,
  { review, headCommitSha }: GitDeliveryPrPreviewResponse,
): Pick<PrAsyncState, "ask"> | Pick<PrAsyncState, "answer"> {
  const refusal = review?.refusal;
  if (review === undefined || refusal !== undefined || headCommitSha === undefined)
    return { answer: { kind: "stopped", reason: knownRefusal(refusal ?? "no-branch") } };
  // #3394: the commit is the one this review names, never read again when the person confirms.
  const reviewed = { ...input, verifiedCommitSha: headCommitSha, reviewDigest: review.digest };
  return { ask: { input: reviewed, review } };
}

// ─── Metadata editor section ────────────────────────────────────────────────────────────────────

interface FieldsProps {
  readonly form: PrForm;
  readonly busy: boolean;
  readonly onChange: PrFormChange;
}

interface TextFieldProps {
  readonly label: string;
  /** The accessible name, where the visible label alone would be ambiguous. */
  readonly accessibleName?: string;
  readonly value: string;
  readonly busy: boolean;
  readonly onChange: (value: string) => void;
}

function TextField({ label, accessibleName, value, busy, onChange }: TextFieldProps): ReactNode {
  return (
    <label className={styles.cmpField}>
      {label}{" "}
      <input
        value={value}
        disabled={busy}
        onChange={(event) => onChange(event.target.value)}
        aria-label={accessibleName ?? label}
      />
    </label>
  );
}

interface NumberFieldProps extends Omit<TextFieldProps, "accessibleName"> {
  readonly hint: string;
  readonly hintTestId?: string;
}

/** A pull request number; anything but digits is explained at the field. */
function NumberField({
  label,
  value,
  busy,
  onChange,
  hint,
  hintTestId,
}: NumberFieldProps): ReactNode {
  const hintId = useId();
  const invalid = value !== "" && !isValidPrNumber(value);
  return (
    <label className={styles.cmpField}>
      {label}{" "}
      <input
        inputMode="numeric"
        value={value}
        disabled={busy}
        onChange={(event) => onChange(event.target.value)}
        aria-label={label}
        aria-invalid={invalid}
        aria-describedby={invalid ? hintId : undefined}
      />
      {invalid ? (
        <span id={hintId} className={styles.cmpInvalid} data-testid={hintTestId}>
          {hint}
        </span>
      ) : null}
    </label>
  );
}

/** What Keiko knows stands as a fact; only a value it doesn't know is asked for. */
function PrSourceFields({
  form,
  busy,
  onChange,
  known,
}: FieldsProps & { readonly known: KnownTarget }): ReactNode {
  const t = useTranslate();
  const isFact = (value: string | undefined): value is string =>
    form.kind === "pr-create" && value !== undefined && value !== "";
  const facts = [
    [t("gitClientWindow.confirm.push.repository"), known.ownerAndRepo],
    [t("gitClientWindow.confirm.pr.from"), known.headBranchName],
  ].filter((fact): fact is [string, string] => isFact(fact[1]));
  return (
    <>
      {facts.length === 0 ? null : (
        <dl className={styles.cmpFacts} data-testid="gpr-facts">
          {facts.map(([label, value]) => (
            <div key={label} className={styles.cmpFact}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {facts.length === 2 ? null : (
        <div className={styles.cmpRow}>
          {isFact(known.ownerAndRepo) ? null : (
            <TextField
              label={t("governedDelivery.ui.repository")}
              value={form.ownerAndRepo}
              busy={busy}
              onChange={(value) => onChange("ownerAndRepo", value)}
            />
          )}
          {isFact(known.headBranchName) ? null : (
            <TextField
              label={t("gitClientWindow.confirm.pr.from")}
              value={form.headBranchName}
              busy={busy}
              onChange={(value) => onChange("headBranchName", value)}
            />
          )}
        </div>
      )}
    </>
  );
}

function PrActionChoice({ form, busy, onChange }: FieldsProps): ReactNode {
  const t = useTranslate();
  const name = useId();
  return (
    <div
      role="radiogroup"
      className={styles.cmpSegments}
      aria-label={t("governedDelivery.ui.action")}
    >
      {(["pr-create", "pr-update"] as const).map((kind) => (
        <label key={kind}>
          <input
            type="radio"
            name={name}
            checked={form.kind === kind}
            disabled={busy}
            onChange={() => onChange("kind", kind)}
          />{" "}
          {t(kind === "pr-create" ? "governedDelivery.ui.create" : "governedDelivery.ui.update")}
        </label>
      ))}
    </div>
  );
}

function PrUpdateOnlyFields({ form, busy, onChange }: FieldsProps): ReactNode {
  const t = useTranslate();
  return (
    <div className={styles.cmpRow}>
      <NumberField
        label={t("governedDelivery.ui.prNumber")}
        value={form.prExternalId}
        busy={busy}
        onChange={(value) => onChange("prExternalId", value)}
        hint={t("governedDelivery.ui.prNumberHint")}
        hintTestId="gpr-pr-number-hint"
      />
      <label className={styles.cmpField}>
        {t("governedDelivery.ui.draftState")}{" "}
        <select
          value={form.draftTransition}
          disabled={busy}
          onChange={(e) => onChange("draftTransition", e.target.value as PrForm["draftTransition"])}
          aria-label={t("governedDelivery.ui.draftState")}
        >
          <option value="none">{t("governedDelivery.ui.noChange")}</option>
          <option value="to-draft">{t("governedDelivery.ui.toDraft")}</option>
        </select>
        <span data-testid="gpr-mark-ready-hint">{t("governedPullRequestCard.markReadyHint")}</span>
      </label>
    </div>
  );
}

function PrTextFields({ form, busy, onChange }: FieldsProps): ReactNode {
  const t = useTranslate();
  return (
    <>
      <TextField
        label={t("gitClientWindow.confirm.pr.into")}
        value={form.baseBranchName}
        busy={busy}
        onChange={(value) => onChange("baseBranchName", value)}
      />
      <TextField
        label={t("governedDelivery.ui.title")}
        accessibleName={t("governedDelivery.ui.prTitle")}
        value={form.title}
        busy={busy}
        onChange={(value) => onChange("title", value)}
      />
      <label className={styles.cmpField}>
        {t("governedDelivery.ui.body")}{" "}
        <textarea
          value={form.body}
          disabled={busy}
          onChange={(e) => onChange("body", e.target.value)}
          aria-label={t("governedDelivery.ui.prBody")}
        />
      </label>
    </>
  );
}

function PrDraftCheckbox({ form, busy, onChange }: FieldsProps): ReactNode {
  const t = useTranslate();
  if (form.kind !== "pr-create") return null;
  return (
    <label className={styles.cmpCheck}>
      <input
        type="checkbox"
        checked={form.isDraft}
        disabled={busy}
        onChange={(e) => onChange("isDraft", e.target.checked)}
      />
      <span className={styles.cmpBox} aria-hidden="true">
        <CheckIcon size={12} />
      </span>
      {t("governedDelivery.ui.openDraft")}
    </label>
  );
}

function PrMetadataFields(props: FieldsProps & { readonly known: KnownTarget }): ReactNode {
  const t = useTranslate();
  return (
    <section className={styles.cmpForm} aria-label={t("governedDelivery.ui.prMetadata")}>
      <PrActionChoice {...props} />
      {props.form.kind === "pr-update" ? <PrUpdateOnlyFields {...props} /> : null}
      <PrSourceFields {...props} />
      <PrTextFields {...props} />
      <PrDraftCheckbox {...props} />
    </section>
  );
}

function PrSuggestions({ preview }: { readonly preview: GitDeliveryPrPreviewResponse }): ReactNode {
  const tUi = useTranslate();
  return (
    <>
      {preview.suggestedLabels.length > 0 ? (
        <p className={styles.cmpNote} data-field="labels">
          {tUi("governedDelivery.ui.suggestedLabels", {
            value: preview.suggestedLabels.join(", "),
          })}
        </p>
      ) : null}
      {preview.suggestedIssueRefs.length > 0 ? (
        <p className={styles.cmpNote} data-field="linkage">
          {tUi("governedDelivery.ui.linkedIssues", {
            value: preview.suggestedIssueRefs.join(", "),
          })}
        </p>
      ) : null}
    </>
  );
}

function PrReadinessPolicy({
  preview,
}: {
  readonly preview: GitDeliveryPrPreviewResponse;
}): ReactNode {
  const t = useTranslate();
  const { recommendation, policyOutcome } = preview;
  const unknown = t("governedDelivery.ui.readinessUnknown");
  let policy = unknown;
  if (policyOutcome === "blocked") {
    policy = t("governedDelivery.ui.policyBlocked");
  } else if (policyOutcome === "allowed") {
    policy = t("governedDelivery.ui.policyAllowed");
  } else if (policyOutcome === "approval-gated") {
    policy = t("gitDelivery.policyDecision.approval-gated");
  }
  return (
    <>
      <p className={styles.cmpNote} data-field="recommendation">
        {t("governedDelivery.ui.recommendation", {
          value: isGitPullRequestRecommendation(recommendation)
            ? t(`governedDelivery.prRecommendation.${recommendation}`)
            : unknown,
        })}
      </p>
      <p className={styles.cmpNote} data-field="policy">
        {t("governedDelivery.ui.policy", { value: policy })}
      </p>
    </>
  );
}

function PrReadinessFacts({
  preview,
}: {
  readonly preview: GitDeliveryPrPreviewResponse;
}): ReactNode {
  const tUi = useTranslate();
  return (
    <>
      <p className={styles.cmpNote} data-field="objectExists">
        {tUi("governedDelivery.ui.remoteObject", {
          value: tUi(
            preview.readiness.objectExists
              ? "governedDelivery.ui.exists"
              : "governedDelivery.ui.notCreated",
          ),
        })}
      </p>
      <p className={styles.cmpNote} data-field="reviewReady">
        {tUi("governedDelivery.ui.reviewReady", {
          value: tUi(
            preview.readiness.reviewReady ? "governedDelivery.ui.yes" : "governedDelivery.ui.no",
          ),
        })}
      </p>
      <PrReadinessPolicy preview={preview} />
      <p className={styles.cmpNote} data-field="risk">
        {tUi("governedDelivery.ui.riskSeverity", {
          riskClass: isGitDeliveryRiskClass(preview.riskClass)
            ? tUi(`gitDelivery.risk.${preview.riskClass}`)
            : tUi("governedDelivery.ui.readinessUnknown"),
          severity: preview.riskSeverity,
        })}
      </p>
    </>
  );
}

// ─── Readiness + recommendation + suggestions panel (pure projection) ───────────────────────────────

function PrReadinessPanel({
  preview,
}: {
  readonly preview: GitDeliveryPrPreviewResponse;
}): ReactNode {
  const tUi = useTranslate();
  return (
    <section
      className={styles.cmpPanel}
      aria-label={tUi("governedDelivery.ui.readiness")}
      data-testid="gpr-readiness"
    >
      <h3 className={styles.cmpTitle}>{tUi("governedDelivery.ui.readiness")}</h3>
      <PrReadinessFacts preview={preview} />
      {preview.readiness.blockerCodes.length > 0 ? (
        <ul className={styles.cmpList}>
          {preview.readiness.blockerCodes.map((code) => (
            <li key={code} data-blocker={code}>
              {isGitPullRequestReadinessBlockerCode(code)
                ? tUi(`governedDelivery.prBlocker.${code}`)
                : tUi("governedDelivery.prBlocker.unknown")}
            </li>
          ))}
        </ul>
      ) : null}
      <PrSuggestions preview={preview} />
      <TechnicalDetails
        codes={[
          ...preview.readiness.blockerCodes.map((code) =>
            tUi("governedDelivery.ui.blockerDetail", { code }),
          ),
          ...(preview.policyBlockReason === undefined
            ? []
            : [tUi("governedDelivery.ui.policyDetail", { code: preview.policyBlockReason })]),
        ]}
      />
    </section>
  );
}

// ─── PR-description application (#3399, epic #3384 correction 4/7/10/11) ────────────────────────────
//
// Preview -> approve -> apply for the reviewed Keiko-generated description. The server renders
// `finalBody`/`managedRegion` — repository template and human text preserved outside one versioned
// managed region, the "by Keiko" attribution added by trusted code after model validation — so this
// panel shows that text byte-for-byte and never composes or edits it. The approval is one-use: a
// successful (or failed) apply always clears the local proposal so a second Apply click can never
// replay a spent approval; the fields must be re-previewed to mint a new one.

interface DescriptionForm {
  readonly ownerAndRepo: string;
  readonly prNumber: string;
  readonly language: PrDescriptionLanguage;
}
type DescriptionFormChange = <K extends keyof DescriptionForm>(
  key: K,
  value: DescriptionForm[K],
) => void;

// #3390 — a retained proposal and a bare pull request are two different degrees of knowledge, and
// the panel must open on whichever it was given. The Workbench hands over the full proposal while
// its holder still has it, and the pull request alone once that holder has let it lapse; in both
// cases the operator arrives on the right target rather than on an empty form.
function initialDescriptionForm(
  target: DescriptionSeed,
  retained: GitDeliveryPrDescriptionProposalInput | undefined,
): DescriptionForm {
  const prNumber = retained?.prNumber ?? target.prNumber;
  return {
    ownerAndRepo: retained?.ownerAndRepo ?? target.ownerAndRepo ?? "",
    prNumber: prNumber === undefined ? "" : String(prNumber),
    language: "en",
  };
}

/** What the caller knows about the description's pull request when no proposal is retained. */
interface DescriptionSeed {
  readonly ownerAndRepo: string | undefined;
  readonly prNumber: number | undefined;
}

// Owner audit b1-15 — `prNumber` arrives here as either the raw form string (which may carry
// leading zeros the user typed, e.g. "007") or `String(async.target.prNumber)`, a reconstruction of
// the server-issued number that never has any. Normalising through `Number` here means both sides
// of every previewedKey/targetKey comparison agree on the same PR regardless of which shape the
// caller had, instead of "007" silently failing to match its own already-completed preview "7".
function descriptionTargetKeyOf(ownerAndRepo: string, prNumber: string): string {
  return `${ownerAndRepo} ${String(Number(prNumber))}`;
}

interface DescriptionAsyncState {
  readonly result: PrDescriptionApplicationResultWire | null;
  // The exact target the current result/proposal was produced for — never the live form fields,
  // so an approve/apply can never be sent for a PR the user has since retargeted (mirrors
  // GovernedPullRequestBody's previewedKey/targetKey gate for the create/update form above).
  readonly target: GitDeliveryPrDescriptionTarget | null;
  readonly proposalId: string | null;
  readonly approved: boolean;
  /** The failure itself, so that a lost browser connection keeps its own words. */
  readonly error: unknown;
  readonly busy: boolean;
}

interface DescriptionAsync extends DescriptionAsyncState {
  readonly runPreview: (input: GitDeliveryPrDescriptionPreviewInput) => void;
  readonly runReview: (input: GitDeliveryPrDescriptionProposalInput) => void;
  readonly runApprove: () => void;
  readonly runApply: () => void;
  readonly runStatus: (target: GitDeliveryPrDescriptionTarget) => void;
}

// The three description methods, narrowed to non-optional: `PrDescriptionPanel` builds this only
// once all three are present on the injected client, so the hook below never has to branch on a
// partially-populated client mid-lifecycle (preview present but approve missing, etc.).
interface RequiredPrDescriptionClient {
  readonly prDescriptionPreview: typeof fetchGitDeliveryPrDescriptionPreview;
  readonly prDescriptionApprove: typeof fetchGitDeliveryPrDescriptionApprove;
  readonly prDescriptionApply: typeof fetchGitDeliveryPrDescriptionApply;
  readonly prDescriptionReview?: typeof fetchGitDeliveryPrDescriptionReview;
  readonly prDescriptionStatus?: typeof fetchGitDeliveryPrDescriptionStatus;
}

// Shared sequencing for the three description actions below: increments the guard token, marks
// busy, dispatches `run()`, and on the still-current response applies `onSettled`'s state patch — a
// stale (superseded) response is silently dropped, mirroring useGovernedPrActions' own seq guard.
function dispatchDescriptionAction<T>(
  seq: { current: number },
  setState: (updater: (s: DescriptionAsyncState) => DescriptionAsyncState) => void,
  handleError: (err: unknown, token: number) => void,
  run: () => Promise<T>,
  onSettled: (value: T) => Partial<DescriptionAsyncState>,
): void {
  const token = (seq.current += 1);
  setState((s) => ({ ...s, busy: true, error: null }));
  void run()
    .then((value) => {
      if (token !== seq.current) return;
      setState((s) => ({ ...s, busy: false, ...onSettled(value) }));
    })
    .catch((err: unknown) => handleError(err, token));
}

function descriptionPreviewAction(
  client: RequiredPrDescriptionClient,
  seq: { current: number },
  setState: (updater: (s: DescriptionAsyncState) => DescriptionAsyncState) => void,
  handleError: (err: unknown, token: number) => void,
  input: GitDeliveryPrDescriptionPreviewInput,
): void {
  const target: GitDeliveryPrDescriptionTarget = {
    projectId: input.projectId,
    ownerAndRepo: input.ownerAndRepo,
    prNumber: input.prNumber,
    ...(input.snapshotDigest === undefined ? {} : { snapshotDigest: input.snapshotDigest }),
  };
  dispatchDescriptionAction(
    seq,
    setState,
    handleError,
    () => client.prDescriptionPreview(input),
    (result) => ({
      result,
      target,
      proposalId: result.outcome === "preview" ? result.preview.proposalId : null,
      approved: false,
    }),
  );
}

function descriptionApproveAction(
  client: RequiredPrDescriptionClient,
  seq: { current: number },
  setState: (updater: (s: DescriptionAsyncState) => DescriptionAsyncState) => void,
  handleError: (err: unknown, token: number) => void,
  target: GitDeliveryPrDescriptionTarget,
  proposalId: string,
): void {
  dispatchDescriptionAction(
    seq,
    setState,
    handleError,
    () => client.prDescriptionApprove({ ...target, proposalId }),
    () => ({ approved: true }),
  );
}

function descriptionReviewAction(
  client: RequiredPrDescriptionClient,
  seq: { current: number },
  setState: (updater: (s: DescriptionAsyncState) => DescriptionAsyncState) => void,
  handleError: (err: unknown, token: number) => void,
  input: GitDeliveryPrDescriptionProposalInput,
): void {
  const review = client.prDescriptionReview;
  if (review === undefined) return;
  const { proposalId, ...target } = input;
  dispatchDescriptionAction(
    seq,
    setState,
    handleError,
    () => review(input),
    (result) => ({
      result,
      target,
      proposalId: result.outcome === "preview" ? proposalId : null,
      approved: false,
    }),
  );
}

// #3390: observe the applied description's CURRENT status for a PR identity, without generating
// anything. The governed draft-to-ready transition changes the PR's own `isDraft` identity, which
// leaves a previously confirmed status bound to an identity that no longer exists; this is the read
// that reconciles it. It mints no proposal and consumes no approval, so the pending lifecycle is
// reset to "nothing in flight" rather than carried forward against a status the user never
// previewed — and `canRefresh` keeps the control disabled while a proposal IS in flight, so this
// reset can never discard one.
function descriptionStatusAction(
  read: typeof fetchGitDeliveryPrDescriptionStatus,
  seq: { current: number },
  setState: (updater: (s: DescriptionAsyncState) => DescriptionAsyncState) => void,
  handleError: (err: unknown, token: number) => void,
  target: GitDeliveryPrDescriptionTarget,
): void {
  dispatchDescriptionAction(
    seq,
    setState,
    handleError,
    () => read(target),
    (result) => ({ result, target, proposalId: null, approved: false }),
  );
}

function descriptionApplyAction(
  client: RequiredPrDescriptionClient,
  seq: { current: number },
  setState: (updater: (s: DescriptionAsyncState) => DescriptionAsyncState) => void,
  handleError: (err: unknown, token: number) => void,
  target: GitDeliveryPrDescriptionTarget,
  proposalId: string,
): void {
  dispatchDescriptionAction(
    seq,
    setState,
    handleError,
    () => client.prDescriptionApply({ ...target, proposalId }),
    // One-use: the spent proposal/approval never carries forward to a second Apply click — but
    // `target` is kept so the just-applied result stays visible (still "the exact target the
    // current result was produced for"); only a fresh Preview mints a new proposal to approve.
    (result) => ({ result, proposalId: null, approved: false }),
  );
}

// The returned object is rebuilt every render regardless (it spreads `state`), so wrapping these in
// `useCallback` would buy no referential stability — plain closures keep the hook itself short.
function useGovernedPrDescriptionActions(
  client: RequiredPrDescriptionClient | undefined,
): DescriptionAsync {
  const [state, setState] = useState<DescriptionAsyncState>({
    result: null,
    target: null,
    proposalId: null,
    approved: false,
    error: null,
    busy: false,
  });
  const seq = useRef(0);

  const handleError = (err: unknown, token: number): void => {
    if (token !== seq.current) return;
    setState((s) => ({ ...s, busy: false, error: err }));
  };

  const runPreview = (input: GitDeliveryPrDescriptionPreviewInput): void => {
    if (client === undefined) return;
    descriptionPreviewAction(client, seq, setState, handleError, input);
  };

  const runReview = (input: GitDeliveryPrDescriptionProposalInput): void => {
    if (client === undefined) return;
    descriptionReviewAction(client, seq, setState, handleError, input);
  };

  const runApprove = (): void => {
    if (client === undefined || state.proposalId === null || state.target === null) return;
    descriptionApproveAction(client, seq, setState, handleError, state.target, state.proposalId);
  };

  const runApply = (): void => {
    if (
      client === undefined ||
      state.proposalId === null ||
      state.target === null ||
      !state.approved
    ) {
      return;
    }
    descriptionApplyAction(client, seq, setState, handleError, state.target, state.proposalId);
  };

  const runStatus = (target: GitDeliveryPrDescriptionTarget): void => {
    const read = client?.prDescriptionStatus;
    if (read === undefined) return;
    descriptionStatusAction(read, seq, setState, handleError, target);
  };

  return { ...state, runPreview, runReview, runApprove, runApply, runStatus };
}

function descriptionStateOf(
  result: PrDescriptionApplicationResultWire | null,
): PrDescriptionApplicationStatus["state"] | undefined {
  if (result === null) return undefined;
  if (result.outcome === "preview") return result.preview.status.state;
  if (result.outcome === "observed") return result.status.state;
  return "blocked";
}

function descriptionReasonOf(
  result: PrDescriptionApplicationResultWire | null,
): string | undefined {
  if (result === null) return undefined;
  if (result.outcome === "preview") return result.preview.status.reason;
  if (result.outcome === "observed") return result.status.reason;
  return result.reason;
}

const DESCRIPTION_STATE_LABEL_KEY: Readonly<
  Record<PrDescriptionApplicationStatus["state"], MessageKey>
> = {
  current: "governedPullRequestCard.description.state.current",
  stale: "governedPullRequestCard.description.state.stale",
  partial: "governedPullRequestCard.description.state.partial",
  fallback: "governedPullRequestCard.description.state.fallback",
  blocked: "governedPullRequestCard.description.state.blocked",
  failed: "governedPullRequestCard.description.state.failed",
};

// The level of each state: design-system/messages.html#mapping.
const DESCRIPTION_STATE_TONE = {
  current: "ok",
  stale: "warn",
  partial: "warn",
  fallback: "info",
  blocked: "warn",
  failed: "danger",
} as const satisfies Record<PrDescriptionApplicationStatus["state"], string>;
const TONE_ICON = { ok: Icons.success, info: Icons.info, warn: Icons.alert, danger: Icons.error };

function PrDescriptionStatus({
  result,
  t,
}: {
  readonly result: PrDescriptionApplicationResultWire | null;
  readonly t: I18nTranslate;
}): ReactNode {
  const state = descriptionStateOf(result);
  if (state === undefined) return null;
  const tone = DESCRIPTION_STATE_TONE[state];
  const Glyph = TONE_ICON[tone];
  const reason = descriptionReasonOf(result);
  return (
    <InlineMessage
      compact
      announce
      data-testid="gpr-description-state"
      data-state={state}
      tone={tone}
      icon={<Glyph size={16} />}
      title={t(DESCRIPTION_STATE_LABEL_KEY[state])}
    >
      <TechnicalDetails codes={reason === undefined ? [] : [reason]} />
    </InlineMessage>
  );
}

// Renders the server-rendered final body byte-for-byte: the repository template, human-authored
// text outside the managed region, and the trusted "by Keiko" attribution are composed server-side
// (epic #3384 Frozen Decisions 10/11) and must never be recomposed or re-derived in the browser.
function PrDescriptionPreviewBody({
  result,
  t,
}: {
  readonly result: PrDescriptionApplicationResultWire | null;
  readonly t: I18nTranslate;
}): ReactNode {
  if (result?.outcome !== "preview") return null;
  return (
    <div className={styles.cmpField}>
      <span>{t("governedPullRequestCard.description.previewCaption")}</span>
      <textarea
        data-testid="gpr-description-preview"
        readOnly
        rows={8}
        value={result.preview.finalBody}
        aria-label={t("governedPullRequestCard.description.previewCaption")}
      />
      <span>{result.preview.concurrencyLimitation}</span>
    </div>
  );
}

interface DescriptionFieldsProps {
  readonly form: DescriptionForm;
  readonly busy: boolean;
  readonly onChange: <K extends keyof DescriptionForm>(key: K, value: DescriptionForm[K]) => void;
  readonly t: I18nTranslate;
}

function PrDescriptionLanguageField({
  form,
  busy,
  onChange,
  t,
}: DescriptionFieldsProps): ReactNode {
  return (
    <label className={styles.cmpField}>
      {t("governedPullRequestCard.description.field.language")}{" "}
      <select
        value={form.language}
        disabled={busy}
        onChange={(e) => onChange("language", e.target.value as PrDescriptionLanguage)}
        aria-label={t("governedPullRequestCard.description.field.languageAria")}
      >
        {PR_DESCRIPTION_LANGUAGES.map((language) => (
          <option key={language} value={language}>
            {language.toUpperCase()}
          </option>
        ))}
      </select>
    </label>
  );
}

function PrDescriptionFields(props: DescriptionFieldsProps): ReactNode {
  const { form, busy, onChange, t } = props;
  // The visible labels say "Description …", never the bare words of the form above: two fields with
  // one accessible name in the same tree are ambiguous for assistive technology.
  return (
    <div className={styles.cmpRow}>
      <TextField
        label={t("governedPullRequestCard.description.field.repositoryAria")}
        value={form.ownerAndRepo}
        busy={busy}
        onChange={(value) => onChange("ownerAndRepo", value)}
      />
      <NumberField
        label={t("governedPullRequestCard.description.field.prNumberAria")}
        value={form.prNumber}
        busy={busy}
        onChange={(value) => onChange("prNumber", value)}
        hint={t("governedPullRequestCard.description.field.prNumberHint")}
      />
      <PrDescriptionLanguageField {...props} />
    </div>
  );
}

interface DescriptionButtonsProps {
  readonly busy: boolean;
  readonly canRefresh: boolean;
  readonly canPreview: boolean;
  readonly canApprove: boolean;
  readonly canApply: boolean;
  // `undefined` when the injected client carries no status reader — the control is then absent
  // rather than present-and-permanently-disabled, matching how the whole panel disappears for a
  // client without the preview/approve/apply trio.
  readonly onRefresh: (() => void) | undefined;
  readonly onPreview: () => void;
  readonly onApprove: () => void;
  readonly onApply: () => void;
  readonly t: I18nTranslate;
}

// Reading first, then the generate -> approve -> apply lifecycle.
function PrDescriptionButtons({
  busy,
  canRefresh,
  canPreview,
  canApprove,
  canApply,
  onRefresh,
  onPreview,
  onApprove,
  onApply,
  t,
}: DescriptionButtonsProps): ReactNode {
  return (
    <div className={styles.cmpActions}>
      {onRefresh === undefined ? null : (
        <Button
          data-testid="gpr-description-status-button"
          disabled={busy || !canRefresh}
          onClick={onRefresh}
        >
          {t("governedPullRequestCard.description.action.status")}
        </Button>
      )}
      <Button
        data-testid="gpr-description-preview-button"
        disabled={busy || !canPreview}
        onClick={onPreview}
      >
        {t("governedPullRequestCard.description.action.preview")}
      </Button>
      <Button
        data-testid="gpr-description-approve-button"
        disabled={busy || !canApprove}
        onClick={onApprove}
      >
        {t("governedPullRequestCard.description.action.approve")}
      </Button>
      <Button
        data-testid="gpr-description-apply-button"
        disabled={busy || !canApply}
        onClick={onApply}
      >
        {t("governedPullRequestCard.description.action.apply")}
      </Button>
    </div>
  );
}

function descriptionRefreshHint(
  hasPreviewed: boolean,
  stillValid: boolean,
  state: string | undefined,
  t: I18nTranslate,
): ReactNode {
  if (!hasPreviewed || (stillValid && state !== "stale")) return null;
  const message = stillValid
    ? t("governedPullRequestCard.description.refreshHint.stale")
    : t("governedPullRequestCard.description.refreshHint.targetChanged");
  return (
    <InlineMessage
      compact
      announce
      data-testid="gpr-description-refresh-hint"
      tone="warn"
      icon={<AlertIcon size={16} />}
      title={message}
    />
  );
}

// Present only once ALL three description methods are on the injected client (Frozen Decision 7:
// the whole preview -> approve -> apply lifecycle or none of it) — never a partially wired panel.
function requiredPrDescriptionClient(
  client: GovernedPullRequestClient,
): RequiredPrDescriptionClient | undefined {
  const { prDescriptionPreview, prDescriptionApprove, prDescriptionApply } = client;
  if (
    prDescriptionPreview === undefined ||
    prDescriptionApprove === undefined ||
    prDescriptionApply === undefined
  ) {
    return undefined;
  }
  return {
    prDescriptionPreview,
    prDescriptionApprove,
    prDescriptionApply,
    ...(client.prDescriptionReview === undefined
      ? {}
      : { prDescriptionReview: client.prDescriptionReview }),
    ...(client.prDescriptionStatus === undefined
      ? {}
      : { prDescriptionStatus: client.prDescriptionStatus }),
  };
}

interface DescriptionPanelFlags {
  readonly stillValid: boolean;
  readonly hasPreviewed: boolean;
  readonly visibleResult: PrDescriptionApplicationResultWire | null;
  readonly state: PrDescriptionApplicationStatus["state"] | undefined;
  readonly canPreview: boolean;
  readonly canRefresh: boolean;
  readonly canApprove: boolean;
  readonly canApply: boolean;
}

type DescriptionVisibility = Pick<
  DescriptionPanelFlags,
  "stillValid" | "hasPreviewed" | "visibleResult" | "state"
>;

// A preview/approval is shown only while the form still names the exact target it was produced for
// — mirrors GovernedPullRequestBody's previewedKey/targetKey gate for the create/update form above,
// applied to the description lifecycle's own (ownerAndRepo, prNumber) target.
function derivePrDescriptionVisibility(
  form: DescriptionForm,
  async: DescriptionAsync,
): DescriptionVisibility {
  const targetKey = descriptionTargetKeyOf(form.ownerAndRepo, form.prNumber);
  const previewedKey =
    async.target === null
      ? ""
      : descriptionTargetKeyOf(async.target.ownerAndRepo, String(async.target.prNumber));
  const stillValid = previewedKey !== "" && previewedKey === targetKey;
  const visibleResult = stillValid ? async.result : null;
  return {
    stillValid,
    hasPreviewed: async.target !== null,
    visibleResult,
    state: stillValid ? descriptionStateOf(visibleResult) : undefined,
  };
}

function derivePrDescriptionPanelFlags(
  form: DescriptionForm,
  async: DescriptionAsync,
): DescriptionPanelFlags {
  const visibility = derivePrDescriptionVisibility(form, async);
  const { stillValid, state } = visibility;
  return {
    ...visibility,
    canPreview: form.ownerAndRepo !== "" && isValidPrNumber(form.prNumber),
    // Observing needs only a named PR — and stays unavailable while a proposal is pending so the
    // status result can never replace a preview the user is still approving or applying.
    canRefresh:
      form.ownerAndRepo !== "" && isValidPrNumber(form.prNumber) && async.proposalId === null,
    canApprove: stillValid && async.proposalId !== null && !async.approved && state !== "stale",
    canApply: stillValid && async.proposalId !== null && async.approved && state !== "stale",
  };
}

function PrDescriptionFailure({ error }: { readonly error: unknown }): ReactNode {
  const t = useTranslate();
  if (error === null) return null;
  if (isBrowserSessionWait(error)) return <BrowserSessionWait />;
  return (
    <InlineMessage
      compact
      announce="now"
      data-testid="gpr-description-error"
      tone="danger"
      icon={<ErrorIcon size={16} />}
      title={t("governedPullRequestCard.description.failed.title")}
      body={t("governedPullRequestCard.description.failed.body")}
    >
      <TechnicalDetails codes={[formatGovernedDeliveryError(error)]} />
    </InlineMessage>
  );
}

function PrDescriptionPanelStatus({
  flags,
  error,
  t,
}: {
  readonly flags: DescriptionPanelFlags;
  readonly error: unknown;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <>
      {descriptionRefreshHint(flags.hasPreviewed, flags.stillValid, flags.state, t)}
      <PrDescriptionStatus result={flags.visibleResult} t={t} />
      <PrDescriptionPreviewBody result={flags.visibleResult} t={t} />
      <PrDescriptionFailure error={error} />
    </>
  );
}

function usePrDescriptionPreviewHandler(
  form: DescriptionForm,
  flags: DescriptionPanelFlags,
  async: DescriptionAsync,
  projectId: string,
): () => void {
  return useCallback((): void => {
    if (!flags.canPreview) return;
    async.runPreview({
      projectId,
      ownerAndRepo: form.ownerAndRepo,
      prNumber: Number(form.prNumber),
      language: form.language,
    });
  }, [async, flags.canPreview, form.language, form.ownerAndRepo, form.prNumber, projectId]);
}

function usePrDescriptionStatusHandler(
  form: DescriptionForm,
  flags: DescriptionPanelFlags,
  async: DescriptionAsync,
  projectId: string,
): () => void {
  return useCallback((): void => {
    if (!flags.canRefresh) return;
    async.runStatus({
      projectId,
      ownerAndRepo: form.ownerAndRepo,
      prNumber: Number(form.prNumber),
    });
  }, [async, flags.canRefresh, form.ownerAndRepo, form.prNumber, projectId]);
}

function useRetainedDescriptionProposal(
  async: DescriptionAsync,
  projectId: string,
  retainedProposal: GitDeliveryPrDescriptionProposalInput | undefined,
): void {
  const loadedProposal = useRef<string | null>(null);
  useEffect(() => {
    if (
      retainedProposal?.projectId !== projectId ||
      loadedProposal.current === retainedProposal.proposalId
    ) {
      return;
    }
    loadedProposal.current = retainedProposal.proposalId;
    async.runReview(retainedProposal);
  }, [async, projectId, retainedProposal]);
}

function useDescriptionForm(
  target: DescriptionSeed,
  retainedProposal: GitDeliveryPrDescriptionProposalInput | undefined,
): { readonly form: DescriptionForm; readonly onChange: DescriptionFormChange } {
  const [form, setForm] = useState<DescriptionForm>(() =>
    initialDescriptionForm(target, retainedProposal),
  );
  const onChange = useCallback(
    <K extends keyof DescriptionForm>(key: K, value: DescriptionForm[K]): void => {
      setForm((current) => ({ ...current, [key]: value }));
    },
    [],
  );
  return { form, onChange };
}

function PrDescriptionPanel({
  client,
  projectId,
  target,
  retainedProposal,
}: {
  readonly client: GovernedPullRequestClient;
  readonly projectId: string;
  readonly target: DescriptionSeed;
  readonly retainedProposal: GitDeliveryPrDescriptionProposalInput | undefined;
}): ReactNode {
  const { form, onChange } = useDescriptionForm(target, retainedProposal);
  const t = useTranslate();
  const descriptionClient = requiredPrDescriptionClient(client);
  const async = useGovernedPrDescriptionActions(descriptionClient);
  useRetainedDescriptionProposal(async, projectId, retainedProposal);
  const flags = derivePrDescriptionPanelFlags(form, async);
  const onPreview = usePrDescriptionPreviewHandler(form, flags, async, projectId);
  const onRefresh = usePrDescriptionStatusHandler(form, flags, async, projectId);

  if (descriptionClient === undefined) return null;

  return (
    <section
      className={styles.cmpPanel}
      aria-label={t("governedPullRequestCard.description.regionAria")}
      data-testid="gpr-description"
    >
      <h3 className={styles.cmpTitle}>{t("governedPullRequestCard.description.heading")}</h3>
      <PrDescriptionFields form={form} busy={async.busy} onChange={onChange} t={t} />
      {/* The text to approve stands before the buttons that approve it. */}
      <PrDescriptionPanelStatus flags={flags} error={async.error} t={t} />
      <PrDescriptionButtons
        busy={async.busy}
        canRefresh={flags.canRefresh}
        canPreview={flags.canPreview}
        canApprove={flags.canApprove}
        canApply={flags.canApply}
        onRefresh={descriptionClient.prDescriptionStatus === undefined ? undefined : onRefresh}
        onPreview={onPreview}
        onApprove={async.runApprove}
        onApply={async.runApply}
        t={t}
      />
    </section>
  );
}

// ─── Card body ─────────────────────────────────────────────────────────────────────────────────────

interface GovernedPullRequestBodyProps {
  readonly client: GovernedPullRequestClient;
  readonly projectId: string;
  readonly headBranchName: string | undefined;
  readonly ownerAndRepo: string | undefined;
  readonly baseBranchName: string | undefined;
  readonly descriptionPrNumber: number | undefined;
  readonly descriptionProposal: GitDeliveryPrDescriptionProposalInput | undefined;
  readonly titleId: string;
  readonly liveId: string;
  readonly steps: PersonSendSteps | undefined;
}

interface PrAnswerProps extends Pick<GovernedPullRequestBodyProps, "steps"> {
  readonly answer: PullRequestAnswer | null;
  readonly form: PrForm;
  /** Whether the answer is about the target in use; a step for another one is not offered. */
  readonly current: boolean;
  /** Each absent while the form lacks something for it. */
  readonly onSubmit: (() => void) | undefined;
  readonly onPreview: (() => void) | undefined;
  readonly dropAnswer: () => void;
  readonly submitRef: RefObject<HTMLButtonElement | null>;
  readonly previewRef: RefObject<HTMLButtonElement | null>;
}

/** The question before a new pull request; either answer gives the focus back. */
function PrQuestion({
  async: { ask, dropAsk, runExecute },
  submitRef,
}: {
  readonly async: PrAsync;
  readonly submitRef: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  if (ask === null) return null;
  const answer = (act: () => void): void => {
    act();
    restoreModalTriggerFocus(submitRef.current);
  };
  return (
    <PersonPullRequestConfirmDialog
      review={ask.review}
      headCommit={ask.input.verifiedCommitSha}
      onCancel={() => answer(dropAsk)}
      onConfirm={() => answer(() => runExecute(ask.input))}
    />
  );
}

/** The step takes its notice away with it, so the focus goes to the button that asks again. */
function answerSteps(
  reason: PersonSendReason,
  { steps, current, onSubmit, onPreview, dropAnswer, submitRef, previewRef }: PrAnswerProps,
): PersonSendSteps {
  if (!current) return {};
  const preview = reason === "no-preview";
  const onRetry = preview ? onPreview : onSubmit;
  const { push, fetch, ...others } = steps ?? {};
  const leaving = (step: PersonSendSteps["push"], name: "push" | "fetch"): PersonSendSteps =>
    step === undefined
      ? {}
      : {
          [name]: (trigger: HTMLButtonElement): void => {
            submitRef.current?.focus();
            dropAnswer();
            step(trigger);
          },
        };
  const retry =
    onRetry === undefined
      ? undefined
      : (): void => {
          (preview ? previewRef : submitRef).current?.focus();
          onRetry();
        };
  return {
    ...others,
    ...(retry === undefined ? {} : { checkAgain: retry, tryAgain: retry }),
    ...leaving(push, "push"),
    ...leaving(fetch, "fetch"),
  };
}

function PrAnswerNotice(props: PrAnswerProps): ReactNode {
  const { answer, form } = props;
  if (answer === null) return null;
  if (answer.kind !== "stopped")
    return <PullRequestSentNotice kind={answer.kind} number={answer.number} />;
  return (
    <PersonSendNotice
      reason={answer.reason}
      operation={form.kind === "pr-create" ? "pr" : "pr-update"}
      branch={answer.reason === "base-not-allowed" ? form.baseBranchName : form.headBranchName}
      steps={answerSteps(answer.reason, props)}
      codes={answer.codes}
      number={answer.number}
    />
  );
}

/**
 * Keeps the answer to a click in sight: it stands below the buttons, often under the card's edge.
 * Only the card scrolls; scrollIntoView would also move the workspace around the window.
 */
function PrAnswer(props: PrAnswerProps): ReactNode {
  const shown = props.answer;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const answer = ref.current;
    const card = answer?.parentElement;
    if (shown === null || !answer || !card) return;
    const end = answer.offsetTop + answer.offsetHeight;
    card.scrollTop = Math.max(card.scrollTop, end - card.clientHeight);
  }, [shown]);
  return shown === null ? null : (
    <div ref={ref}>
      <PrAnswerNotice {...props} />
    </div>
  );
}

// The visible title and the status line for what no message announces by itself.
function PrBodyHeader({
  titleId,
  liveId,
  liveText,
}: {
  readonly titleId: string;
  readonly liveId: string;
  readonly liveText: string;
}): ReactNode {
  const tUi = useTranslate();
  return (
    <>
      <h2 id={titleId} className={styles.cmpTitle}>
        <GitIcon size={16} /> {tUi("governedDelivery.ui.pullRequest")}
      </h2>
      <output id={liveId} data-testid="gpr-live" aria-live="polite" className="sr-only">
        {liveText}
      </output>
    </>
  );
}

function prSubmitLabel(kind: GitDeliveryPrKind, t: ReturnType<typeof useTranslate>): string {
  return t(kind === "pr-create" ? "governedDelivery.ui.createPr" : "governedDelivery.ui.updatePr");
}

function PrFormActionButtons({
  busy,
  canPreview,
  canExecute,
  kind,
  onPreview,
  onExecute,
  submitRef,
  previewRef,
}: {
  readonly busy: boolean;
  readonly canPreview: boolean;
  readonly canExecute: boolean;
  readonly kind: GitDeliveryPrKind;
  readonly onPreview: () => void;
  readonly onExecute: () => void;
  readonly submitRef: RefObject<HTMLButtonElement | null>;
  readonly previewRef: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const tUi = useTranslate();
  return (
    <div className={styles.cmpActions}>
      {/* Both keep the focus while a request runs, so the answer finds the person where they were. */}
      <Button
        ref={previewRef}
        disabled={!canPreview}
        aria-disabled={busy}
        onClick={busy ? undefined : onPreview}
      >
        {tUi("governedDelivery.ui.preview")}
      </Button>
      <Button
        ref={submitRef}
        variant="primary"
        disabled={!canExecute}
        aria-disabled={busy}
        onClick={busy ? undefined : onExecute}
        data-testid="gpr-submit"
      >
        {prSubmitLabel(kind, tUi)}
      </Button>
    </div>
  );
}

// Preview only needs the targets (it SYNTHESIZES a title/body suggestion); execute also needs a title.
function derivePrFormFlags(form: PrForm): { canPreview: boolean; canExecute: boolean } {
  const canPreview =
    form.ownerAndRepo !== "" &&
    form.headBranchName !== "" &&
    form.baseBranchName !== "" &&
    (form.kind === "pr-create" || isValidPrNumber(form.prExternalId));
  return { canPreview, canExecute: canPreview && form.title !== "" };
}

interface PrRenderState {
  readonly canPreview: boolean;
  readonly canExecute: boolean;
  readonly visiblePreview: GitDeliveryPrPreviewResponse | null;
  readonly visibleAnswer: PullRequestAnswer | null;
  /** The answer is about the target in use, so its next step still fits. */
  readonly current: boolean;
  readonly liveText: string;
}

function prLiveText(
  busy: boolean,
  { visiblePreview, visibleAnswer }: Pick<PrRenderState, "visiblePreview" | "visibleAnswer">,
  t: I18nTranslate,
): string {
  if (busy) return t("governedPullRequestCard.live.busy");
  // An answer announces itself.
  return visibleAnswer === null && visiblePreview !== null
    ? t("governedPullRequestCard.live.preview")
    : "";
}

// Bundles the pure per-render derivations. A preview is shown only while the form still names the
// exact target it was produced for. An answer stays until the person sets another target: a branch
// switched elsewhere must not swallow what became of a pull request.
function derivePrRenderState(
  { form, editKey }: Pick<PullRequestForm, "form" | "editKey">,
  async: PrAsyncState,
  previewedKey: string,
  asked: AskedForm | null,
  t: I18nTranslate,
): PrRenderState {
  const targetKey = prTargetKeyOf(form);
  const visible = {
    visiblePreview: previewedKey === targetKey ? async.preview : null,
    visibleAnswer: asked?.editKey === editKey ? async.answer : null,
  };
  const flags = derivePrFormFlags(form);
  return {
    ...flags,
    ...visible,
    current: asked !== null && prTargetKeyOf(asked.form) === targetKey,
    liveText: prLiveText(async.busy, visible, t),
  };
}

/** Seeds an empty title and body with what the preview composed for the branch it was asked for. */
type SeedText = (preview: GitDeliveryPrPreviewResponse) => void;

/** What the person set about the target; the branch in use may change without them. */
function editKeyOf(typed: TypedTarget): string {
  return JSON.stringify([
    typed.kind ?? "pr-create",
    typed.ownerAndRepo,
    typed.headBranchName,
    typed.baseBranchName,
    typed.prExternalId,
  ]);
}

/** The form an answer belongs to. */
interface AskedForm {
  readonly form: PrForm;
  readonly editKey: string;
}

function usePrFormActionHandlers(
  { form, editKey, seedText }: Pick<PullRequestForm, "form" | "editKey" | "seedText">,
  projectId: string,
  async: PrAsync,
): {
  readonly previewedKey: string;
  readonly asked: AskedForm | null;
  readonly onPreview: () => void;
  readonly onExecute: () => void;
} {
  // The targets the loaded preview and the last started action belong to.
  const [previewedKey, setPreviewedKey] = useState("");
  const [asked, setAsked] = useState<AskedForm | null>(null);
  const onPreview = useCallback((): void => {
    const previewedTarget = prTargetKeyOf(form);
    setAsked({ form, editKey });
    void async.runPreview(formToInput(form, projectId)).then((preview) => {
      if (preview === null) return;
      setPreviewedKey(previewedTarget);
      seedText(preview);
    });
  }, [async, editKey, form, projectId, seedText]);

  const onExecute = useCallback((): void => {
    const target = prTargetKeyOf(form);
    setAsked({ form, editKey });
    const input = formToInput(form, projectId);
    if (input.kind === "pr-create") {
      async.runAsk(input);
      return;
    }
    // #3394 review: the reviewed head commit is captured HERE, from the immediately-preceding
    // preview response — never re-read at execute time. Trusted only when that preview is still for
    // THIS exact target (mirrors derivePrVisibleState's own staleness gate): a preview left over
    // from a previous target must never be attached to a different one's execute call. Execute with
    // no verifiedCommitSha (no preview yet, or a stale one) still reaches the server, which fails
    // closed on the missing field rather than silently redeeming an unpinned command.
    const verifiedCommitSha = previewedKey === target ? async.preview?.headCommitSha : undefined;
    async.runExecute(verifiedCommitSha === undefined ? input : { ...input, verifiedCommitSha });
  }, [async, editKey, form, previewedKey, projectId]);

  return { previewedKey, asked, onPreview, onExecute };
}

interface PullRequestForm {
  readonly form: PrForm;
  readonly editKey: string;
  readonly onChange: PrFormChange;
  readonly seedText: SeedText;
}

function usePullRequestForm(known: KnownTarget): PullRequestForm {
  const [typed, setTyped] = useState<TypedTarget>({});
  // Title and body describe one branch: another one in use starts with its own.
  const [texts, setTexts] = useState<Readonly<Record<string, PrText>>>({});
  const branch = `branch:${known.headBranchName ?? ""}`;
  // An update names its pull request itself, so its text stays whatever branch is in use: until it
  // is edited, it shows the text of the branch the update was chosen on.
  const [updateFrom, setUpdateFrom] = useState(branch);
  const owner = typed.kind === "pr-update" ? "update" : branch;
  const source = owner === "update" ? updateFrom : branch;
  const text = texts[owner] ?? texts[source] ?? NO_TEXT;
  const changeText = useCallback(
    (next: (text: PrText) => PrText): void =>
      setTexts((all) => ({ ...all, [owner]: next(all[owner] ?? all[source] ?? NO_TEXT) })),
    [owner, source],
  );
  const onChange = useCallback(
    <K extends keyof PrForm>(key: K, value: PrForm[K]): void => {
      if (key === "title" || key === "body") changeText((text) => ({ ...text, [key]: value }));
      else setTyped((current) => ({ ...current, [key]: value }));
      if (key === "kind") setUpdateFrom(branch);
    },
    [branch, changeText],
  );
  const form = currentForm(known, typed, text);
  // A new pull request's preview describes the branch in use; an update can name any other.
  const describesSource =
    source === branch && form.headBranchName === (known.headBranchName ?? form.headBranchName);
  const seedText = useCallback<SeedText>(
    ({ composedTitle, composedBody }): void =>
      setTexts((all) => {
        // Filling in a preview's text is no edit: an update goes on following its branch's text,
        // unless the preview described another branch.
        const at = all[owner] === undefined && describesSource ? source : owner;
        const { title, body } = all[at] ?? all[source] ?? NO_TEXT;
        return { ...all, [at]: { title: title || composedTitle, body: body || composedBody } };
      }),
    [describesSource, owner, source],
  );
  return { form, editKey: editKeyOf(typed), onChange, seedText };
}

function renderPrDescriptionPanel(
  client: GovernedPullRequestClient,
  projectId: string,
  target: DescriptionSeed,
  retainedProposal: GitDeliveryPrDescriptionProposalInput | undefined,
): ReactNode {
  return (
    <PrDescriptionPanel
      client={client}
      projectId={projectId}
      target={target}
      retainedProposal={retainedProposal}
    />
  );
}

function GovernedPullRequestBody(props: GovernedPullRequestBodyProps): ReactNode {
  const { client, projectId, ownerAndRepo, titleId, liveId } = props;
  const t = useTranslate();
  const pullRequest = usePullRequestForm(props);
  const { form, onChange } = pullRequest;
  const async = useGovernedPrActions(client);
  const actions = usePrFormActionHandlers(pullRequest, projectId, async);
  const { onPreview, onExecute, previewedKey, asked } = actions;
  const view = derivePrRenderState(pullRequest, async, previewedKey, asked, t);
  const submitRef = useRef<HTMLButtonElement>(null);
  const previewRef = useRef<HTMLButtonElement>(null);
  return (
    <div className={styles.cmpView} aria-labelledby={titleId}>
      <PrBodyHeader titleId={titleId} liveId={liveId} liveText={view.liveText} />
      <PrMetadataFields form={form} busy={async.busy} onChange={onChange} known={props} />
      <PrFormActionButtons
        busy={async.busy}
        canPreview={view.canPreview}
        canExecute={view.canExecute}
        kind={form.kind}
        onPreview={onPreview}
        onExecute={onExecute}
        submitRef={submitRef}
        previewRef={previewRef}
      />
      <PrAnswer
        answer={view.visibleAnswer}
        form={asked?.form ?? form}
        current={view.current}
        onSubmit={view.canExecute ? onExecute : undefined}
        onPreview={view.canPreview ? onPreview : undefined}
        dropAnswer={async.dropAnswer}
        submitRef={submitRef}
        previewRef={previewRef}
        steps={props.steps}
      />
      <PrQuestion async={async} submitRef={submitRef} />
      {view.visiblePreview !== null ? <PrReadinessPanel preview={view.visiblePreview} /> : null}
      {renderPrDescriptionPanel(
        client,
        projectId,
        { ownerAndRepo, prNumber: props.descriptionPrNumber },
        props.descriptionProposal,
      )}
    </div>
  );
}

export interface GovernedPullRequestCardProps {
  /** The active project workspace root (acts as projectId). When absent, an empty state renders. */
  readonly projectId?: string | undefined;
  /** The published head branch, passed from the governed Git flow Publish section. */
  readonly headBranchName?: string | undefined;
  /** Optional safe GitHub owner/repo inferred from configured remotes. */
  readonly ownerAndRepo?: string | undefined;
  /** Optional base branch inferred from upstream/current branch metadata. */
  readonly baseBranchName?: string | undefined;
  /**
   * The pull request the description belongs to, when it is known without a retained proposal —
   * the Workbench hands this over once its held proposal has lapsed, so the panel still opens on
   * the right pull request instead of an empty form (#3390).
   */
  readonly descriptionPrNumber?: number | undefined;
  /** Exact server-held Workbench proposal to review without a second model generation. */
  readonly descriptionProposal?: GitDeliveryPrDescriptionProposalInput | undefined;
  /** Next steps this window offers after a refusal, such as the push the pull request waits for. */
  readonly steps?: PersonSendSteps | undefined;
  /** DI seam; defaults to the real BFF client. */
  readonly client?: GovernedPullRequestClient;
}

export function GovernedPullRequestCard({
  projectId,
  headBranchName,
  ownerAndRepo,
  baseBranchName,
  descriptionPrNumber,
  descriptionProposal,
  steps,
  client = DEFAULT_CLIENT,
}: GovernedPullRequestCardProps): ReactNode {
  const t = useTranslate();
  const titleId = useId();
  const liveId = useId();
  if (projectId === undefined || projectId === "") {
    return <GovernedEmpty testId="gpr-empty" text={t("governedDelivery.ui.selectProjectPr")} />;
  }
  return (
    // Another repository starts with an empty form and no answer from the last one.
    <GovernedPullRequestBody
      key={projectId}
      client={client}
      projectId={projectId}
      headBranchName={headBranchName}
      ownerAndRepo={ownerAndRepo}
      baseBranchName={baseBranchName}
      descriptionPrNumber={descriptionPrNumber}
      descriptionProposal={descriptionProposal}
      titleId={titleId}
      liveId={liveId}
      steps={steps}
    />
  );
}
