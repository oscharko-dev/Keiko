"use client";

import type { ReactNode } from "react";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";

const AlertIcon = Icons.alert;
const ErrorIcon = Icons.error;

interface SettingsIssueProps {
  /** The change was kept back until the person decides, for example after a newer save elsewhere. */
  readonly waitsOnPerson?: boolean;
  readonly title: string;
  readonly retryLabel?: string;
  readonly onRetry?: () => void;
}

/** A settings list that could not be read or saved; with its one next step where there is one. */
export function SettingsIssue({
  waitsOnPerson = false,
  title,
  retryLabel,
  onRetry,
}: SettingsIssueProps): ReactNode {
  return (
    <InlineMessage
      compact
      announce="now"
      tone={waitsOnPerson ? "warn" : "danger"}
      icon={waitsOnPerson ? <AlertIcon size={18} /> : <ErrorIcon size={18} />}
      title={title}
      actions={
        onRetry === undefined ? undefined : (
          <Button size="sm" onClick={onRetry}>
            {retryLabel}
          </Button>
        )
      }
    />
  );
}
