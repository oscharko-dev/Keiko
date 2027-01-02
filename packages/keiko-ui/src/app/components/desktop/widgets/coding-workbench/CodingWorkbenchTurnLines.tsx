"use client";

import { useId, useState, type ReactNode } from "react";
import { useLocale, type Locale } from "@/lib/i18n";
import { Icons } from "../../Icons";
import { Button, type ButtonProps } from "../shared/Button";
import { DisclosureChevron } from "./CodingWorkbenchDisclosureChevron";
import { CodingWorkbenchRunReport } from "./CodingWorkbenchRunReport";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { modelStepFailureFact, runFailureFact } from "./codingWorkbenchLabels";
import type { DeliveryStep, MissedStep, MissedStepCause } from "./codingWorkbenchMissedSteps";
import type { TurnFailure, TurnVerification, VerifierId } from "./codingWorkbenchTurnFacts";
import styles from "./CodingWorkbenchTurnSummary.module.css";

/** Writes a request into the message field; the person reads it and sends it. */
export interface TurnDrafts {
  readonly insert: (request: string) => void;
  /** The sentence that says why nothing can be drafted now; absent while it can. */
  readonly blockedId: string | undefined;
}

/**
 * An action that writes a request into the message field. While the person's own text is there it
 * stays in place and says why it waits: it neither vanishes at the first key nor replaces the text.
 */
