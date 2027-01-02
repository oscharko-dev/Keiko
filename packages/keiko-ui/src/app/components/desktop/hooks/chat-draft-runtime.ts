import type {
  ChatDraft,
  CodingWorkbenchDraftUpdate,
  CodingWorkbenchHandoffResolution,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { ApiError } from "@/lib/api";
import {
  readGitCommitDraft,
  writeGitCommitDraft,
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

import {
  desktopChatInputSizeCheck,
  dirty,
  durableText,
  type DraftEntry,
  type DraftPhase,
} from "./chat-draft-state";

// A read refused as an access decision (a browser not yet paired, or a session that has not reached
// this request yet) settles as the designed `unavailable` phase and is read again once the session
// changes. The server's `chat.draft.operation` line already records that refusal, so it is no client
// failure (#4068). A refused save still is: the typed text was not kept.
function reportDraftFailure(
  surface: PrivateDraftSurface,
  entry: DraftEntry,
  error: unknown,
  action: "read" | "save",
): void {
  entry.refusedAt = isBrowserSessionWait(error) ? performance.now() : undefined;
  entry.readOnly = error instanceof ApiError && error.code === "STORAGE_READ_ONLY";
  entry.diskFull = error instanceof ApiError && error.code === "STORAGE_FULL";
  entry.phase = failurePhase(error, action);
  entry.conflict ||= entry.phase === "conflict";
  if (action === "read" && entry.phase === "unavailable") return;
  const role = surface === "git-commit" ? "Git commit" : "chat";
  reportClientDiagnostic(`Private ${role} draft ${action} failed.`, {
    correlationId: correlationIdOf(error),
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

function failurePhase(error: unknown, action: "read" | "save"): DraftPhase {
  if (error instanceof ApiError && error.status === 409) return "conflict";
  if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return "unavailable";
  return action === "read" ? "load-failed" : "failed";
}

function canSave(chatId: string, entry: DraftEntry): boolean {
  return chatId !== "" && !entry.pending && !entry.conflict && entry.phase === "unsaved";
}

/** A handoff replaces exactly the text it was composed from, with no saved draft left to join. */
function acceptsHandoff(entry: DraftEntry, previousText: string): boolean {
  return !entry.conflict && entry.behind === undefined && entry.text === previousText;
}

/** The read repeats what this window already keeps apart, or its own save whose answer was lost. */
function rereadsBehind(entry: DraftEntry, remote: ChatDraft): boolean {
  if (entry.behind === undefined || entry.text === remote.text) return false;
  return (
    remote.text === durableText(entry) || (!entry.conflict && remote.text === entry.base?.text)
  );
}

/** An unfamiliar revision cannot prove that the window's submitted edit owns the saved text. */
function readChangesDraftOwner(
  entry: DraftEntry,
  remote: ChatDraft,
  previousText: string,
): boolean {
  const previous = entry.base?.revision;
  if (previous !== undefined) return previous !== remote.revision;
  // A first read of different text keeps the older text apart from a pending send. Equal saved
  // text at a positive revision has a different owner because this window had no base to save yet.
  // A projected receipt names no composer edit and does not change that ownership.
  return entry.holds.size > 0 && remote.revision > 0 && previousText === remote.text;
}

/**
 * An unchanged revision is this window's own last save. While a send holds the text, the base keeps
 * the sent words although the server has already taken them out of the draft.
 */
function changedElsewhere({ base }: DraftEntry, remote: ChatDraft): boolean {
  return remote.revision !== base?.revision && remote.text !== base?.text;
}

/** A saved draft that is not shown yet keeps the entry open until it has joined the text. */
function settledPhase(entry: DraftEntry): DraftPhase {
  return dirty(entry) || entry.behind !== undefined ? "unsaved" : "saved";
}

// While this window still owns a send, the projected receipt cannot replace its observed CAS base.
function keepHeldReceipt(entry: DraftEntry, remote: ChatDraft): boolean {
  if (remote.submissionSettled !== true || entry.holds.size === 0 || entry.base === undefined)
    return false;
  if (remote.revision === entry.base.revision && durableText(entry) === entry.base.text) {
    entry.behind = remote.text || undefined;
    entry.base = { ...remote, text: durableText(entry) };
  }
  entry.phase = entry.conflict ? "conflict" : settledPhase(entry);
  return true;
}

// What a save works from: it goes on only while the words, the typing or the first read changed.
function writtenFrom(entry: DraftEntry): string {
  return JSON.stringify([entry.base !== undefined, entry.editVersion, durableText(entry)]);
}

function retainedComposerChars(entry: DraftEntry, text: string): number {
  if (entry.text === "" || text === entry.text) return 0;
  return entry.behind?.length ?? 0;
}

interface DraftTransport {
  readonly read: (key: string) => Promise<ChatDraft>;
  readonly write: (key: string, update: CodingWorkbenchDraftUpdate) => Promise<ChatDraft>;
}

// Bound at call time, so each surface reaches only its own endpoint.
const DRAFT_TRANSPORTS: Readonly<Record<PrivateDraftSurface, DraftTransport>> = {
  "git-commit": {
    read: (key) => readGitCommitDraft(key),
    write: (key, update) => writeGitCommitDraft(key, update),
  },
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
  readonly replaced: (key: string) => void;
  readonly schedule: (chatId: string, entry: DraftEntry) => void;
  readonly hasUnsaved: () => boolean;
  readonly surface: PrivateDraftSurface;
}

export class ChatDraftActions {
  private readonly transport: DraftTransport;
  constructor(private readonly state: DraftRuntimeState) {
    this.transport = DRAFT_TRANSPORTS[state.surface];
  }
  private applyRead(chatId: string, entry: DraftEntry, remote: ChatDraft): void {
    if (keepHeldReceipt(entry, remote)) return;
    const previousText = entry.text;
    if (rereadsBehind(entry, remote)) {
      entry.conflict = false;
      entry.phase = "unsaved";
    } else if (
      !dirty(entry) ||
      (entry.text === remote.text && entry.composerWritePending !== true)
    ) {
      entry.text = remote.text;
      entry.behind = undefined;
      entry.edited = false;
      entry.composerWriteId = undefined;
      entry.composerWritePending = false;
      entry.conflict = false;
      entry.phase = "saved";
    } else {
      this.keepTyped(entry, remote);
    }
    this.adoptRead(chatId, entry, remote, previousText);
  }

  private adoptRead(
    chatId: string,
    entry: DraftEntry,
    remote: ChatDraft,
    previousText = entry.text,
  ): void {
    const changedOwner = readChangesDraftOwner(entry, remote, previousText);
    entry.base = remote;
    if (changedOwner) entry.editVersion += 1;
    if (entry.text !== previousText || (changedOwner && entry.holds.size > 0)) {
      this.state.replaced(chatId);
    }
  }

  private reconcileTyped(entry: DraftEntry, remote: ChatDraft): void {
    // Typed before the first successful read: the person never saw a saved draft here, so a filled
    // one is not another window's change.
    const unseen =
      !entry.conflict && (entry.base === undefined || entry.behind === entry.base.text);
    if (!unseen) {
      entry.conflict ||= changedElsewhere(entry, remote);
      return;
    }
    // Two commit messages each have their own subject. Joining them would silently turn one
    // subject into the other message's description. Offer the existing explicit conflict choice.
    if (this.state.surface === "git-commit" && remote.text !== "") {
      entry.conflict = true;
    } else {
      entry.behind = remote.text === "" ? undefined : remote.text;
    }
  }

  private keepTyped(entry: DraftEntry, remote: ChatDraft): void {
    const reportConflict =
      entry.unannounced || (this.state.surface === "git-commit" && !entry.conflict);
    this.reconcileTyped(entry, remote);
    if (entry.conflict && reportConflict) {
      reportClientDiagnostic(
        this.state.surface === "git-commit"
          ? "Git commit message kept for explicit draft choice."
          : "Saved draft met newer typing; typing kept.",
        {
          composerActivity: "typed-draft-kept",
        },
      );
      entry.unannounced = false;
    }
    entry.phase = entry.conflict ? "conflict" : "unsaved";
  }

  /**
   * Shows the saved draft before the text typed while it was unread. It waits for the save, which
   * follows a pause in the typing, so the field does not change under a keystroke, and for every
   * send that may still take the typed text back, so a sent text never returns with the saved one.
   */
  private joinBehind(chatId: string, entry: DraftEntry): void {
    if (entry.behind === undefined || entry.holds.size > 0) return;
    const typed = entry.text;
    entry.text = durableText(entry);
    entry.behind = undefined;
    if (entry.text === typed) return;
    if (this.state.surface === "chat") entry.composerWriteId = crypto.randomUUID();
    this.state.replaced(chatId);
    if (typed === "") return;
    reportClientDiagnostic("Keiko joined the saved draft and the text typed before it was read.", {
      composerActivity: "saved-draft-joined",
    });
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
      if (!entry.disposed) this.applyRead(chatId, entry, remote);
    } catch (error) {
      if (entry.disposed) return;
      reportDraftFailure(this.state.surface, entry, error, "read");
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
    if (!desktopChatInputSizeCheck(durableText(entry)).withinLimits) {
      this.refuseOversizedDraft(entry);
      return;
    }
    this.joinBehind(chatId, entry);
    if (!dirty(entry)) {
      entry.phase = settledPhase(entry);
      this.state.changed();
      return;
    }
    entry.pending = true;
    entry.phase = "saving";
    this.state.changed();
    try {
      await this.writeOverSameText(chatId, entry, entry.base.revision);
    } catch (error) {
      if (entry.disposed) return;
      reportDraftFailure(this.state.surface, entry, error, "save");
    } finally {
      this.settled(chatId, entry);
    }
  }

  /**
   * A refused revision says that the saved draft changed, not that it differs. After a failed turn
   * the server gives the question back under a new revision, and this window puts the same question
   * back into the composer: there is nothing to choose between. The saved text is therefore read
   * once, and what the composer holds now is written over it, so that this window owns the draft
   * again.
   */
  private async writeOverSameText(
    chatId: string,
    entry: DraftEntry,
    revision: number,
  ): Promise<void> {
    const refused = durableText(entry);
    try {
      await this.writeComposer(chatId, entry, revision);
    } catch (error) {
      // A send whose outcome is still open may take exactly this text back, so the same words saved
      // by another window stay a choice until then.
      const settled = (): boolean => !entry.disposed && entry.holds.size === 0;
      if (!settled() || failurePhase(error, "save") !== "conflict") throw error;
      const saved = await this.transport.read(chatId);
      if (!settled() || saved.text !== refused) throw error;
      entry.base = saved;
      await this.writeComposer(chatId, entry, saved.revision);
    }
  }

  private refuseOversizedDraft(entry: DraftEntry): void {
    if (entry.behind !== undefined && desktopChatInputSizeCheck(entry.text).withinLimits) {
      // Both texts remain available through the normal conflict choice: the unmerged edit in the
      // composer and the already saved draft at its server revision.
      entry.behind = undefined;
      entry.conflict = true;
      entry.phase = "conflict";
      reportClientDiagnostic("Private draft texts exceed the size limit when combined.", {
        composerActivity: "saved-draft-size-conflict",
      });
    } else {
      entry.phase = "too-large";
      reportClientDiagnostic("Private draft exceeds the size limit.", {
        composerActivity: "draft-size-refused",
      });
    }
    this.state.changed();
  }

  private async writeComposer(chatId: string, entry: DraftEntry, revision: number): Promise<void> {
    const text = durableText(entry);
    const id = entry.composerWriteId;
    const edit = entry.editVersion;
    const retainedChars = retainedComposerChars(entry, text);
    const saved = await this.transport.write(chatId, {
      text,
      expectedRevision: revision,
      ...(id === undefined || entry.text === "" ? {} : { composerWrite: { id, retainedChars } }),
    });
    if (entry.disposed) return;
    const ownsWrite = edit === entry.editVersion && id === entry.composerWriteId;
    const recovered = text === "" && saved.text !== "";
    entry.base = saved;
    // An empty acknowledgement can bring back an earlier failed question. Preserve it alongside
    // anything typed since this write began, using the same join that handles a late draft read.
    if (!ownsWrite && recovered) entry.behind = saved.text;
    if (ownsWrite)
      this.applyComposerWrite(chatId, entry, saved, { recovered, retainedChars, text });
    entry.phase = settledPhase(entry);
  }

  private applyComposerWrite(
    chatId: string,
    entry: DraftEntry,
    saved: ChatDraft,
    {
      recovered,
      retainedChars,
      text,
    }: { readonly recovered: boolean; readonly retainedChars: number; readonly text: string },
  ): void {
    entry.composerWritePending = false;
    if (retainedChars > 0 && saved.text !== text && saved.text === entry.text)
      entry.behind = undefined;
    // The projected response acknowledges the exact write, so it also says which older text is
    // still held. Keep the live send's own text until its terminal outcome is known.
    if (saved.submissionSettled === true && entry.holds.size > 0) {
      entry.behind = saved.text || undefined;
      entry.base = { ...saved, text: durableText(entry) };
      return;
    }
    if (saved.submissionSettled !== true && !recovered) return;
    entry.text = saved.text;
    entry.behind = undefined;
    entry.edited = false;
    entry.composerWriteId = undefined;
    this.state.replaced(chatId);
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
      entry.base === undefined ||
      !acceptsHandoff(entry, previousText)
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
      reportDraftFailure(this.state.surface, entry, error, "save");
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
      entry.arrived = false;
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
      this.adoptRead(chatId, entry, remote);
      entry.conflict = false;
      entry.phase = "unsaved";
    } catch (error) {
      if (entry.disposed) return;
      reportDraftFailure(this.state.surface, entry, error, "read");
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
      const previousText = entry.text;
      if (entry.editVersion === editVersion) {
        entry.text = remote.text;
        entry.behind = undefined;
        entry.edited = false;
        entry.composerWriteId = undefined;
        entry.composerWritePending = false;
        entry.conflict = false;
        entry.phase = "saved";
      } else {
        entry.conflict = true;
        entry.phase = "conflict";
      }
      this.adoptRead(chatId, entry, remote, previousText);
    } catch (error) {
      if (entry.disposed) return;
      reportDraftFailure(this.state.surface, entry, error, "read");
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
    // Another drain (a page that hides flushes while a window closes) may have started its write
    // between the wait and this line. Its outcome decides, not the fact that it is still running.
    if (entry.pending) return this.settleForClose(chatId, entry);
    if (dirty(entry) && entry.phase === "unsaved") {
      const before = writtenFrom(entry);
      await this.save(chatId);
      // The answer did not take these words over; sending them again would never end.
      if (chatId === "" || (dirty(entry) && before === writtenFrom(entry))) return false;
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
