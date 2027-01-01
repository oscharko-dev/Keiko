"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { GitBranchListEntry, GitBranchListResponse } from "@/lib/api";
import { DEFAULT_GIT_CLIENT } from "../widgets/cards/git-client/git-client-seam";
import {
  GIT_REPOSITORY_STATE_INVALIDATED_EVENT,
  gitRepositoryStateInvalidationRoots,
} from "../widgets/cards/git-repository-state-events";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind, isDeniedError } from "@/lib/http";
import { wentUnanswered } from "@/lib/browser-session-wait";
import { useAskAgainOnSessionReturn } from "./useAskAgainOnSessionReturn";

interface BranchReadState {
  readonly root: string | null;
  readonly response: GitBranchListResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
  /**
   * The server refused the read as an access decision (403 `DENIED`: the root lies on a path its
   * read surface excludes), the same refusal the Git window names — never a folder Git cannot serve
   * (#3873 F1). Only a rejected read sets it.
   */
  readonly denied: boolean;
}

export interface RepositoryBranchState extends BranchReadState {
  readonly branches: readonly GitBranchListEntry[];
  readonly currentBranch: string | null;
  /**
   * The root answered the read and is an ordinary folder, not a Git repository (`available:
   * false`, never a rejected or refused read). The Coding Workbench works in such a folder without
   * a branch (owner decision 2026-10-30).
   */
  readonly ordinaryFolder: boolean;
  /** Git answered that it does not serve this root, although it may well be a repository. */
  readonly gitRefusal: GitRefusal | undefined;
  /** Git is not installed, so nobody can say whether this root is a repository. */
  readonly gitMissing: boolean;
  readonly refresh: () => Promise<void>;
}

/** "unsafe-repository": the repository belongs to another account, so Git leaves it alone. */
export type GitRefusal = "git-error" | "unsafe-repository" | "git-unreadable";

const EMPTY_BRANCHES: readonly GitBranchListEntry[] = [];

const GIT_REFUSALS: Readonly<Record<string, GitRefusal>> = {
  "unsafe-repository": "unsafe-repository",
  "git-error": "git-error",
  // Git found a repository around the folder, or gave no reason: neither says that there is none.
  "repository-root-outside-root": "git-unreadable",
  unknown: "git-unreadable",
  timeout: "git-unreadable",
};

function gitRefusalOf(state: BranchReadState): GitRefusal | undefined {
  const reason = state.response?.available === false ? state.response.reason : undefined;
  return reason === undefined ? undefined : GIT_REFUSALS[reason];
}

// The last answer stands while the same root is read again: a folder does not turn into a repository
// and back whenever the window regains focus.
function isOrdinaryFolder(state: BranchReadState): boolean {
  return (
    state.root !== null &&
    state.error === null &&
    !state.denied &&
    state.response?.available === false &&
    gitRefusalOf(state) === undefined
  );
}

function currentBranchOf(response: GitBranchListResponse | null): string | null {
  if (response?.available !== true) return null;
  return response.branches.find((branch) => branch.current)?.name ?? response.unbornBranch ?? null;
}

function useRepositoryInvalidation(root: string | null, refresh: () => Promise<void>): void {
  useEffect(() => {
    if (root === null) return undefined;
    const onInvalidated = (event: Event): void => {
      if (gitRepositoryStateInvalidationRoots(event).includes(root)) void refresh();
    };
    window.addEventListener(GIT_REPOSITORY_STATE_INVALIDATED_EVENT, onInvalidated);
    return (): void =>
      window.removeEventListener(GIT_REPOSITORY_STATE_INVALIDATED_EVENT, onInvalidated);
  }, [refresh, root]);
}

function stateForRoot(state: BranchReadState, root: string | null): BranchReadState {
  return state.root === root
    ? state
    : { ...state, response: null, loading: root !== null, error: null, denied: false };
}

// A rejected read, and whether the server refused it as an access decision (F1).
function rejectedBranchRead(root: string, error: unknown): BranchReadState {
  return {
    root,
    response: null,
    loading: false,
    error: "Git status could not be loaded.",
    denied: isDeniedError(error),
  };
}

// A read Keiko did not answer says nothing about the repository, so the last answer stands.
function failedBranchRead(
  previous: BranchReadState,
  root: string,
  error: unknown,
): BranchReadState {
  return wentUnanswered(error) && previous.root === root && previous.response !== null
    ? { ...previous, loading: false }
    : rejectedBranchRead(root, error);
}

// The closed error kind rides with the failure, so the log tells an access refusal (403 `DENIED`,
// `authority-denied`) from a failed read without naming the path (F1).
function reportBranchReadFailure(error: unknown): void {
  reportClientDiagnostic(`[keiko] repository branch status failed: ${clientErrorSummary(error)}`, {
    correlationId: correlationIdOf(error),
    errorKind: bffRequestErrorKind(error),
  });
}

export function useRepositoryBranchState(root: string | null): RepositoryBranchState {
  const [state, setState] = useState<BranchReadState>({
    root: null,
    response: null,
    loading: root !== null,
    error: null,
    denied: false,
  });
  const sequenceRef = useRef(0);
  const noteFailure = useAskAgainOnSessionReturn(() => void refresh());
  const refresh = useCallback(async (): Promise<void> => {
    const sequence = (sequenceRef.current += 1);
    if (root === null) {
      setState({ root: null, response: null, loading: false, error: null, denied: false });
      return;
    }
    // #3506 review — do NOT stamp the NEW `root` into state here. The stale-response guard at
    // the bottom of this hook returns `{ ...state, response: null }` when `state.root !== root`;
    // if we stamped `root` synchronously the guard's else branch would be unreachable while a
    // fetch for the new root is in flight, so the previous repository's branch list would keep
    // showing (BranchSelector reads `currentBranch` before `loading`).
    setState((current) => ({ ...current, loading: true, error: null, denied: false }));
    try {
      const response = await DEFAULT_GIT_CLIENT.listBranches(root);
      if (sequenceRef.current === sequence) {
        setState({ root, response, loading: false, error: null, denied: false });
      }
    } catch (error) {
      if (sequenceRef.current === sequence) {
        setState((previous) => failedBranchRead(previous, root, error));
        reportBranchReadFailure(error);
        noteFailure(error);
      }
    }
  }, [noteFailure, root]);

  useEffect(() => {
    void refresh();
    return (): void => {
      sequenceRef.current += 1;
    };
  }, [refresh]);

  useRepositoryInvalidation(root, refresh);

  const current = stateForRoot(state, root);
  return {
    ...current,
    branches: current.response?.branches ?? EMPTY_BRANCHES,
    currentBranch: currentBranchOf(current.response),
    ordinaryFolder: isOrdinaryFolder(current),
    gitRefusal: gitRefusalOf(current),
    gitMissing: current.response?.available === false && current.response.reason === "git-missing",
    refresh,
  };
}