export function DraftButton({
  drafts,
  request,
  ...button
}: Omit<ButtonProps, "onClick"> & {
  readonly drafts: TurnDrafts;
  readonly request: string;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const blocked = drafts.blockedId !== undefined;
  return (
    <Button
      {...button}
      title={t("codingWorkbench.turnSummary.draftTitle")}
      aria-disabled={blocked}
      aria-describedby={drafts.blockedId}
      onClick={() => {
        if (!blocked) drafts.insert(request);
      }}
    />
  );
}

type LineTone = "calm" | "success" | "warning" | "failure";

const TONE_ICONS = {
  success: Icons.check,
  warning: Icons.warning,
  failure: Icons.error,
} as const;

function LineMark({ tone }: { readonly tone: LineTone }): ReactNode {
  if (tone === "calm") return null;
  const Mark = TONE_ICONS[tone];
  return <Mark size={14} aria-hidden="true" />;
}

function HelpButton({
  helpId,
  open,
  onOpen,
}: {
  readonly helpId: string;
  readonly open: boolean;
  readonly onOpen: (open: boolean) => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-expanded={open}
      aria-controls={helpId}
      onClick={() => {
        onOpen(!open);
      }}
    >
      {t("codingWorkbench.turnSummary.help")}
      <DisclosureChevron />
    </Button>
  );
}

/** One line of the card: what happened, why, what the person can do, and one action. */
function TurnLine({
  tone,
  title,
  why,
  help,
  helpSaysWhy = false,
  action,
}: {
  readonly tone: LineTone;
  readonly title: string;
  readonly why?: string | undefined;
  readonly help?: ReactNode;
  /** The opened help begins with the reason in full, so the short one gives way to it. */
  readonly helpSaysWhy?: boolean;
  readonly action?: ReactNode;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const helpId = useId();
  return (
    <li data-tone={tone}>
      <LineMark tone={tone} />
      <span>{title}</span>
      {why === undefined || (helpSaysWhy && open) ? null : (
        <span className={styles.cmpTurnWhy}>{why}</span>
      )}
      {help === undefined && action === undefined ? null : (
        <span className={styles.cmpTurnLineEnd}>
          {help === undefined ? null : <HelpButton helpId={helpId} open={open} onOpen={setOpen} />}
          {action}
        </span>
      )}
      {help === undefined ? null : (
        <div id={helpId} className={styles.cmpTurnHelp} hidden={!open}>
          {help}
        </div>
      )}
    </li>
  );
}

function verifierName(verifier: VerifierId | undefined, t: CodingWorkbenchTranslate): string {
  return verifier === undefined
    ? t("codingWorkbench.turnSummary.check")
    : t(`codingWorkbench.verification.verifier.${verifier}`);
}

type UnrunCause = NonNullable<TurnVerification["reason"] | TurnVerification["gap"]>;

function unrunCause({ reason, gap }: TurnVerification): UnrunCause {
  return reason ?? gap ?? "not-run";
}

const CAUSES_WITH_HELP = [
  "waiting-for-trust",
  "isolation-unavailable",
  "scripts-refused",
  "dependencies-unavailable",
] as const;

function unrunHelp(cause: UnrunCause, t: CodingWorkbenchTranslate): string | undefined {
  const known = CAUSES_WITH_HELP.find((candidate) => candidate === cause);
  return known === undefined ? undefined : t(`codingWorkbench.turnSummary.checkHelp.${known}`);
}

/** Why a check did not run and what helps, as one text for the step in the conversation. */
export function unrunCheckSentences(cause: UnrunCause, t: CodingWorkbenchTranslate): string {
  return [unrunWhy(cause, t), unrunHelp(cause, t)].filter((part) => part !== undefined).join(" ");
}

function unrunWhy(cause: UnrunCause, t: CodingWorkbenchTranslate): string {
  // A check that ended with a verdict is no unrun one; its report left a step out.
  if (cause === "passed" || cause === "failed-check" || cause === "check-failed")
    return t("codingWorkbench.turnSummary.checkWhy.not-run");
  return t(`codingWorkbench.turnSummary.checkWhy.${cause}`);
}

const PLURAL_VERIFIERS: ReadonlySet<VerifierId | undefined> = new Set(["test", "targeted-test"]);

function unrunTitle(
  checks: readonly TurnVerification[],
  t: CodingWorkbenchTranslate,
  locale: Locale,
): string {
  const [first] = checks;
  if (first !== undefined && checks.length === 1) {
    const verifier = verifierName(first.verifierId, t);
    if (first.passed > 0) return t("codingWorkbench.turnSummary.checkPartial", { verifier });
    return PLURAL_VERIFIERS.has(first.verifierId)
      ? t("codingWorkbench.turnSummary.checkNotRun.plural", { verifier })
      : t("codingWorkbench.turnSummary.checkNotRun", { verifier });
  }
  const verifiers = new Intl.ListFormat(locale).format(
    checks.map(({ verifierId }) => verifierName(verifierId, t)),
  );
  return t("codingWorkbench.turnSummary.checksNotRun", { verifiers });
}

function recheckRequest(
  checks: readonly TurnVerification[],
  t: CodingWorkbenchTranslate,
  locale: Locale,
): string {
  const named = checks.flatMap(({ verifierId }) =>
    verifierId === undefined ? [] : [verifierName(verifierId, t)],
  );
  if (named.length === 0) return t("codingWorkbench.verification.recheckAllPrompt");
  return t("codingWorkbench.verification.recheckPrompt", {
    verifier: new Intl.ListFormat(locale).format(named),
  });
}

function recheckLabel(cause: UnrunCause, t: CodingWorkbenchTranslate): string {
  if (cause === "no-check-run") return t("codingWorkbench.verification.checkNow");
  if (cause === "budget-exhausted") return t("codingWorkbench.verification.continue");
  return t("codingWorkbench.verification.recheck");
}

function UnrunLine({
  checks,
  cause,
  soleCheck,
  drafts,
}: {
  readonly checks: readonly TurnVerification[];
  readonly cause: UnrunCause;
  readonly soleCheck: boolean;
  readonly drafts: TurnDrafts | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const locale = useLocale();
  if (cause === "no-runnable-steps")
    return (
      <TurnLine
        tone="calm"
        title={soleCheck ? t("codingWorkbench.turnSummary.noCheck") : unrunTitle(checks, t, locale)}
        why={t("codingWorkbench.turnSummary.checkWhy.no-runnable-steps")}
      />
    );
  return (
    <TurnLine
      tone="warning"
      title={unrunTitle(checks, t, locale)}
      why={unrunWhy(cause, t)}
      help={unrunHelp(cause, t)}
      action={
        drafts === undefined ? undefined : (
          <DraftButton size="sm" drafts={drafts} request={recheckRequest(checks, t, locale)}>
            {recheckLabel(cause, t)}
          </DraftButton>
        )
      }
    />
  );
}

interface CheckLine {
  readonly key: string;
  readonly checks: readonly TurnVerification[];
  readonly cause: UnrunCause | undefined;
}

/**
 * One line per check and verdict, however often it ran; checks that did not run for the same reason
 * share one, so it is said once.
 */
function checkLines(checks: readonly TurnVerification[]): readonly CheckLine[] {
  const lines: CheckLine[] = [];
  for (const check of checks) {
    const cause = check.failed > 0 || check.unchecked === 0 ? undefined : unrunCause(check);
    const shared = lines.findIndex((line) => sharesLine(line, check, cause));
    const line = lines[shared];
    if (line === undefined) lines.push({ key: check.key, checks: [check], cause });
    else if (!line.checks.some(({ verifierId }) => verifierId === check.verifierId))
      lines[shared] = { ...line, checks: [...line.checks, check] };
  }
  return lines;
}

function sharesLine(
  { checks: [first], cause: shown }: CheckLine,
  check: TurnVerification,
  cause: UnrunCause | undefined,
): boolean {
  if (first === undefined || shown !== cause) return false;
  if (cause === undefined)
    return (
      first.verifierId === check.verifierId &&
      first.failed > 0 === check.failed > 0 &&
      first.scriptChanged === check.scriptChanged
    );
  // A check that ran in part has a title of its own.
  return first.passed === 0 && check.passed === 0;
}

function CheckLineRow({
  line,
  sole,
  drafts,
}: {
  readonly line: CheckLine;
  /** No other check of the request has a line. */
  readonly sole: boolean;
  readonly drafts: TurnDrafts | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { checks, cause } = line;
  if (cause !== undefined)
    return <UnrunLine checks={checks} cause={cause} soleCheck={sole} drafts={drafts} />;
  const [check] = checks;
  if (check === undefined) return null;
  const verifier = verifierName(check.verifierId, t);
  const why =
    check.scriptChanged === true ? t("codingWorkbench.turnSummary.checkScriptChanged") : undefined;
  return check.failed > 0 ? (
    <TurnLine
      tone="failure"
      title={t("codingWorkbench.turnSummary.checkFailed", { verifier })}
      why={why}
    />
  ) : (
    <TurnLine
      tone="success"
      title={t("codingWorkbench.turnSummary.checkPassed", { verifier })}
      why={why}
    />
  );
}

const MISSED_WITH_HELP = [
  "git-refused",
  "not-allowed",
  "not-reviewable",
  "unsaved",
  "protected-branch",
  "signing",
  "github-access",
  "github-connection-required",
  "github-origin-required",
  "unconfirmed",
] as const satisfies readonly MissedStepCause[];

// The person can review these in Git. A repeated request could fail again or duplicate a push.
const SETTLED_IN_GIT: ReadonlySet<MissedStepCause> = new Set([
  "not-allowed",
  "not-reviewable",
  "git-refused",
  "verified-commit-required",
  "remote-required",
  "unconfirmed",
]);

function MissedStepLine({
  missed: { step, cause },
  drafts,
  onOpenGit,
}: {
  readonly missed: MissedStep;
  readonly drafts: TurnDrafts | undefined;
  readonly onOpenGit: (() => void) | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const helped = MISSED_WITH_HELP.find((candidate) => candidate === cause);
  const kind = cause === "unconfirmed" ? "unconfirmed" : "missed";
  return (
    <TurnLine
      tone={cause === "failed" ? "failure" : "warning"}
      title={t(`codingWorkbench.turnSummary.${kind}.${step}`)}
      why={t(`codingWorkbench.turnSummary.missedWhy.${cause}`)}
      help={
        helped === undefined ? undefined : t(`codingWorkbench.turnSummary.missedHelp.${helped}`)
      }
      action={<MissedStepAction step={step} cause={cause} drafts={drafts} onOpenGit={onOpenGit} />}
    />
  );
}

function needsGitHubSetup(cause: MissedStepCause): boolean {
  return cause === "github-connection-required" || cause === "github-origin-required";
}

function MissedStepAction({
  step,
  cause,
  drafts,
  onOpenGit,
}: {
  readonly step: DeliveryStep;
  readonly cause: MissedStepCause;
  readonly drafts: TurnDrafts | undefined;
  readonly onOpenGit: (() => void) | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (needsGitHubSetup(cause)) return null;
  if (SETTLED_IN_GIT.has(cause))
    return onOpenGit === undefined ? null : (
      <Button size="sm" onClick={onOpenGit}>
        {t("codingWorkbench.turnSummary.openGit")}
      </Button>
    );
  return drafts === undefined ? null : (
    <DraftButton
      size="sm"
      drafts={drafts}
      request={t(`codingWorkbench.turnSummary.retryPrompt.${step}`)}
    >
      {t("codingWorkbench.turnSummary.retry")}
    </DraftButton>
  );
}

/** What the person can do about a failed run, with the error report that some causes ask for. */
function FailureHelp({
  failure: { code, cause, runId },
}: {
  readonly failure: TurnFailure;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const step = code === "model-turn-failed" ? modelStepFailureFact(cause, t) : undefined;
  return (
    <>
      <p>{step ?? runFailureFact(code, t)}</p>
      <CodingWorkbenchRunReport runId={runId} />
    </>
  );
}

function FailureLine({ failure }: { readonly failure: TurnFailure }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { cause } = failure;
  return (
    <TurnLine
      tone="failure"
      title={t("codingWorkbench.turnSummary.runFailed")}
      why={cause === undefined ? undefined : t(`codingWorkbench.turnSummary.failureWhy.${cause}`)}
      help={<FailureHelp failure={failure} />}
      helpSaysWhy
    />
  );
}

/** Whether a line offers an action that writes into the message field. */
export function linesOfferDraft(
  missed: readonly MissedStep[],
  checks: readonly TurnVerification[],
): boolean {
  return (
    missed.some(({ cause }) => !SETTLED_IN_GIT.has(cause) && !needsGitHubSetup(cause)) ||
    checkLines(checks).some(({ cause }) => cause !== undefined && cause !== "no-runnable-steps")
  );
}

export function CodingWorkbenchTurnLines({
  failure,
  missed,
  checks,
  drafts,
  onOpenGit,
}: {
  readonly failure: TurnFailure | undefined;
  readonly missed: readonly MissedStep[];
  readonly checks: readonly TurnVerification[];
  readonly drafts: TurnDrafts | undefined;
  readonly onOpenGit: (() => void) | undefined;
}): ReactNode {
  if (failure === undefined && missed.length === 0 && checks.length === 0) return null;
  const lines = checkLines(checks);
  return (
    <ul className={styles.cmpTurnLinesList}>
      {failure === undefined ? null : <FailureLine failure={failure} />}
      {missed.map((step) => (
        <MissedStepLine key={step.step} missed={step} drafts={drafts} onOpenGit={onOpenGit} />
      ))}
      {lines.map((line) => (
        <CheckLineRow key={line.key} line={line} sole={lines.length === 1} drafts={drafts} />
      ))}
    </ul>
  );
}
