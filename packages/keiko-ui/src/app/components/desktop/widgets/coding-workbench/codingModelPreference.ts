import { useEffect, useSyncExternalStore } from "react";
import { CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { fetchCodingModelChoice, saveCodingModelChoice } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import type { ChatSessionCatalog } from "../../context/ChatSessionContext";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";

// #3873 live review: after a run with "gemma-4-31b-it" the composer fell back to the first offered
// model ("gpt-5.4") on the next visit. Only an explicit human choice is saved, never the default the
// Workbench elects by itself, and a saved choice is never replaced by that default
// (`chosenCodingModel.ts`).
//
// #4849 (owner decision 2026-12-18): the choice lives on the server
// (`/api/coding-workbench/model-choice`), so another browser, another port or a cleared profile
// still offers it; only a new installation forgets it. A choice an older Keiko kept in this
// browser's storage is handed to the server once and then removed here.
export const CODING_MODEL_STORAGE_KEY = "keiko.codingWorkbench.model";

type PreferenceOperation = "read" | "write" | "migrate";

export interface SavedCodingModelState {
  /** False until the server answered (or could not): no default is elected before that. */
  readonly loaded: boolean;
  /** The server answered, or the person picked here. A failed read is no proof of "no choice". */
  readonly known: boolean;
  readonly modelId: string | null;
}

const UNLOADED: SavedCodingModelState = { loaded: false, known: false, modelId: null };
let current: SavedCodingModelState = UNLOADED;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

/**
 * Other tabs of this origin learn that the choice changed, never which model: the message is a
 * constant and each receiving tab reads the server again, which stays the one owner of the choice.
 */
export const CODING_MODEL_CHANNEL = "keiko-coding-model-choice";
const CHOICE_CHANGED = "changed";
let crossTab: BroadcastChannel | undefined;
/** Counts this page's own picks, so a read that started before one never undoes it. */
let picks = 0;
/** Counts the re-reads, so an older answer that arrives late never replaces a newer one. */
let rereads = 0;
let writesInFlight = 0;
let refreshDue = false;

function publish(next: SavedCodingModelState): void {
  current = next;
  for (const listener of listeners) listener();
}

function reportPreferenceFailure(operation: PreferenceOperation, error: unknown): void {
  reportClientDiagnostic(`[keiko] coding workbench model preference ${operation} failed`, {
    kind: "other",
    errorKind: "unavailable",
    errorEvidence: clientErrorEvidence(error),
  });
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

// Browser storage and the wire are outside Keiko's control: only a bounded, plain model
// identifier is accepted.
function plainModelId(value: string | null): string | null {
  if (value === null || value.length > CODING_WORKBENCH_RUNTIME_MODEL_ID_MAX_CHARS) return null;
  if (value.trim() !== value || value.length === 0 || hasControlCharacter(value)) return null;
  return value;
}

// The choice an older Keiko kept in this browser, or null.
function legacyChoice(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return plainModelId(window.localStorage.getItem(CODING_MODEL_STORAGE_KEY));
  } catch (error) {
    reportPreferenceFailure("read", error);
    return null;
  }
}

function forgetLegacyChoice(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(CODING_MODEL_STORAGE_KEY);
  } catch (error) {
    reportPreferenceFailure("migrate", error);
  }
}

// A browser choice reaches the server only when the server has none; it then leaves the browser.
async function migrateLegacyChoice(serverChoice: string | null): Promise<string | null> {
  const legacy = legacyChoice();
  if (legacy === null) return serverChoice;
  if (serverChoice !== null) {
    forgetLegacyChoice();
    return serverChoice;
  }
  try {
    await saveCodingModelChoice(legacy);
    forgetLegacyChoice();
    return legacy;
  } catch (error) {
    // A model the server does not know stays in the browser until a later start can hand it over.
    reportPreferenceFailure("migrate", error);
    return null;
  }
}

