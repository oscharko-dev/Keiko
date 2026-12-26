"use client";

import { useCallback, useEffect, useState } from "react";
import type { ActiveWorkspaceApi } from "../../context/ActiveWorkspaceContext";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { secureRandomId } from "@/lib/secure-random";

type PlaceRequest = Parameters<ActiveWorkspaceApi["provision"]>[0];

/** A new task asked for a new worktree that this window does not work in yet. */
export interface UnreadyTaskPlace {
  readonly retry: () => void;
  /** The person's own word that the next task works where the window still is. */
  readonly keepPrevious: () => void;
}

interface Unready {
  readonly request: PlaceRequest;
  /** The workspace the window worked in when it asked for the new one. */
  readonly previous: string;
}

export interface NewTaskPlaceInput {
  readonly workspace: ActiveWorkspaceApi | null;
  readonly root: string | undefined;
  readonly location?: "local" | "worktree";
  readonly placeOpen?: boolean;
}

export interface NewTaskPlace {
  /** Gives a new task its place; false only when nothing can be offered but the generic error. */
  readonly open: (current: NewTaskPlaceInput) => Promise<boolean | undefined>;
  /** Present while nothing may start: the window still works where the previous task did. */
  readonly unready: UnreadyTaskPlace | undefined;
}

type Bind = (api: ActiveWorkspaceApi, next: Unready) => Promise<void>;

async function openPlace(current: NewTaskPlaceInput, bind: Bind): Promise<boolean | undefined> {
  if (current.location === "local" || current.placeOpen === true) return true;
  const api = current.workspace;
  if (api === null) return undefined;
  const instance = api.activeInstance;
  const root = current.root ?? instance?.repositoryRoot;
  const baseBranch = instance?.baseBranch;
  if (instance === null || root === undefined || baseBranch === undefined)
    return await api.clearActive();
  const taskId = `coding-${secureRandomId("task")}`;
  await bind(api, { request: { root, baseBranch, taskId }, previous: instance.workspaceId });
  return true;
}

function answers(
  workspace: ActiveWorkspaceApi | null,
  unready: Unready,
  bind: Bind,
  forget: () => void,
): UnreadyTaskPlace {
  return {
    retry: (): void => {
      // The same request again: it completes the worktree that may already be there.
      if (workspace !== null) void bind(workspace, unready);
    },
    keepPrevious: (): void => {
      reportClientDiagnostic("[keiko] coding task previous workspace kept", {
        correlationId: newClientCorrelationId(),
      });
      forget();
    },
  };
}

/**
 * A new task works in a worktree of its own. When making or binding it fails, the window still
 * stands in the previous task's worktree, with that task's changes: nothing starts there unless the
 * person says so. Another workspace, or another task on screen, ends the question.
 */
export function useNewTaskPlace(
  workspace: ActiveWorkspaceApi | null,
  taskShown: boolean,
): NewTaskPlace {
  const [unready, setUnready] = useState<Unready | undefined>(undefined);
  const active = workspace?.activeInstance?.workspaceId;
  const settled =
    unready !== undefined && (taskShown || (active !== undefined && active !== unready.previous));
  useEffect(() => {
    if (settled) setUnready(undefined);
  }, [settled]);

  const bind = useCallback(async (api: ActiveWorkspaceApi, next: Unready): Promise<void> => {
    if (await api.provision(next.request)) {
      setUnready(undefined);
      return;
    }
    reportClientDiagnostic("[keiko] coding task new workspace not ready", {
      correlationId: newClientCorrelationId(),
    });
    setUnready(next);
  }, []);

  const open = useCallback(
    (current: NewTaskPlaceInput): Promise<boolean | undefined> => {
      setUnready(undefined);
      return openPlace(current, bind);
    },
    [bind],
  );

  if (unready === undefined || settled) return { open, unready: undefined };
  return { open, unready: answers(workspace, unready, bind, () => setUnready(undefined)) };
}
