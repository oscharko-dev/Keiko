"use client";

import { FileTypeIcon } from "../../files/FileTypeIcon";
import { useEffect, useState, useRef, type RefObject, type ReactElement } from "react";
import type { EditorGitGutterPeek } from "@oscharko-dev/keiko-editor";

import { Icons } from "../../Icons";
import { DiffHunkView } from "./shared/diffView";
import styles from "./EditorGitHunkPeek.module.css";

const CloseIcon = Icons.close;

interface EditorGitHunkPeekLabels {
  readonly stage?: string;
  readonly refused?: string;
  readonly close: string;
  readonly staged: string;
  readonly unstaged: string;
  readonly title: string;
  readonly truncated: string;
  readonly hunkHeader: string;
  readonly addedLine: string;
  readonly deletedLine: string;
  readonly contextLine: string;
  readonly metadataLine: string;
}

export interface EditorGitHunkPeekProps {
  readonly path: string;
  readonly peek: EditorGitGutterPeek;
  readonly labels: EditorGitHunkPeekLabels;
  readonly onStage?: ((hunkId: string) => Promise<boolean>) | undefined;
  readonly onClose: () => void;
}

function StageHunk(props: {
  readonly peek: EditorGitGutterPeek;
  readonly labels: EditorGitHunkPeekLabels;
  readonly onStage: EditorGitHunkPeekProps["onStage"];
}): ReactElement | null {
  const [stage, setStage] = useState<"ready" | "pending" | "refused">("ready");
  const selector = props.peek.hunk.stageId;
  const run = props.onStage;
  const submit = async (): Promise<void> => {
    if (selector === undefined || run === undefined || stage === "pending") return;
    setStage("pending");
    try {
      setStage((await run(selector)) ? "ready" : "refused");
    } catch {
      setStage("refused");
    }
  };
  if (
    props.peek.layer !== "unstaged" ||
    props.peek.hunk.truncated ||
    selector === undefined ||
    run === undefined
  )
    return null;
  return (
    <>
      <button
        type="button"
        className="ed-save"
        disabled={stage === "pending"}
        aria-busy={stage === "pending"}
        onClick={() => void submit()}
      >
        {props.labels.stage}
      </button>
      {stage === "refused" ? (
        <output className={styles.notice}>{props.labels.refused}</output>
      ) : null}
    </>
  );
}

function usePreviewClose(onClose: () => void): RefObject<HTMLButtonElement | null> {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  useEffect(() => {
    const dismiss = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", dismiss);
    return (): void => document.removeEventListener("keydown", dismiss);
  }, [onClose]);
  return closeRef;
}

export function EditorGitHunkPeek(props: EditorGitHunkPeekProps): ReactElement {
  const { onClose } = props;
  const closeRef = usePreviewClose(onClose);
  const extension = props.path.includes(".") ? (props.path.split(".").pop() ?? "code") : "code";
  const layer = props.peek.layer === "staged" ? props.labels.staged : props.labels.unstaged;
  return (
    <dialog
      open
      className={styles.peek}
      aria-modal="false"
      aria-label={`${props.labels.title}: ${props.path}, ${layer}`}
      data-testid="editor-git-hunk-peek"
    >
      <header className={styles.header}>
        <span className={styles.title}>
          <FileTypeIcon name={props.path} size={14} inline />
          {`${props.labels.title}: ${props.path} · ${layer}`}
        </span>
        <StageHunk peek={props.peek} labels={props.labels} onStage={props.onStage} />
        <button
          ref={closeRef}
          type="button"
          className={styles.close}
          aria-label={props.labels.close}
          onClick={props.onClose}
        >
          <CloseIcon size={14} />
        </button>
      </header>
      {props.peek.hunk.truncated ? (
        <div className={styles.notice} role="note">
          {props.labels.truncated}
        </div>
      ) : null}
      <DiffHunkView
        hunk={props.peek.hunk}
        lang={extension}
        labels={{
          header: props.labels.hunkHeader,
          add: props.labels.addedLine,
          del: props.labels.deletedLine,
          ctx: props.labels.contextLine,
          meta: props.labels.metadataLine,
        }}
      />
    </dialog>
  );
}
