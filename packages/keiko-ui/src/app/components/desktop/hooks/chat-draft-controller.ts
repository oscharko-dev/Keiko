import type { PrivateDraftSurface } from "@/lib/chat-draft-api";
import type { CodingWorkbenchHandoffResolution } from "@oscharko-dev/keiko-contracts/bff-wire";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { dirty, newEntry, type DraftEntry, type DraftPhase } from "./chat-draft-state";
import type { ChatDraftActions } from "./chat-draft-runtime";
export type { DraftPhase } from "./chat-draft-state";

const DRAFT_FAILURE_PHASES: ReadonlySet<DraftPhase> = new Set([
  "failed",
  "unavailable",
  "load-failed",
]);

/** Immediate per-window editing state; private persistence loads on first use. */
export class ChatDraftController {
  private readonly entries = new Map<string, DraftEntry>();
  private actions: Promise<ChatDraftActions> | undefined;
  constructor(
    private readonly changed: () => void,
    private readonly replaced: (key: string) => void = () => {},
    private readonly surface: PrivateDraftSurface = "chat",
  ) {}
  entry(chatId: string): DraftEntry {
    let entry = this.entries.get(chatId);
    if (entry === undefined) {
      entry = newEntry();
      this.entries.set(chatId, entry);
    }
    return entry;
  }

  setText(chatId: string, text: string, replacesSubmitted = false): void {
    this.noteText(chatId, text, replacesSubmitted);
    const entry = this.entry(chatId);
    if (!entry.unannounced) return;
    entry.unannounced = false;
    this.changed();
  }

  /**
   * Records typing at once, without drawing the window again. An editor that hands over its text in
   * frames calls this for every edit, so no saved draft that arrives between two frames can take the
   * place of what the person just typed.
   */
  noteText(chatId: string, text: string, replacesSubmitted = false): void {
    const entry = this.entry(chatId);
    if (entry.text === text && (!replacesSubmitted || text === "")) return;
    entry.text = text;
    entry.arrived = false;
    entry.edited = true;
    entry.editVersion += 1;
    this.noteComposerWrite(entry, replacesSubmitted);
    if (!DRAFT_FAILURE_PHASES.has(entry.phase))
      entry.phase = entry.conflict ? "conflict" : "unsaved";
    entry.unannounced = true;
    if (entry.phase === "unsaved") this.schedule(chatId, entry);
  }

  private noteComposerWrite(entry: DraftEntry, replacesSubmitted: boolean): void {
    if (this.surface !== "chat") return;
    entry.composerWriteId = crypto.randomUUID();
    entry.composerWritePending =
      entry.text !== "" && (replacesSubmitted || entry.composerWritePending === true);
  }

  /** A send took the shown text: until the release, no saved draft joins it (see `behind`). */
  holdJoin(chatId: string, holder: string | number): void {
    this.entry(chatId).holds.add(holder);
  }

  /** The holder, or without one every holder, can no longer take the text back. */
  releaseJoin(chatId: string, holder?: string | number): void {
    const entry = this.entries.get(chatId);
    if (entry === undefined) return;
    if (holder === undefined) entry.holds.clear();
    else entry.holds.delete(holder);
    if (entry.behind !== undefined && entry.phase === "unsaved") this.schedule(chatId, entry);
  }

  private schedule(chatId: string, entry: DraftEntry): void {
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.save(chatId);
    }, 300);
  }

  private loadActions(): Promise<ChatDraftActions> {
    this.actions ??= import("./chat-draft-runtime").then(
      ({ ChatDraftActions }) =>
        new ChatDraftActions({
          entries: this.entries,
          entry: (chatId): DraftEntry => this.entry(chatId),
          changed: this.changed,
          replaced: (chatId): void => {
            this.entry(chatId).arrived = true;
            this.replaced(chatId);
          },
          schedule: (chatId, entry): void => this.schedule(chatId, entry),
          hasUnsaved: (): boolean => this.hasUnsaved(),
          surface: this.surface,
        }),
    );
    return this.actions;
  }

  private async run<T>(
    operation: (actions: ChatDraftActions) => Promise<T>,
    fallback: T,
  ): Promise<T> {
    try {
      return await operation(await this.loadActions());
    } catch {
      this.actions = undefined;
      for (const entry of this.entries.values()) {
        entry.phase = dirty(entry) ? "failed" : "load-failed";
      }
      this.changed();
      reportClientDiagnostic("Private chat draft runtime could not be loaded.", {
        errorKind: "unavailable",
      });
      return fallback;
    }
  }

  private forEntry(
    chatId: string,
    operation: (actions: ChatDraftActions) => Promise<void>,
  ): Promise<void> {
    const entry = this.entry(chatId);
    return this.run(async (actions) => {
      if (!entry.disposed && this.entries.get(chatId) === entry) await operation(actions);
    }, undefined);
  }

  refresh(chatId: string): Promise<void> {
    return this.forEntry(chatId, (actions) => actions.refresh(chatId));
  }
  save(chatId: string): Promise<void> {
    return this.forEntry(chatId, (actions) => actions.save(chatId));
  }
  keepLocal(chatId: string): Promise<void> {
    return this.forEntry(chatId, (actions) => actions.keepLocal(chatId));
  }
  restoreSaved(chatId: string): Promise<void> {
    const editVersion = this.entry(chatId).editVersion;
    return this.forEntry(chatId, (actions) => actions.restoreSaved(chatId, editVersion));
  }
  commitHandoff(
    key: string,
    previousText: string,
    text: string,
    handoff: CodingWorkbenchHandoffResolution,
  ): Promise<boolean> {
    return this.run((actions) => actions.commitHandoff(key, previousText, text, handoff), false);
  }

  prepareClose(): Promise<boolean> {
    if (!this.hasUnsaved()) return Promise.resolve(true);
    return this.run((actions) => actions.prepareClose(), false);
  }

  /** Release local state after confirmed deletion or explicit dismissal of a detached edit. */
  forget(chatId: string): void {
    const entry = this.entries.get(chatId);
    if (entry === undefined) return;
    entry.disposed = true;
    entry.pending = false;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    for (const resolve of entry.idleWaiters.splice(0)) resolve();
    this.entries.delete(chatId);
    this.changed();
  }

  hasUnsaved(): boolean {
    return this.firstUnsavedKey() !== undefined;
  }

  private requiresAcknowledgement(entry: DraftEntry): boolean {
    // Reverting to the observed base while a different write is pending still owes a second CAS.
    return (
      dirty(entry) ||
      entry.phase === "saving" ||
      (this.surface === "git-commit" && entry.pending && entry.edited)
    );
  }

  firstUnsavedKey(matches: (key: string) => boolean = () => true): string | undefined {
    return [...this.entries].find(
      ([key, entry]) => matches(key) && this.requiresAcknowledgement(entry),
    )?.[0];
  }

  flush(): void {
    for (const [chatId, entry] of this.entries) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.timer = undefined;
      void this.save(chatId);
    }
  }
}
