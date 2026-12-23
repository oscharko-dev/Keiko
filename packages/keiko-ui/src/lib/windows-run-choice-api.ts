import type {
  UpdateWindowsRunChoiceWire,
  WindowsRunChoiceWire,
} from "@oscharko-dev/keiko-contracts";
import { ApiError } from "./api";
import { bffFetchJson } from "./http";

// #4931: how the runs of one project work on Windows
// (design-system/coding-workbench-frame.html#windows-protection).
const WINDOWS_RUN_CHOICE_PATH = "/api/coding-workbench/windows-run-choice";

function isOffered(value: object): boolean {
  if (!("offered" in value)) return false;
  if (value.offered === false) return true;
  return (
    value.offered === true &&
    "repositoryId" in value &&
    typeof value.repositoryId === "string" &&
    "choice" in value &&
    (value.choice === "sandbox" || value.choice === "standalone") &&
    "revision" in value &&
    Number.isSafeInteger(value.revision)
  );
}

function checked(value: unknown): WindowsRunChoiceWire {
  if (typeof value === "object" && value !== null && isOffered(value)) {
    return value as WindowsRunChoiceWire;
  }
  throw new ApiError(
    "CONTRACT_VALIDATION_FAILED",
    `BFF response for ${WINDOWS_RUN_CHOICE_PATH} failed contract validation.`,
    502,
  );
}

/** What applies to the project now, or that this installation has one way only. */
export async function fetchWindowsRunChoice(repositoryPath: string): Promise<WindowsRunChoiceWire> {
  const query = new URLSearchParams({ repositoryPath }).toString();
  return checked(
    await bffFetchJson<unknown>(`${WINDOWS_RUN_CHOICE_PATH}?${query}`, {
      signal: AbortSignal.timeout(15_000),
    }),
  );
}

/** Stores the choice for the project. It counts from the next run. */
export async function updateWindowsRunChoice(
  update: UpdateWindowsRunChoiceWire,
): Promise<WindowsRunChoiceWire> {
  return checked(
    await bffFetchJson<unknown>(WINDOWS_RUN_CHOICE_PATH, {
      method: "PUT",
      body: JSON.stringify(update),
      signal: AbortSignal.timeout(15_000),
    }),
  );
}