function crossTabChannel(): BroadcastChannel | undefined {
  if (crossTab !== undefined || typeof BroadcastChannel === "undefined") return crossTab;
  crossTab = new BroadcastChannel(CODING_MODEL_CHANNEL);
  // Node's channel (tests, server rendering) would otherwise hold its process open.
  (crossTab as BroadcastChannel & { readonly unref?: () => void }).unref?.();
  crossTab.onmessage = (event: MessageEvent<unknown>): void => {
    if (event.data === CHOICE_CHANGED) void refreshChoice();
  };
  return crossTab;
}

// Another tab saved a pick. While this page's own pick is still on its way the server's answer may
// be older than it, so the read waits until that write has settled.
async function refreshChoice(): Promise<void> {
  if (writesInFlight > 0) {
    refreshDue = true;
    return;
  }
  const picksBefore = picks;
  const reread = (rereads += 1);
  try {
    const modelId = plainModelId(await fetchCodingModelChoice());
    if (picks === picksBefore && reread === rereads && modelId !== null)
      publish({ loaded: true, known: true, modelId });
  } catch (error) {
    reportPreferenceFailure("read", error);
  }
}

async function saveChoice(modelId: string): Promise<void> {
  writesInFlight += 1;
  try {
    await saveCodingModelChoice(modelId);
    crossTabChannel()?.postMessage(CHOICE_CHANGED);
  } catch (error) {
    reportPreferenceFailure("write", error);
  } finally {
    writesInFlight -= 1;
  }
  if (!refreshDue || writesInFlight > 0) return;
  refreshDue = false;
  await refreshChoice();
}

async function load(): Promise<void> {
  let serverChoice: string | null;
  try {
    serverChoice = plainModelId(await fetchCodingModelChoice());
  } catch (error) {
    // An unreachable server is no proof that it has no choice: nothing is handed over now.
    reportPreferenceFailure("read", error);
    if (!current.loaded) publish({ loaded: true, known: false, modelId: null });
    loading = null;
    return;
  }
  // A pick made while the read was in flight is newer than both the server and the browser copy.
  if (current.known) {
    forgetLegacyChoice();
    return;
  }
  const modelId = await migrateLegacyChoice(serverChoice);
  if (!current.known) publish({ loaded: true, known: true, modelId });
}

/**
 * Reads the saved choice from the server once per page; later calls share that read, and only a
 * failed one is sent again. From then on the page also follows a pick made in another tab.
 */
export function loadSavedCodingModel(): Promise<void> {
  crossTabChannel();
  loading ??= load();
  return loading;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): SavedCodingModelState {
  return current;
}

/**
 * The saved choice as React state; the first use starts the one server read of this page. A failed
 * read is sent again when the session or the person returns and with the next model list, which is
 * also when a server that held the choice back for its model has activated that model.
 */
export function useSavedCodingModel(
  catalog?: Pick<ChatSessionCatalog, "modelCatalogRead"> | null,
): SavedCodingModelState {
  const state = useSyncExternalStore(subscribe, snapshot, () => UNLOADED);
  const modelListId = catalog?.modelCatalogRead?.correlationId;
  const session = useCodingAppSessionRedemptions();
  useEffect(() => {
    void loadSavedCodingModel();
  }, [modelListId, session]);
  useEffect(() => {
    const read = (): void => void loadSavedCodingModel();
    window.addEventListener("focus", read);
    return (): void => {
      window.removeEventListener("focus", read);
    };
  }, []);
  return state;
}

/** The coding model the operator chose last, or null when none is known yet. */
export function savedCodingModel(): string | null {
  return current.modelId;
}

/** Saves an explicit human model choice. Never call it for a default the Workbench elected. */
export function rememberCodingModel(modelId: string | null): void {
  const accepted = plainModelId(modelId);
  if (accepted === null) return;
  picks += 1;
  publish({ loaded: true, known: true, modelId: accepted });
  void saveChoice(accepted);
}

/** Test seam: forgets what this page loaded, so each test starts like a fresh page. */
export function resetSavedCodingModelForTests(): void {
  current = UNLOADED;
  loading = null;
  crossTab?.close();
  crossTab = undefined;
  picks = 0;
  rereads = 0;
  writesInFlight = 0;
  refreshDue = false;
  listeners.clear();
}
