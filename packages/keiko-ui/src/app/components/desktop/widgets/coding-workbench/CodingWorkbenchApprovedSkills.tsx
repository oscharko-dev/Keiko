"use client";

import type { ReactNode } from "react";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import type { CodingWorkbenchSkillsStatus } from "@/lib/useCodingWorkbenchSkills";
import type {
  SkillCategory,
  SkillDiscoveryEntryV1,
  SkillDiscoveryResultV1,
  SkillUnavailableReason,
} from "@oscharko-dev/keiko-contracts";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import type { CodingWorkbenchMessageKey } from "./coding-workbench-i18n.en";
import { DisclosureChevron } from "./CodingWorkbenchDisclosureChevron";
import styles from "./CodingWorkbenchWindow.module.css";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import { AsWorkbenchHeadNotice } from "./codingWorkbenchHeadNotices";
import { useFocusAfterNoticeRetry } from "./codingWorkbenchNoticeFocus";
import { useHeldNotice } from "./codingWorkbenchPairingHold";

const ErrorIcon = Icons.error;
const SKILLS_LABEL_ID = "coding-workbench-skills-label";

// One label per closed category and per closed unavailable reason: a vocabulary the contract fixes,
// so a new value cannot reach the operator as a raw identifier.
const CATEGORY_LABELS: Readonly<Record<SkillCategory, CodingWorkbenchMessageKey>> = {
  "repository-analysis": "codingWorkbench.skills.category.repositoryAnalysis",
  "public-research": "codingWorkbench.skills.category.publicResearch",
  "documentation-lookup": "codingWorkbench.skills.category.documentationLookup",
};

const REASON_LABELS: Readonly<Record<SkillUnavailableReason, CodingWorkbenchMessageKey>> = {
  disabled: "codingWorkbench.skills.reason.disabled",
  incompatible: "codingWorkbench.skills.reason.incompatible",
  "handler-unavailable": "codingWorkbench.skills.reason.handlerUnavailable",
  "authority-denied": "codingWorkbench.skills.reason.authorityDenied",
  "budget-exhausted": "codingWorkbench.skills.reason.budgetExhausted",
};

/**
 * #3417 — the operator's view of the approved skills this run may use: the pinned `id@version`, the
 * category, and the readiness the catalog itself can tell, with the closed reason when a skill is
 * not ready. The listing is body-free by contract: no summary, path, prompt, argument or output
 * ever reaches it, and the general runtime snapshot cannot carry it at all.
 */
export function ApprovedSkillsDisclosure({
  status,
  skills,
  retry,
}: {
  readonly status: CodingWorkbenchSkillsStatus;
  readonly skills: SkillDiscoveryResultV1 | undefined;
  readonly retry: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // Several Workbenches are open at once: the label id is this Workbench's own (#4681).
  const labelId = useWorkbenchDomId()(SKILLS_LABEL_ID);
  // #3880: an unpaired window cannot read the channel; the run status sentence says why.
  const held = useHeldNotice("skills", status === "unavailable");
  // A channel that could not be read is not the same fact as a run with no approved skill: the
  // operator is told which one it is, and keeps the one recourse the hook offers.
  if (held) return null;
  if (status === "unavailable") {
    return (
      <p className={styles["cmp-skills-unavailable"]} role="note">
        {t("codingWorkbench.skills.unavailable")}{" "}
        <button type="button" onClick={retry}>
          {t("codingWorkbench.skills.retry")}
        </button>
      </p>
    );
  }
  if (skills === undefined || skills.skills.length === 0) return null;
  return (
    <details className={styles["cmp-skills-disclosure"]}>
      <summary className={styles["cmp-skills-summary"]} id={labelId}>
        {t("codingWorkbench.skills.summary", { count: skills.skills.length })}
        <DisclosureChevron />
      </summary>
      <ul className={styles["cmp-skills-list"]} aria-labelledby={labelId}>
        {skills.skills.map((skill) => (
          <SkillRow key={skill.skillId} skill={skill} t={t} />
        ))}
      </ul>
    </details>
  );
}

/**
 * The failed read of the approved skills, told where the person looks: the disclosure above sits in
 * the information popover, which nobody opens to look for a failure (#4947). A failed read is an
 * error (design-system/git-window.html#reads).
 */
export function ApprovedSkillsReadNotice({
  status,
  retry,
}: {
  readonly status: CodingWorkbenchSkillsStatus;
  readonly retry: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const held = useHeldNotice("skills", status === "unavailable");
  const shown = !held && status === "unavailable";
  const keepFocus = useFocusAfterNoticeRetry(shown);
  if (!shown) return null;
  return (
    <AsWorkbenchHeadNotice>
      <InlineMessage
        compact
        announce
        tone="danger"
        data-testid="coding-skills-unread"
        icon={<ErrorIcon size={16} />}
        title={t("codingWorkbench.skills.unavailable")}
        actions={
          <Button
            size="sm"
            onFocus={keepFocus}
            onClick={() => {
              keepFocus();
              retry();
            }}
          >
            {t("codingWorkbench.skills.retry")}
          </Button>
        }
      />
    </AsWorkbenchHeadNotice>
  );
}

function SkillRow({
  skill,
  t,
}: {
  readonly skill: SkillDiscoveryEntryV1;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <li className={styles["cmp-skill-row"]}>
      <span className={styles["cmp-skill-id"]}>{skill.skillId}</span>
      <span className={styles["cmp-skill-category"]}>{t(CATEGORY_LABELS[skill.category])}</span>
      <span className={styles["cmp-skill-readiness"]}>
        {skill.readiness.state === "ready"
          ? t("codingWorkbench.skills.ready")
          : t(REASON_LABELS[skill.readiness.reason])}
      </span>
    </li>
  );
}
