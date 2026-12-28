import { useCallback, useEffect, useRef, useState } from "react";
import type { WindowsRunChoice, WindowsRunChoiceWire } from "@oscharko-dev/keiko-contracts";
import { UNKNOWN_REPOSITORY_ERROR_CODE } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { fetchWindowsRunChoice, updateWindowsRunChoice } from "@/lib/windows-run-choice-api";

type OfferedChoice = Extract<WindowsRunChoiceWire, { readonly offered: true }>;

/**
 * What became of the last Apply. "changed": another window was faster. "unconfirmed": neither the
 * answer nor a second look arrived, so nobody knows what is stored. "unproven": the server
 * declined this Apply because it could not verify the folder.
 */
type ApplyOutcome = "applied" | "not-saved" | "unconfirmed" | "changed" | "unproven";

export interface OfferedView {
  readonly phase: "offered";
  readonly stored: OfferedChoice;
  readonly marked: WindowsRunChoice;
  /** An Apply is on its way; until its answer the mark stays where it is. */
  readonly saving: boolean;
  readonly outcome: ApplyOutcome | null;
}

type WindowsRunChoiceView =
  | { readonly phase: "loading" | "absent" }
  | { readonly phase: "unread"; readonly reading: boolean; readonly previousOffer: boolean }
  | OfferedView;

interface WindowsRunChoiceControl {
  readonly view: WindowsRunChoiceView;
  readonly mark: (choice: WindowsRunChoice) => void;
  readonly apply: () => void;
  readonly retry: () => void;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof ApiError && error.status === 409 && error.code === code;
}

/** A folder that Keiko does not know as a project, or not any more, has no choice to keep. */
function isNoProject(error: unknown): boolean {
  return hasCode(error, UNKNOWN_REPOSITORY_ERROR_CODE);
}

function reportFailure(stage: "read" | "save", error: unknown): void {
  reportClientDiagnostic(`[keiko] coding workbench windows run choice ${stage} failed`, {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
    correlationId: correlationIdOf(error),
  });
}

function shown(wire: WindowsRunChoiceWire, outcome: ApplyOutcome | null): WindowsRunChoiceView {
  if (!wire.offered) return { phase: "absent" };
  return { phase: "offered", stored: wire, marked: wire.choice, saving: false, outcome };
}

async function read(
  repositoryPath: string,
  previousOffer: boolean,
  outcome: "unproven" | null = null,
): Promise<WindowsRunChoiceView> {
  try {
    return shown(await fetchWindowsRunChoice(repositoryPath), outcome);
  } catch (error) {
    if (isNoProject(error)) return { phase: "absent" };
    reportFailure("read", error);
    return { phase: "unread", reading: false, previousOffer };
  }
}

/** The answer to an Apply can be lost after the server stored it, so a failure is looked up. */
async function lookUp(
  repositoryPath: string,
  choice: WindowsRunChoice,
  taken: boolean,
): Promise<WindowsRunChoiceView | undefined> {
  try {
    const wire = await fetchWindowsRunChoice(repositoryPath);
    if (wire.offered && wire.choice === choice) return shown(wire, "applied");
    return shown(wire, taken ? "changed" : "not-saved");
  } catch (error) {
    if (isNoProject(error)) return { phase: "absent" };
    reportFailure("read", error);
    return undefined;
  }
}

async function save(repositoryPath: string, view: OfferedView): Promise<WindowsRunChoiceView> {
  const { marked, stored } = view;
  const update = {
    repositoryPath,
    choice: marked,
    expectedRevision: stored.revision,
    ...(stored.folder === undefined ? {} : { folder: stored.folder }),
  };
  try {
    return shown(await updateWindowsRunChoice(update), "applied");
  } catch (error) {
    reportFailure("save", error);
    // The failed Apply changes no record. Read the effective choice again before showing it.
    if (hasCode(error, "WINDOWS_RUN_CHOICE_FOLDER_UNPROVEN"))
      return await read(repositoryPath, true, "unproven");
    const taken = hasCode(error, "CONFLICT");
    const found = await lookUp(repositoryPath, marked, taken);
    if (found === undefined) return { ...view, outcome: "unconfirmed" };
    // What another window chose is marked; a choice that only wasn't stored stays marked to try again.
    return found.phase === "offered" && !taken ? { ...found, marked } : found;
  }
}

/**
 * The choice of one project (design-system/coding-workbench-frame.html#windows-protection). The
 * server is the only source: marking changes nothing, and what Apply answers is what shows. Apply
 * sends the marked option even if it is the shown one, because another window or a lost answer can
 * have made the stored one newer; the server never lets the shell return over a newer sandbox. The
 * control is mounted per project, so an answer never lands in another one.
 */
export function useWindowsRunChoice(repositoryPath: string): WindowsRunChoiceControl {
  const [view, setView] = useState<WindowsRunChoiceView>({ phase: "loading" });
  const mounted = useRef(0);
  const load = useCallback(
    (previousOffer = false): void => {
      const mount = mounted.current;
      void read(repositoryPath, previousOffer).then((next) => {
        if (mount === mounted.current) setView(next);
      });
    },
    [repositoryPath],
  );
  useEffect(() => {
    load();
    return (): void => {
      mounted.current += 1;
    };
  }, [load]);
  const mark = (choice: WindowsRunChoice): void => {
    setView((now) => {
      if (now.phase !== "offered" || now.saving) return now;
      // Marking settles nothing, so what nobody could confirm stays said until the next answer.
      const outcome = now.outcome === "unconfirmed" ? now.outcome : null;
      return { ...now, marked: choice, outcome };
    });
  };
  const apply = (): void => {
    if (view.phase !== "offered" || view.saving) return;
    const mount = mounted.current;
    setView({ ...view, saving: true, outcome: null });
    void save(repositoryPath, view).then((next) => {
      if (mount === mounted.current) setView(next);
    });
  };
  const retry = (): void => {
    if (view.phase !== "unread" || view.reading) return;
    setView({ ...view, reading: true });
    load(view.previousOffer);
  };
  return { view, mark, apply, retry };
}
