"use client";

import { useCallback, useState, type ReactNode } from "react";
import {
  nativeFileDialogSupported,
  pickWithNativeDialog,
  type NativeDialogPickOutcome,
} from "@/lib/native-file-dialog";
import { AddRepositoryDialog } from "../cards/git-client/AddRepositoryDialog";
import { DEFAULT_GIT_CLIENT } from "../cards/git-client/git-client-seam";
import type { RepositoryAddMode } from "../cards/git-client/repository-add-refusal";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

// The composer's repository menu ends with the two ways to bring a repository in, like a desktop
// app's File menu (#4616). Their values can never name a folder: no path holds a NUL character.
const CLONE_REPOSITORY_ACTION = "\u0000clone-repository";
const OPEN_FOLDER_ACTION = "\u0000open-folder";

export function repositoryAddOptions(
  t: CodingWorkbenchTranslate,
): readonly { readonly value: string; readonly label: string }[] {
  return [
    { value: CLONE_REPOSITORY_ACTION, label: t("codingWorkbench.repository.cloneAction") },
    { value: OPEN_FOLDER_ACTION, label: t("codingWorkbench.repository.openFolderAction") },
  ];
}

interface AdditionRequest {
  readonly mode: RepositoryAddMode;
  readonly path?: string;
  /** A failed or refused choice, explained in the dialog that asks for the path. */
  readonly picker?: NativeDialogPickOutcome;
}

export interface RepositoryAddition {
  readonly request: AdditionRequest | null;
  /** Starts the action `value` names and answers true, or answers false for a folder path. */
  readonly start: (value: string) => boolean;
  readonly close: () => void;
}

// "Open folder…" goes straight to the system folder chooser where Keiko has one, and the dialog
// only opens the chosen folder or explains its refusal. Without a chooser the dialog asks for the
// path itself, and a failed or refused choice says why there. A cancelled chooser, or one that is
// already open and remains the person's way to choose, changes nothing.
async function chooseFolder(title: string): Promise<AdditionRequest | null> {
  if (!(await nativeFileDialogSupported())) return { mode: "open" };
  const outcome = await pickWithNativeDialog({ mode: "open-directory", title });
  if (outcome.kind === "cancelled" || outcome.kind === "busy") return null;
  if (outcome.kind === "error") return { mode: "open", picker: outcome };
  const path = outcome.kind === "picked" ? outcome.paths[0] : undefined;
  return path === undefined ? { mode: "open" } : { mode: "open", path };
}

export function useRepositoryAddition(t: CodingWorkbenchTranslate): RepositoryAddition {
  const [request, setRequest] = useState<AdditionRequest | null>(null);
  const start = useCallback(
    (value: string): boolean => {
      if (value === CLONE_REPOSITORY_ACTION) {
        setRequest({ mode: "clone" });
        return true;
      }
      if (value !== OPEN_FOLDER_ACTION) return false;
      // The chooser answers late: a cancelled or busy answer (null) changes nothing, and a folder
      // is applied only while no dialog is open, so a late answer never replaces (and unmounts) a
      // dialog whose clone is running.
      void chooseFolder(t("codingWorkbench.repository.openFolderAction")).then((answer) => {
        if (answer !== null) setRequest((current) => current ?? answer);
      });
      return true;
    },
    [t],
  );
  const close = useCallback((): void => {
    setRequest(null);
  }, []);
  return { request, start, close };
}

export function RepositoryAddDialog({
  addition,
  onAdded,
}: {
  readonly addition: RepositoryAddition;
  readonly onAdded: (root: string) => void;
}): ReactNode {
  const { request, close } = addition;
  if (request === null) return null;
  return (
    <AddRepositoryDialog
      key={`${request.mode}:${request.path ?? ""}`}
      client={DEFAULT_GIT_CLIENT}
      initialMode={request.mode}
      initialLocalPath={request.path}
      initialPickerOutcome={request.picker}
      submitOnOpen={request.path !== undefined}
      onAdded={(project) => {
        onAdded(project.path);
      }}
      onClose={close}
    />
  );
}
