"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import Link from "next/link";
import type { PersonalMemoryProfileEntryWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { MemoryId } from "@oscharko-dev/keiko-contracts";
import { pinMemory, unpinMemory } from "@/lib/memory-api";
import { notifyMemoryVaultViewChange } from "@/lib/memory-vault-view-changes";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { helpTarget } from "../../components/desktop/help/helpTarget";
import { explainMemoryFailure, isChangedElsewhere } from "./memory-failure";

interface MemoryProfileProps {
  readonly entries: readonly PersonalMemoryProfileEntryWire[];
  readonly fallbackRef: RefObject<HTMLElement | null>;
  readonly onOpenDetail?: ((id: string) => void) | undefined;
}

function ProfileFact({
  entry,
  onOpenDetail,
}: {
  readonly entry: PersonalMemoryProfileEntryWire;
  readonly onOpenDetail: MemoryProfileProps["onOpenDetail"];
}): ReactNode {
  return onOpenDetail === undefined ? (
    <Link className="mc-row" href={`/memoriaviva/detail?id=${encodeURIComponent(entry.memoryId)}`}>
      {entry.text}
    </Link>
  ) : (
    <button
      type="button"
      className="mc-row mc-row-button"
      onClick={() => onOpenDetail(entry.memoryId)}
    >
      {entry.text}
    </button>
  );
}

interface ProfileFocusRequest {
  readonly entry: PersonalMemoryProfileEntryWire;
  readonly index: number;
}

function useProfileRowFocus(
  entries: MemoryProfileProps["entries"],
  fallbackRef: MemoryProfileProps["fallbackRef"],
): {
  readonly listRef: RefObject<HTMLUListElement | null>;
  readonly pendingFocus: RefObject<ProfileFocusRequest | null>;
} {
  const listRef = useRef<HTMLUListElement>(null);
  const pendingFocus = useRef<ProfileFocusRequest | null>(null);
  useEffect(() => {
    const pending = pendingFocus.current;
    if (pending === null) return;
    const updated = entries.find(({ memoryId }) => memoryId === pending.entry.memoryId);
    if (updated?.pinned === pending.entry.pinned) return;
    pendingFocus.current = null;
    if (updated !== undefined || document.activeElement !== document.body) return;
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>("[data-profile-pin]");
    const next = buttons?.[Math.min(pending.index, buttons.length - 1)];
    (next ?? fallbackRef.current)?.focus();
  }, [entries, fallbackRef]);
  return { listRef, pendingFocus };
}

interface ProfileEntryProps {
  readonly entry: PersonalMemoryProfileEntryWire;
  readonly onOpenDetail: MemoryProfileProps["onOpenDetail"];
  readonly busy: string | null;
  readonly onToggle: (entry: PersonalMemoryProfileEntryWire, control: HTMLButtonElement) => void;
}

function ProfileEntry({ entry, onOpenDetail, busy, onToggle }: ProfileEntryProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { pinned, text, memoryId } = entry;
  return (
    <li className="mc-row-item">
      <ProfileFact entry={entry} onOpenDetail={onOpenDetail} />
      <button
        type="button"
        className="lk-btn lk-btn-ghost"
        data-profile-pin
        {...helpTarget("memoria.actions.pin")}
        aria-label={t(pinned ? "memoria.actions.unpinEntry" : "memoria.actions.pinEntry", {
          entry: text.slice(0, 60),
        })}
        aria-disabled={busy !== null}
        aria-busy={busy === memoryId}
        onClick={(event) => onToggle(entry, event.currentTarget)}
      >
        {t(pinned ? "memoria.actions.unpin" : "memoria.actions.pin")}
      </button>
    </li>
  );
}

function useProfileToggle(
  entries: MemoryProfileProps["entries"],
  pendingFocus: RefObject<ProfileFocusRequest | null>,
): {
  readonly busy: string | null;
  readonly error: string | null;
  readonly toggle: ProfileEntryProps["onToggle"];
} {
  const t = useOptionalWidgetTranslate();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function toggle(
    entry: PersonalMemoryProfileEntryWire,
    control: HTMLButtonElement,
  ): Promise<void> {
    if (busy !== null) return;
    const { memoryId, pinned } = entry;
    if (document.activeElement === control) {
      pendingFocus.current = { entry, index: entries.indexOf(entry) };
    }
    setBusy(memoryId);
    setError(null);
    try {
      await (pinned ? unpinMemory : pinMemory)(memoryId as MemoryId);
    } catch (cause) {
      setError(explainMemoryFailure(cause, "pin", t));
      if (isChangedElsewhere(cause)) {
        notifyMemoryVaultViewChange({ kind: "updated", ids: [memoryId] });
      } else {
        pendingFocus.current = null;
      }
    } finally {
      setBusy(null);
    }
  }
  return { busy, error, toggle: (entry, control): void => void toggle(entry, control) };
}

export function MemoryProfile({
  entries,
  onOpenDetail,
  fallbackRef,
}: MemoryProfileProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { listRef, pendingFocus } = useProfileRowFocus(entries, fallbackRef);
  const { busy, error, toggle } = useProfileToggle(entries, pendingFocus);

  if (entries.length === 0 && error === null) return null;
  return (
    <section className="mc-section" aria-label={t("memoria.profileTitle")}>
      <h2 className="lk-section-head" {...helpTarget("memoria.profileTitle")}>
        {t("memoria.profileTitle")}
      </h2>
      <p className="auto-when">{t("memoria.profileChatBudget")}</p>
      <ul className="mc-list" ref={listRef}>
        {entries.map((entry) => (
          <ProfileEntry
            key={entry.memoryId}
            entry={entry}
            onOpenDetail={onOpenDetail}
            busy={busy}
            onToggle={toggle}
          />
        ))}
      </ul>
      {error !== null && (
        <p role="alert" className="lk-alert">
          {error}
        </p>
      )}
    </section>
  );
}
