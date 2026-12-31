import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  claimWindowsCommandsNotice,
  closeProtectionNotice,
  fetchProtectionNotice,
} from "@/lib/protection-notice-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";

// #4931: the notice about a run without its process guard is closed once per program start, for
// every window, task and browser tab together (design-system/messages.html#notices). The server
// remembers the close; this page only holds the last answer, shared by all of its Workbenches.

type NoticeState = "unknown" | "open" | "closed";

let current: NoticeState = "unknown";
/** The program start the last answer belongs to. A close counts for that start only. */
let programStart: string | undefined;
let looking: Promise<void> | null = null;
/** A close the server has not confirmed yet; the next look at the server repeats it. */
let unsaved = false;
/** That close already failed once, so Keiko may have been started again since the click. */
let lost = false;
/** How many Workbenches of this page show a run that needs the notice. */
let affected = 0;
const listeners = new Set<() => void>();

function publish(next: NoticeState): void {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

// Dispatch a fresh dismissal before the page can unload. Only retry after checking the start.
function isFreshDismissal(): boolean {
  return unsaved && !lost && programStart !== undefined;
}

async function settle(): Promise<void> {
  if (isFreshDismissal()) {
    await closeProtectionNotice();
    unsaved = false;
    return;
  }
  const seen = await fetchProtectionNotice();
  // A close made just now counts for the Keiko that answers. A lost one counts only for the start it
  // was made in: once Keiko was started again, or nobody can tell, the notice may show once more.
  const sameStart = programStart !== undefined && programStart === seen.start;
  if (unsaved && (!lost || sameStart)) {
    programStart = seen.start;
    // Known only once the server answers: until then it may have got lost on its way.
    lost = true;
    if (!seen.closed) await closeProtectionNotice();
    unsaved = false;
    return;
  }
  unsaved = false;
  programStart = seen.start;
  // Nobody shows such a run now, so the answer would be old by the time the next one starts.
  if (affected > 0) publish(seen.closed ? "closed" : "open");
}

async function look(): Promise<void> {
  // A look that began before the click says nothing about the close.
  const carried = unsaved;
  try {
    await settle();
  } catch (error) {
    lost ||= carried;
    reportClientDiagnostic(
      `[keiko] coding workbench protection notice ${unsaved && lost ? "close" : "read"} failed`,
      {
        kind: "other",
        errorKind: "unavailable",
        errorEvidence: clientErrorEvidence(error),
      },
    );
    // A lost answer never hides the fact: the notice shows until the server says it was closed.
    if (current === "unknown" && affected > 0) publish("open");
  }
}

function refresh(): void {
  looking ??= look().finally(() => {
    looking = null;
  });
}

function close(): void {
  unsaved = true;
  lost = false;
  publish("closed");
  if (looking === null) {
    refresh();
    return;
  }
  // A look on its way settles this close itself, or leaves it to the next one.
  void looking.then(() => {
    if (unsaved) refresh();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Looks again whenever the person returns to the page, for as long as such a run is shown. */
function follow(): () => void {
  // One listener per Workbench: a shared function would be registered once and removed for all.
  const returned = (): void => refresh();
  affected += 1;
  window.addEventListener("focus", returned);
  return () => {
    window.removeEventListener("focus", returned);
    affected -= 1;
    if (affected === 0 && !unsaved) publish("unknown");
  };
}

/**
 * Whether the notice is open for the run on display. It asks the server for every such run and each
 * time the person returns to this page, so a close in another tab and a restart of Keiko both count
 * here. Until the first answer nothing shows, so a closed notice never flashes.
 */
export function useProtectionNotice(runId: string | undefined): {
  readonly open: boolean;
  readonly close: () => void;
} {
  const state = useSyncExternalStore(
    subscribe,
    () => current,
    () => "unknown" as const,
  );
  const shown = runId !== undefined;
  useEffect(() => (shown ? follow() : undefined), [shown]);
  useEffect(() => {
    if (runId !== undefined) refresh();
  }, [runId]);
  return { open: shown && state === "open", close: useCallback(close, []) };
}

/** Test seam: forgets what this page knows, so each test starts like a fresh page. */
export function resetProtectionNoticeForTests(): void {
  current = "unknown";
  programStart = undefined;
  looking = null;
  unsaved = false;
  lost = false;
  affected = 0;
  listeners.clear();
}

/** An installation fact needs no answer. Only the Workbench that won the store write shows it. */
export function useWindowsCommandsNotice(
  active: boolean,
  source: "coding" | "mcp" = "coding",
): {
  readonly open: boolean;
  readonly close: () => void;
} {
  const pending = useRef<Promise<boolean> | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!active) return;
    // Keep the same request if React attaches the effect again before its answer.
    pending.current ??= (
      source === "mcp" ? claimWindowsCommandsNotice(true) : claimWindowsCommandsNotice()
    ).catch((error: unknown) => {
      reportClientDiagnostic("[keiko] coding workbench command notice unavailable", {
        kind: "other",
        errorKind: "unavailable",
        errorEvidence: clientErrorEvidence(error),
      });
      return false;
    });
    let present = true;
    void pending.current.then((show) => {
      if (!present || !show) return;
      pending.current = Promise.resolve(false);
      setOpen(true);
    });
    return (): void => {
      present = false;
    };
  }, [active, source]);
  return { open: active && open, close: () => setOpen(false) };
}
