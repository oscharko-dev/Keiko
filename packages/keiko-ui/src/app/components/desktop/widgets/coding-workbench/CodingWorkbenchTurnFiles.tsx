"use client";

import { useState, type ReactNode } from "react";
import type { CodingWorkbenchRuntimeRevertState } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { UseCodingWorkbenchChangesResult } from "@/lib/useCodingWorkbenchChanges";
import { FileName } from "../../files/FileCard";
import { FileTypeIcon } from "../../files/FileTypeIcon";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchTurnSummary.module.css";

const OpenIcon = Icons.chevronR;
const FIRST_FILES = 5;

export type TurnChanges = Pick<UseCodingWorkbenchChangesResult, "status" | "files" | "totalFiles">;

export interface TurnFile {
  readonly path: string;
  /** Lines of this request; absent where only the folder's open changes are known. */
  readonly lines?: { readonly additions: number; readonly deletions: number };
}

export interface TurnFileList {
  readonly kind: "request" | "undone" | "open" | "none";
  readonly files: readonly TurnFile[];
  /** How many files there are, which may be more than are listed. */
  readonly count: number;
}

const NO_FILES: TurnFileList = { kind: "none", files: [], count: 0 };

/**
 * Whether the last thing known about the undo of this request is that it was made and not taken
 * back. The server stops telling once the undo is final, for one after Stop.
 */
export function useKeptUndo(
  request: string | undefined,
  revert: CodingWorkbenchRuntimeRevertState | null,
): boolean {
  const [keptFor, setKeptFor] = useState<string | undefined>(undefined);
  const told = revert?.staged === true ? request : undefined;
  const known = revert === null ? keptFor : told;
  if (known !== keptFor) setKeptFor(known);
  return known !== undefined && known === request;
}

function requestFiles(revert: CodingWorkbenchRuntimeRevertState): TurnFileList {
  if (revert.fileCount === 0) return NO_FILES;
  const files = (revert.files ?? []).map(({ path, additions, deletions }) => ({
    path,
    lines: { additions, deletions },
  }));
  return { kind: "request", files, count: Math.max(revert.fileCount, files.length) };
}

/**
 * What the card lists. The files of the request while the server still knows them; once an undo is
 * no longer offered, the open changes of the folder, which may hold more than this request and so
 * carry no counts. An undo that can no longer be taken back is still one.
 */
export function turnFileList(
  revert: CodingWorkbenchRuntimeRevertState | null,
  undo: { readonly closed: boolean; readonly kept: boolean },
  changes: TurnChanges,
): TurnFileList {
  if (revert?.staged === true || (revert === null && undo.kept))
    return { ...NO_FILES, kind: "undone" };
  // A cut-off undo knows which files it wrote, not what the request changed.
  if (revert !== null && revert.interrupted === undefined) return requestFiles(revert);
  if (!undo.closed || changes.status !== "ready" || changes.files.length === 0) return NO_FILES;
  const files = changes.files.map(({ path }) => ({ path }));
  return { kind: "open", files, count: Math.max(files.length, changes.totalFiles) };
}

/**
 * The card's own rows stand for the changes list. A read that failed or still runs stays with that
 * list, which says so and offers the way on.
 */
export function turnSummaryStatesChanges(list: TurnFileList, changes: TurnChanges): boolean {
  return changes.status === "ready" && list.files.length > 0;
}

/** "+4 −2" for the eye, "Lines added: 4, Lines removed: 2" for the ear. */
export function LineCounts({ additions, deletions }: NonNullable<TurnFile["lines"]>): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const spoken = [
    additions > 0 ? t("codingWorkbench.turnSummary.lines.added", { count: additions }) : "",
    deletions > 0 ? t("codingWorkbench.turnSummary.lines.removed", { count: deletions }) : "",
  ].filter((part) => part !== "");
  if (spoken.length === 0) return null;
  return (
    <span className={styles.cmpTurnLines}>
      <span className="sr-only">{spoken.join(", ")}</span>
      {additions > 0 ? (
        <span aria-hidden="true" data-lines="added">
          +{additions}
        </span>
      ) : null}
      {deletions > 0 ? (
        <span aria-hidden="true" data-lines="removed">
          −{deletions}
        </span>
      ) : null}
    </span>
  );
}

