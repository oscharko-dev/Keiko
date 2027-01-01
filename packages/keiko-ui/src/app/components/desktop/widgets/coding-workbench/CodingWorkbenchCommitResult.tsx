"use client";

import { useEffect, type ReactNode } from "react";
import type { VerifiedCommitResult } from "@oscharko-dev/keiko-contracts";
import { isVerifiedCommitResult } from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import { CodingWorkbenchCommitBinding, CoveredChecks } from "./CodingWorkbenchCommitReview";
import styles from "./CodingWorkbenchWindow.module.css";
import { checkName } from "./codingWorkbenchCheckName";

const WarningIcon = Icons.warning;

/** A final receipt explains the completed attempt; it cannot mint or reuse approval authority. */
export function CodingWorkbenchCommitResult({
  result,
  runId,
  statedInCard = false,
}: {
  readonly result: VerifiedCommitResult | undefined;
  readonly runId: string | undefined;
  /** The result card says that this commit did not happen, and why. */
  readonly statedInCard?: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const receipt = shownReceipt(result, runId, statedInCard);
  const shown = receipt?.status;
  useEffect(() => {
    if (shown === undefined || shown === "approval-required") return;
    reportCodingWorkbenchInteraction({
      interaction: "delivery-step-shown",
      deliveryStep: "commit-result",
      deliveryState: shown,
    });
  }, [shown, runId]);
  if (receipt === null) return null;
  return (
    <section className={styles.card} aria-label={t("codingWorkbench.commitResult.title")}>
      <h3 className={styles.approvalResearchTitle}>{t("codingWorkbench.commitResult.title")}</h3>
      <output
        data-testid="cwb-commit-result"
        data-state={receipt.status}
        data-reason={receipt.reason}
      >
        {t(`codingWorkbench.commitResult.status.${receipt.status}`)}
      </output>
      <CommitReason result={receipt} />
      {receipt.headSha === undefined ? null : (
        <dl className={styles.approvalFacts}>
          <div className={styles.approvalFact} data-fact="headSha">
            <dt>{t("codingWorkbench.commitResult.head")}</dt>
            <dd>{receipt.headSha}</dd>
          </div>
        </dl>
      )}
      <CommitKernelFindings result={receipt} />
      <CoveredChecks
        // An uncertain commit claims no checks: they belong to a commit that was made.
        checks={receipt.status === "succeeded" ? receipt.coveredChecks : undefined}
        title={t("codingWorkbench.commitResult.checks")}
        t={t}
      />
      <CodingWorkbenchCommitBinding result={receipt} t={t} />
    </section>
  );
}

function shownReceipt(
  result: VerifiedCommitResult | undefined,
  runId: string | undefined,
  statedInCard: boolean,
): VerifiedCommitResult | null {
  if (!isVerifiedCommitResult(result) || result.runId !== runId) return null;
  if (result.status === "approval-required") return null;
  // The receipt of a commit that happened stays, whatever a later try in the same request came to.
  const says = hasFindings(result) || result.failedChecks !== undefined;
  return statedInCard && result.status !== "succeeded" && !says ? null : result;
}

/** What the project's own rules found: more than the one sentence the result card has. */
function hasFindings(result: VerifiedCommitResult): boolean {
  return (
    result.blockReason !== undefined ||
    result.preflightFindings !== undefined ||
    result.violations !== undefined
  );
}

// A refusal the person has to act on is a warning message (design-system/messages.html#mapping);
// every other reason is the receipt's plain line.
function CommitReason({ result }: { readonly result: VerifiedCommitResult }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (result.reason !== "earlier-check-failed")
    return (
      <p className={styles.helpText}>{t(`codingWorkbench.commitResult.reason.${result.reason}`)}</p>
    );
  const checks = (result.failedChecks ?? [])
    .flatMap((kind) => {
      const ran = (result.failedCheckPackages ?? []).filter((entry) => entry.kind === kind);
      return (ran.length === 0 ? [{ kind }] : ran).map((entry) => checkName(t, entry));
    })
    .join(", ");
  return (
    <InlineMessage
      tone="warn"
      compact
      announce
      data-testid="cwb-commit-red-check"
      icon={<WarningIcon size={18} />}
      title={t("codingWorkbench.commitResult.redCheck.title", { checks })}
      body={t("codingWorkbench.commitResult.reason.earlier-check-failed")}
    />
  );
}

function CommitKernelFindings({ result }: { readonly result: VerifiedCommitResult }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const git = useOptionalWidgetTranslate();
  if (!hasFindings(result)) return null;
  return (
    <section
      className={styles.approvalResearch}
      aria-label={t("codingWorkbench.commitResult.findings")}
    >
      <h4 className={styles.approvalResearchTitle}>{t("codingWorkbench.commitResult.findings")}</h4>
      {result.blockReason === undefined ? null : (
        <p className={styles.helpText}>{git(`gitDelivery.blockReason.${result.blockReason}`)}</p>
      )}
      <ul className={styles.approvalChangedFiles}>
        {result.preflightFindings?.map((finding) => (
          <li key={finding.code}>
            <p className={styles.helpText}>
              {t(`codingWorkbench.commitResult.preflight.${finding.code}`)}
            </p>
            <p className={styles.helpText}>
              {git(`gitDelivery.blockerSeverity.${finding.severity}`)} ·{" "}
              {git(`gitDelivery.remediation.${finding.remediation}`)}
            </p>
          </li>
        ))}
        {result.violations?.map((code) => (
          <li key={code}>
            <p className={styles.helpText}>
              {t(`codingWorkbench.commitResult.messageViolation.${code}`)}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
