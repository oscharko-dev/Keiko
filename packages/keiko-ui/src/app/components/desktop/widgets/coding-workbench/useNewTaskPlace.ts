"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import type { ActiveWorkspaceApi } from "../../context/ActiveWorkspaceContext";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { secureRandomId } from "@/lib/secure-random";
import { pendingTaskPlaceOf, type PendingTaskPlace } from "../../hooks/pendingTaskPlace";

/** A new task asked for a new worktree that this window does not work in yet. */
export interface UnreadyTaskPlace {
  /** Which answer of the server is awaited: the new task's own, or a retry's. */
  readonly busy: "first" | "retry" | undefined;
  /** Absent when the saved entry lost what a retry would ask. */
  readonly retry: (() => void) | undefined;
  /** The person's own word that the next task works where the window still is. */
  readonly keepPrevious: () => void;
}

/** An automatic activation awaiting the slot's pointer read. */
export interface AutomaticBindingCandidate {
  readonly workspaceId?: string;
  readonly matches: (instance: WorkspaceInstance) => boolean;
}

export type AutomaticWorkspaceBinding = RefObject<AutomaticBindingCandidate | undefined>;

export interface NewTaskPlaceInput {
  readonly workspace: ActiveWorkspaceApi | null;
  readonly root: string | undefined;
  /** The registered spelling of this repository, even if its catalog read is unavailable. */
  readonly registeredRepository?: string | undefined;
  readonly location?: "local" | "worktree";
  readonly placeOpen?: boolean;
  /** The held place as the window saved it, so that a reload holds it too. */
  readonly savedNewPlace?: string | undefined;
  readonly onSaveNewPlace?: ((saved: string | undefined) => void) | undefined;
  readonly onKeepPreviousPlace?: ((instance: WorkspaceInstance) => void) | undefined;
  readonly automaticBinding?: AutomaticWorkspaceBinding | undefined;
}

export interface NewTaskPlace {
  /** Gives a new task its place; false only when nothing can be offered but the generic error. */
  readonly open: (current: NewTaskPlaceInput) => Promise<boolean | undefined>;
  /** Present while nothing may start: the window still works where the previous task did. */
  readonly unready: UnreadyTaskPlace | undefined;
  /** The current bind for the visible hold, if the person has asked for one. */
  readonly pendingCorrelationId: string | undefined;
}

type Retryable = PendingTaskPlace & Required<Pick<PendingTaskPlace, "request">>;
type Bind = (api: ActiveWorkspaceApi, next: Retryable, busy: Busy) => Promise<void>;
type Busy = NonNullable<UnreadyTaskPlace["busy"]>;

async function openPlace(current: NewTaskPlaceInput, bind: Bind): Promise<boolean | undefined> {
  if (current.location === "local" || current.placeOpen === true) return true;
  const api = current.workspace;
  if (api === null) return undefined;
  const instance = api.activeInstance;
  const root = current.root ?? instance?.repositoryRoot;
  const baseBranch = instance?.baseBranch;
  if (instance === null || root === undefined || baseBranch === undefined)
    return await api.clearActive();
  const request = { root, baseBranch, taskId: `coding-${secureRandomId("task")}` };
  const next = { request, previous: instance.workspaceId, correlationId: newClientCorrelationId() };
  await bind(api, next, "first");
  return true;
}

interface HeldPlace {
  readonly held: PendingTaskPlace | undefined;
  readonly busy: Busy | undefined;
  readonly forget: () => void;
  readonly bind: Bind;
}

/** Retain the proven physical scope of a request saved under its registration. */
function canonicalPlace(
  held: PendingTaskPlace | undefined,
  { registeredRepository, root }: NewTaskPlaceInput,
): PendingTaskPlace | undefined {
  const request = held?.request;
  if (held === undefined || request === undefined || root === undefined) return held;
  return request.root === registeredRepository && request.root !== root
    ? { ...held, request: { ...request, root } }
    : held;
}

/** The one record of the held place; only the answer to its latest request changes it. */
function useHeldPlace(input: NewTaskPlaceInput): HeldPlace {
  const [record, setRecord] = useState(() => pendingTaskPlaceOf(input.savedNewPlace));
  const held = canonicalPlace(record, input);
  const [busy, setBusy] = useState<Busy | undefined>(undefined);
  const latest = useRef(0);
  const save = useRef(input.onSaveNewPlace);
  save.current = input.onSaveNewPlace;
  useLayoutEffect(() => {
    if (held === undefined || held === record) return;
    setRecord(held);
    save.current?.(JSON.stringify(held));
  }, [held, record]);

  const keep = useCallback((next: PendingTaskPlace | undefined, awaited?: Busy): number => {
    latest.current += 1;
    setRecord(next);
    setBusy(awaited);
    save.current?.(next === undefined ? undefined : JSON.stringify(next));
    return latest.current;
  }, []);

  const bind = useCallback<Bind>(
    async (api, next, awaited) => {
      // Recorded before the server answers: a reload in between must hold Start as well.
      const request = keep(next, awaited);
      const bound = await api.provision({ ...next.request, correlationId: next.correlationId });
      if (request !== latest.current) return;
      if (bound) {
        reportClientDiagnostic("[keiko] coding task held workspace bound", {
          correlationId: next.correlationId,
        });
        keep(undefined);
        return;
      }
      reportClientDiagnostic("[keiko] coding task new workspace not ready", {
        correlationId: next.correlationId,
      });
      setBusy(undefined);
    },
    [keep],
  );

  const forget = useCallback((): void => {
    keep(undefined);
  }, [keep]);
  return { held, busy, forget, bind };
}

