"use client";

import { createContext, useEffect, type ReactNode, type RefObject } from "react";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchTranscriptFind.module.css";

const CloseIcon = Icons.close;

export const TranscriptQuery = createContext("");

export function matchesTranscript(text: string, query: string): boolean {
  return text.toLocaleLowerCase().includes(query);
}

export function TranscriptFind({
  input,
  value,
  onChange,
  onClose,
}: {
  readonly input: RefObject<HTMLInputElement | null>;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onClose: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const title = t("codingWorkbench.find.label");
  useEffect(() => input.current?.focus(), [input]);
  return (
    <div role="search" aria-label={title} className={styles.cmpFind}>
      <input
        ref={input}
        type="search"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
        className={styles.cmpFindInput}
        aria-label={title}
        placeholder={title}
      />
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={t("codingWorkbench.find.close")}
        onClick={onClose}
      >
        <CloseIcon size={16} aria-hidden="true" />
      </Button>
      <p>{t("codingWorkbench.find.scope")}</p>
    </div>
  );
}
