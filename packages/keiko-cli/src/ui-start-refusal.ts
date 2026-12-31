// Why a UI process refused to start, in the person's words.
//
// `keiko start` runs the UI process without a console, so a start that ended because of a state the
// person can act on said only "Keiko stopped while it was starting". The UI process now leaves its
// closed reason in the record its launcher reads anyway (ui-startup-progress.ts), and one table
// gives both of them the same sentence. No path, no error text and no content passes this way.
import type { LaunchFailureReason } from "./launch-failure-note.js";

export type UiStartRefusal = Extract<
  LaunchFailureReason,
  "data-folder-in-use" | "data-from-newer-version" | "update-record-damaged"
>;

interface RefusalText {
  /** The one letter that stands for the reason in the startup record. */
  readonly mark: string;
  readonly sentence: string;
}

const REFUSALS: Readonly<Record<UiStartRefusal, RefusalText>> = {
  "data-folder-in-use": {
    mark: "f",
    sentence:
      "Keiko is already running with this data folder, so nothing was changed. Use the Keiko window that is open, or end that Keiko and start again.",
  },
  "data-from-newer-version": {
    mark: "n",
    sentence:
      "Your data was last opened with a newer Keiko version, and this older version can't read it. Nothing was changed. Install the newer version again to continue.",
  },
  "update-record-damaged": {
    mark: "r",
    sentence:
      "An update was not finished and its record can't be read, so Keiko can't tell which version is in place. Your chats and settings were not changed. Install the current Keiko version again; if that does not help, create the support report with `keiko support export` and send it to support.",
  },
};

const REASONS = Object.keys(REFUSALS) as readonly UiStartRefusal[];

/** The marks a startup record may carry, for its pattern. */
export const UI_START_REFUSAL_MARKS = REASONS.map((reason) => REFUSALS[reason].mark).join("");

export function uiStartRefusalMark(reason: UiStartRefusal): string {
  return REFUSALS[reason].mark;
}

export function uiStartRefusalOfMark(mark: string | undefined): UiStartRefusal | undefined {
  return REASONS.find((reason) => REFUSALS[reason].mark === mark);
}

export function uiStartRefusalSentence(reason: UiStartRefusal): string {
  return REFUSALS[reason].sentence;
}

/** The closed codes of the errors that refuse a start, by the module that throws them. */
const REFUSAL_CODES: ReadonlyMap<string, UiStartRefusal> = new Map([
  ["DATA_FOLDER_IN_USE", "data-folder-in-use"], // keiko-server store/errors.ts
  ["UI_STORE_SCHEMA_NEWER", "data-from-newer-version"], // keiko-server store/schema.ts
  // ui.ts, start-up recovery of an update
  ["PORTABLE_UPDATE_RECOVERY_CORRUPT", "update-record-damaged"],
  ["PORTABLE_UPDATE_RECOVERY_INCOMPATIBLE", "data-from-newer-version"],
]);

/** The refusal an error of a starting UI process stands for, or `undefined` for any other error. */
export function uiStartRefusalOf(error: unknown): UiStartRefusal | undefined {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") {
    return undefined;
  }
  return REFUSAL_CODES.get(error.code);
}
