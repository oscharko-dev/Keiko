"use client";

import dynamic from "next/dynamic";
import { useRef, useState, type ReactNode } from "react";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "../Icons";
import { DynamicChunkLoadFailure } from "../DynamicChunkLoadFailure";
import type { ChatMarkdownSkill } from "../hooks/useChatMarkdownSkill";
import styles from "./MarkdownSkillControl.module.css";
import { ComposerNotice } from "../composer/ComposerShell";
import { chipWidth, useComposerControl } from "../composer/ComposerBar";
import { COMPOSER_ICON_WIDTH } from "../composer/composerBarPlan";
import { COMPOSER_ICON_CLASS } from "../composer/composerClasses";

const SkillIcon = Icons.spark;
/** The place kept for a chosen skill before it gives way to the plus menu. */
const SKILL_CHIP_ROOM = 160;

/** The name a chosen skill goes by in the row and in the plus menu. */
function selectedSkillName(
  skill: ChatMarkdownSkill | undefined,
  t: ReturnType<typeof useTranslate>,
): string | undefined {
  if (!skill?.view?.selection.skill) return undefined;
  return skill.view.availability === "available" ? skill.view.name : t("chat.skills.unavailable");
}

const CloseIcon = Icons.close;

const MarkdownSkillDialog = dynamic(
  () => import("./MarkdownSkillDialog").then((module) => module.MarkdownSkillDialog),
  { ssr: false, loading: DynamicChunkLoadFailure },
);

function useSkillPlace(
  offered: boolean,
  chosen: string | undefined,
  open: () => void,
): ReturnType<typeof useComposerControl> {
  const t = useTranslate();
  return useComposerControl(
    offered
      ? {
          id: "skill",
          width:
            chosen === undefined
              ? COMPOSER_ICON_WIDTH
              : Math.min(SKILL_CHIP_ROOM, chipWidth(chosen)),
          always: true,
          menu: {
            label: t("chat.skills.title"),
            icon: <SkillIcon size={16} />,
            detail: chosen,
            active: chosen !== undefined,
            opensDialog: true,
            onSelect: open,
          },
        }
      : null,
  );
}

function removeSkill(skill: ChatMarkdownSkill): void {
  void skill.select(null).catch(() => undefined);
}

/** The chip's Remove, which goes behind the plus together with the chip. */
function useSkillRemoval(
  skill: ChatMarkdownSkill | undefined,
  moved: boolean,
  locked: boolean,
): void {
  const t = useTranslate();
  useComposerControl(
    moved && skill !== undefined
      ? {
          id: "skill-remove",
          width: 0,
          always: true,
          menu: {
            label: t("chat.skills.remove"),
            icon: <CloseIcon size={16} />,
            disabled: locked || skill.busy,
            onSelect: (): void => removeSkill(skill),
          },
        }
      : null,
  );
}

type SkillsButtonPlacement = "standalone" | "row" | "none";

/** In the composer's row the button is an icon while no skill is chosen; alone it carries words. */
function skillsButtonPlacement(
  inMenu: boolean,
  reduced: boolean,
  chosen: string | undefined,
): SkillsButtonPlacement {
  if (!inMenu) return "standalone";
  return reduced || chosen !== undefined ? "none" : "row";
}

function SkillsButton({
  placement,
  onOpen,
}: {
  readonly placement: SkillsButtonPlacement;
  readonly onOpen: () => void;
}): ReactNode {
  const t = useTranslate();
  const title = t("chat.skills.title");
  if (placement === "none") return null;
  if (placement === "standalone") {
    return (
      <button
        type="button"
        className={styles.cmpStandalone}
        onClick={onOpen}
        aria-haspopup="dialog"
      >
        {title}
      </button>
    );
  }
  return (
    <button
      type="button"
      className={`${COMPOSER_ICON_CLASS} ui-tip`}
      aria-label={title}
      data-tip={title}
      aria-haspopup="dialog"
      onClick={onOpen}
    >
      <SkillIcon size={16} />
    </button>
  );
}

export function MarkdownSkillControl({
  skill,
  disabled,
  modelId,
}: {
  readonly skill: ChatMarkdownSkill | undefined;
  readonly disabled: boolean;
  readonly modelId?: string | undefined;
}): ReactNode {
  const t = useTranslate();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const offered = skill?.chatId !== undefined;
  const chosen = selectedSkillName(skill, t);
  const { reduced, plus } = useSkillPlace(offered, chosen, () => setOpen(true));
  useSkillRemoval(skill, reduced && chosen !== undefined, disabled);
  if (!offered) return null;
  const inMenu = plus !== undefined;
  return (
    <div ref={root} className={styles.cmpControls} hidden={inMenu && reduced}>
      <SkillsButton
        placement={skillsButtonPlacement(inMenu, reduced, chosen)}
        onOpen={() => setOpen(true)}
      />
      {reduced ? null : (
        <SelectedSkillChip
          skill={skill}
          name={chosen}
          disabled={disabled}
          onOpen={() => setOpen(true)}
        />
      )}
      {open ? (
        <MarkdownSkillDialog
          modelId={modelId}
          skill={skill}
          disabled={disabled}
          onClose={() => setOpen(false)}
          returnFocusFallback={() => root.current?.querySelector("button") ?? plus?.current ?? null}
        />
      ) : null}
    </div>
  );
}

/** What went wrong with the chat's skills, said in the composer's notice line, not in its bar. */
export function MarkdownSkillNotice({
  skill,
}: {
  readonly skill: ChatMarkdownSkill | undefined;
}): ReactNode {
  const t = useTranslate();
  if (skill?.chatId === undefined || !skill.failed || skill.connectionRequired === true)
    return null;
  if (skill.requireNoSkill === true) return null;
  return <ComposerNotice tone="error">{t("chat.skills.requestError")}</ComposerNotice>;
}

function SelectedSkillChip({
  skill,
  name,
  disabled,
  onOpen,
}: {
  readonly skill: ChatMarkdownSkill;
  readonly name: string | undefined;
  readonly disabled: boolean;
  readonly onOpen: () => void;
}): ReactNode {
  const t = useTranslate();
  const selected = skill.view?.selection.skill;
  if (!selected) return null;
  return (
    <span className={styles.cmpChip}>
      <button
        type="button"
        onClick={onOpen}
        title={`${name ?? ""} · v${selected.revision}\n${t("chat.skills.protected")}`}
      >
        <span className={styles.cmpChipName}>{name}</span>
        <span className={styles.cmpRevision}> · v{selected.revision}</span>
      </button>
      <button
        type="button"
        aria-label={t("chat.skills.remove")}
        disabled={disabled || skill.busy}
        onClick={() => removeSkill(skill)}
      >
        <CloseIcon size={14} />
      </button>
    </span>
  );
}