/** A file of the folder as every list names it: its type, its name, and the folder it is in. */
export function FileOfFolder({ path }: { readonly path: string }): ReactNode {
  const cut = path.lastIndexOf("/");
  const folder = cut < 0 ? "" : path.slice(0, cut);
  return (
    <>
      <FileTypeIcon name={path} />
      <FileName name={path.slice(cut + 1)} />
      {folder === "" ? null : (
        <span className={styles.cmpTurnFolder} title={folder}>
          {folder}
        </span>
      )}
    </>
  );
}

function FileRowContent({ file }: { readonly file: TurnFile }): ReactNode {
  return (
    <>
      <FileOfFolder path={file.path} />
      {file.lines === undefined ? null : <LineCounts {...file.lines} />}
    </>
  );
}

/** A file that is no longer among the open changes, after a commit for one, has no diff to open. */
export interface TurnFileSelection {
  readonly paths: readonly string[];
  readonly toggle: (path: string) => void;
}

function FileRow({
  selection,
  file,
  onOpen,
}: {
  readonly file: TurnFile;
  readonly selection?: TurnFileSelection | undefined;
  readonly onOpen: ((path: string) => void) | undefined;
}): ReactNode {
  if (selection !== undefined)
    return (
      <li>
        <label className={styles.cmpTurnFile}>
          <input
            type="checkbox"
            checked={selection.paths.includes(file.path)}
            onChange={() => selection.toggle(file.path)}
            aria-label={file.path}
          />
          <FileRowContent file={file} />
        </label>
      </li>
    );
  return (
    <li>
      {onOpen === undefined ? (
        <span className={styles.cmpTurnFile}>
          <FileRowContent file={file} />
        </span>
      ) : (
        <button
          type="button"
          className={styles.cmpTurnFile}
          onClick={() => {
            onOpen(file.path);
          }}
        >
          <FileRowContent file={file} />
          <OpenIcon size={14} aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

function MoreFiles({
  count,
  open,
  onToggle,
}: {
  readonly count: number;
  readonly open: boolean;
  readonly onToggle: (open: boolean) => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-expanded={open}
      onClick={() => {
        onToggle(!open);
      }}
    >
      {open
        ? t("codingWorkbench.turnSummary.files.fewer")
        : t("codingWorkbench.turnSummary.files.more", { count })}
    </Button>
  );
}

export function CodingWorkbenchTurnFiles({
  selection,
  list,
  changes,
  onOpen,
}: {
  readonly selection?: TurnFileSelection | undefined;
  readonly list: TurnFileList;
  readonly changes: TurnChanges;
  readonly onOpen: (path: string) => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const [all, setAll] = useState(false);
  const { files, count } = list;
  if (files.length === 0) return null;
  const shown = all ? files : files.slice(0, FIRST_FILES);
  const openable = new Set(
    changes.status === "ready" ? changes.files.map(({ path }) => path) : undefined,
  );
  const unlisted = count - files.length;
  return (
    <div>
      <ul className={styles.cmpTurnFiles}>
        {shown.map((file) => (
          <FileRow
            selection={selection}
            key={file.path}
            file={file}
            onOpen={openable.has(file.path) ? onOpen : undefined}
          />
        ))}
      </ul>
      {files.length > FIRST_FILES ? (
        <MoreFiles count={files.length - FIRST_FILES} open={all} onToggle={setAll} />
      ) : null}
      {shown.length === files.length && unlisted > 0 ? (
        <p className={styles.cmpTurnHint}>
          {t("codingWorkbench.turnSummary.files.unlisted", { count: unlisted })}
        </p>
      ) : null}
    </div>
  );
}
