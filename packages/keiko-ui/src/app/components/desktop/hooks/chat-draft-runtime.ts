import type {
  ChatDraft,
  CodingWorkbenchDraftUpdate,
  CodingWorkbenchHandoffResolution,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { ApiError } from "@/lib/api";
import {
  readChatDraft,
  readCodingWorkbenchDraft,
  writeChatDraft,
  writeCodingWorkbenchDraft,
  type PrivateDraftSurface,
} from "@/lib/chat-draft-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { isBrowserSessionWait } from "@/lib/browser-session-wait";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";

import { dirty, type DraftEntry, type DraftPhase } from "./chat-draft-state";

// A read refused as an access decision (a browser not yet paired, or a session that has not reached
// this request yet) settles as the designed `unavailable` phase and is read again once the session
// changes. The server's `chat.draft.operation` line already records that refusal, so it is no client
// failure (#4068). A refused save still is: the typed text was not kept.
function reportFailure(error: unknown, action: "read" | "save", phase: DraftPhase): void {
  if (action === "read" && phase === "unavailable") return;
  reportClientDiagnostic(`Private chat draft ${action} failed.`, {
    correlationId: correlationIdOf(error),
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}
function noteFailure(entry: DraftEntry, error: unknown, action: "read" | "save"): DraftPhase {
  entry.refusedAt = isBrowserSessionWait(error) ? performance.now() : undefined;
  return failurePhase(error, action);
}

function failurePhase(error: unknown, action: "read" | "save"): DraftPhase {
  if (error instanceof ApiError && error.status === 409) return "conflict";
  if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return "unavailable";
  return action === "read" ? "load-failed" : "failed";
}

function canSave(chatId: string, entry: DraftEntry): boolean {
  return chatId !== "" && !entry.pending && !entry.conflict && entry.phase === "unsaved";
}

interface DraftTransport {
  readonly read: (key: string) => Promise<ChatDraft>;
  readonly write: (key: string, update: CodingWorkbenchDraftUpdate) => Promise<ChatDraft>;
}

// Bound at call time, so each surface reaches only its own endpoint.
const DRAFT_TRANSPORTS: Readonly<Record<PrivateDraftSurface, DraftTransport>> = {
  chat: {
    read: (key) => readChatDraft(key),
    write: (key, update) => writeChatDraft(key, update),
  },
  "coding-workbench": {
    read: (key) => readCodingWorkbenchDraft(key),
    write: (key, update) => writeCodingWorkbenchDraft(key, update),
  },
};

export interface DraftRuntimeState {
  readonly entries: ReadonlyMap<string, DraftEntry>;
  readonly entry: (chatId: string) => DraftEntry;
  readonly changed: () => void;
  readonly replaced: () => void;
  readonly schedule: (chatId: string, entry: DraftEntry) => void;
  readonly hasUnsaved: () => boolean;
  readonly surface: PrivateDraftSurface;
}

export class ChatDraftActions {
  private readonly transport: DraftTransport;
  constructor(private readonly state: DraftRuntimeState) {
    this.transport = DRAFT_TRANSPORTS[state.surface];
  }
  private applyRead(entry: DraftEntry, remote: ChatDraft): void {
    const previousText = entry.text;
    if (!dirty(entry)) {
      entry.text = remote.text;
      entry.edited = false;
      entry.conflict = false;
      entry.phase = "saved";
    } else if (entry.text === remote.text) {
      entry.phase = "saved";
      entry.edited = false;
      entry.conflict = false;
    } else if (entry.conflict || remote.text !== (entry.base?.text ?? "")) {
      if (entry.unannounced)
        reportClientDiagnostic("Saved draft met newer typing; typing kept.", {
          composerActivity: "typed-draft-kept",
        });
      entry.unannounced = false;
      entry.conflict = true;
      entry.phase = "conflict";
    } else {
      entry.phase = "unsaved";
    }
    entry.base = remote;
    if (entry.text !== previousText) this.state.replaced();
  }

  async refresh(chatId: string): Promise<void> {
    const entry = this.state.entry(chatId);
    if (entry.pending) {
      entry.refreshQueued = true;
      return;
    }
    entry.pending = true;
    this.state.changed();
    try {
      const remote = await this.transport.read(chatId);
      if (!entry.disposed) this.applyRead(entry, remote);
    } catch (error) {
      if (entry.disposed) return;
      entry.phase = noteFailure(entry, error, "read");
      entry.conflict ||= entry.phase === "conflict";
      reportFailure(error, "read", entry.phase);
    } finally {
      this.settled(chatId, entry);
    }
  }

  private settled(chatId: string, entry: DraftEntry): void {
    if (entry.disposed) return;
    entry.pending = false;
    for (const resolve of entry.idleWaiters.splice(0)) resolve();
    this.state.changed();
    if (entry.refreshQueued) {
      entry.refreshQueued = false;
      void this.refresh(chatId);
    } else if (entry.phase === "unsaved") {
      this.state.schedule(chatId, entry);
    }
  }

  async save(chatId: string): Promise<void> {
    const entry = this.state.entry(chatId);
    if (!canSave(chatId, entry)) return;
    if (entry.base === undefined) {
      await this.refresh(chatId);
      return;
    }
    if (!dirty(entry)) {
      entry.phase = "saved";
      this.state.changed();
      return;
    }
    entry.pending = true;
    entry.phase = "saving";
    this.state.changed();
    try {
      const saved = await this.transport.write(chatId, {
        text: entry.text,
        expectedRevision: entry.base.revision,
      });
      if (entry.disposed) return;
      entry.base = saved;
      entry.phase = dirty(entry) ? "unsaved" : "saved";
    } catch (error) {
      if (entry.disposed) return;
      entry.phase = noteFailure(entry, error, "save");
      entry.conflict ||= entry.phase === "conflict";
      reportFailure(error, "save", entry.phase);
    } finally {
      this.settled(chatId, entry);
    }
  }

  /** Commits a Workbench review without mutating optimistic composer text on a refusal. */
  async commitHandoff(
    key: string,
    previousText: string,
    text: string,
    handoff: CodingWorkbenchHandoffResolution,
  ): Promise<boolean> {
    const entry = this.state.entry(key);
    await this.waitUntilIdle(entry);
    if (
      this.state.surface !== "coding-workbench" ||
      entry.disposed ||
      entry.conflict ||
      entry.base === undefined ||
      entry.text !== previousText
    )
      return false;
    entry.pending = true;
    entry.phase = "saving";
    const editVersion = entry.editVersion;
    this.state.changed();
    try {
      const saved = await this.transport.write(key, {
        text,
        expectedRevision: entry.base.revision,
        handoff,
      });
      if (!entry.disposed) this.applyHandoff(entry, saved, editVersion, text);
      return true;
    } catch (error) {
      if (entry.disposed) return false;
      entry.phase = noteFailure(entry, error, "save");
      entry.conflict ||= entry.phase === "conflict";
      reportFailure(error, "save", entry.phase);
      return false;
    } finally {
      this.settled(key, entry);
    }
  }

  private applyHandoff(
    entry: DraftEntry,
    saved: ChatDraft,
    editVersion: number,
    requestedText: string,
  ): void {
    const disagreesWithLocal = dirty(entry) && saved.text !== requestedText;
    entry.base = saved;
    if (entry.editVersion === editVersion && !disagreesWithLocal) {
      entry.text = saved.text;
      entry.edited = false;
      entry.phase = "saved";
    } else {
      entry.conflict = true;
      entry.phase = "conflict";
    }
  }

  /** Explicit conflict resolution: refresh authority/revision, then CAS the still-current local text. */
  async keepLocal(chatId: string): Promise<void> {
    const entry = this.state.entry(chatId);
    if (entry.pending) return;
    entry.pending = true;
    this.state.changed();
    try {
      const remote = await this.transport.read(chatId);
      if (entry.disposed) return;
      entry.base = remote;
      entry.conflict = false;
      entry.phase = "unsaved";
    } catch (error) {
      if (entry.disposed) return;
      entry.phase = noteFailure(entry, error, "read");
      entry.conflict ||= entry.phase === "conflict";
      reportFailure(error, "read", entry.phase);
    } finally {
      this.settled(chatId, entry);
    }
    await this.save(chatId);
  }

  async restoreSaved(chatId: string, editVersion: number): Promise<void> {
    const entry = this.state.entry(chatId);
    if (entry.pending) return;
    entry.pending = true;
    this.state.changed();
    try {
      const remote = await this.transport.read(chatId);
      if (entry.disposed) return;
      // Do not erase typing that happened after the explicit replacement click.
      if (entry.editVersion === editVersion) {
        if (entry.text !== remote.text) this.state.replaced();
        entry.text = remote.text;
        entry.edited = false;
        entry.conflict = false;
        entry.phase = "saved";
      } else {
        entry.conflict = true;
        entry.phase = "conflict";
      }
      entry.base = remote;
    } catch (error) {
      if (entry.disposed) return;
      entry.phase = noteFailure(entry, error, "read");
      entry.conflict ||= entry.phase === "conflict";
      reportFailure(error, "read", entry.phase);
    } finally {
      this.settled(chatId, entry);
    }
  }

  private async waitUntilIdle(entry: DraftEntry): Promise<void> {
    if (!entry.pending) return;
    await new Promise<void>((resolve) => {
      entry.idleWaiters.push(resolve);
    });
    // A queued session refresh can start before this waiter resumes.
    await this.waitUntilIdle(entry);
  }

  private async settleForClose(chatId: string, entry: DraftEntry): Promise<boolean> {
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.timer = undefined;
    await this.waitUntilIdle(entry);
    if (dirty(entry) && entry.phase === "unsaved") {
      await this.save(chatId);
      if (chatId === "") return false;
      return this.settleForClose(chatId, entry);
    }
    return !dirty(entry);
  }

  async prepareClose(): Promise<boolean> {
    const outcomes = await Promise.all(
      [...this.state.entries].map(([chatId, entry]) => this.settleForClose(chatId, entry)),
    );
    if (!outcomes.every(Boolean)) return false;
    // Typing or chat navigation may have changed entries while another save was pending.
    return this.state.hasUnsaved() ? this.prepareClose() : true;
  }
}