function answers(
  input: NewTaskPlaceInput,
  held: PendingTaskPlace,
  { busy, bind, forget }: HeldPlace,
): UnreadyTaskPlace {
  const { request } = held;
  const { workspace, onKeepPreviousPlace } = input;
  return {
    busy,
    // The same request again: it completes the worktree that may already be there.
    retry:
      request === undefined
        ? undefined
        : (): void => {
            if (workspace !== null) void bind(workspace, { ...held, request }, "retry");
          },
    keepPrevious: (): void => {
      const active = workspace?.activeInstance;
      const previous =
        active?.workspaceId === held.previous
          ? active
          : workspace?.instances.find((instance) => instance.workspaceId === held.previous);
      if (previous !== undefined) onKeepPreviousPlace?.(previous);
      reportClientDiagnostic("[keiko] coding task previous workspace kept", {
        correlationId: held.correlationId,
      });
      forget();
    },
  };
}

// The person's own folder is not where the held Start would run, nor is another repository. An entry
// without its request names none, so it holds in every repository until the hold ends.
function concerns(input: NewTaskPlaceInput, held: PendingTaskPlace): boolean {
  if (input.location === "local") return false;
  const root = held.request?.root;
  return (
    root === undefined ||
    input.root === undefined ||
    root === input.root ||
    root === input.registeredRepository
  );
}

function readWorkspace(workspace: ActiveWorkspaceApi | null): WorkspaceInstance | null | undefined {
  if (workspace === null || workspace.loading || workspace.readFailed) return undefined;
  return workspace.activeInstance;
}

function isChosenPlace(
  active: WorkspaceInstance | null | undefined,
  observed: string | null | undefined,
  previous: string | undefined,
  automatic: boolean,
): boolean {
  return (
    active !== null &&
    active !== undefined &&
    observed !== undefined &&
    previous !== undefined &&
    active.workspaceId !== previous &&
    active.workspaceId !== observed &&
    !automatic
  );
}

function usePlaceChangedByChoice(
  { workspace, automaticBinding }: NewTaskPlaceInput,
  previous: string | undefined,
): boolean {
  const active = readWorkspace(workspace);
  const observed = useRef<string | null | undefined>(undefined);
  const workspaceId = active === null ? null : active?.workspaceId;
  const candidate = automaticBinding?.current;
  const automatic = active !== null && active !== undefined && candidate?.matches(active) === true;
  // The first pointer read restores a binding or confirms none. Only a later change can answer.
  useEffect(() => {
    if (workspaceId === undefined) return;
    if (
      automatic &&
      automaticBinding?.current !== undefined &&
      automaticBinding.current === candidate
    )
      automaticBinding.current = undefined;
    observed.current = workspaceId;
  }, [automatic, automaticBinding, candidate, workspaceId]);
  return isChosenPlace(active, observed.current, previous, automatic);
}

/**
 * A new task works in a worktree of its own. When making or binding it fails, the window still
 * stands in the previous task's worktree, with that task's changes: nothing starts there unless the
 * person says so. Their answer, another New task, or another active workspace ends the question.
 */
export function useNewTaskPlace(input: NewTaskPlaceInput): NewTaskPlace {
  const place = useHeldPlace(input);
  const { held, bind, forget } = place;
  const settled = usePlaceChangedByChoice(input, held?.previous);
  const ended = useRef(held);
  ended.current = held;
  // The hold ends without the person answering it: the log says so, under the refusal's id.
  const end = useCallback((): void => {
    if (ended.current === undefined) return;
    reportClientDiagnostic("[keiko] coding task held workspace ended", {
      correlationId: ended.current.correlationId,
    });
    forget();
  }, [forget]);
  useEffect(() => {
    if (settled) end();
  }, [settled, end]);

  const open = useCallback(
    (current: NewTaskPlaceInput): Promise<boolean | undefined> => {
      end();
      return openPlace(current, bind);
    },
    [bind, end],
  );

  const shown = held !== undefined && !settled && concerns(input, held) ? held : undefined;
  return {
    open,
    unready: shown === undefined ? undefined : answers(input, shown, place),
    pendingCorrelationId: place.busy === undefined ? undefined : shown?.correlationId,
  };
}
