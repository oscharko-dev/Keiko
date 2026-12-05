"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import type { PersonalMemoryProfileEntryWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { MemoryId } from "@oscharko-dev/keiko-contracts";
import { pinMemory, unpinMemory } from "@/lib/memory-api";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { explainMemoryFailure } from "./memory-failure";

interface MemoryProfileProps {
  readonly entries: readonly PersonalMemoryProfileEntryWire[];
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

export function MemoryProfile({ entries, onOpenDetail }: MemoryProfileProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function toggle({ memoryId, pinned }: PersonalMemoryProfileEntryWire): Promise<void> {
    if (busy !== null) return;
    setBusy(memoryId);
    setError(null);
    try {
      await (pinned ? unpinMemory : pinMemory)(memoryId as MemoryId);
    } catch (cause) {
      setError(explainMemoryFailure(cause, "pin", t));
    } finally {
      setBusy(null);
    }
  }
  return (
    <section className="mc-section" aria-label={t("memoria.profileTitle")}>
      <h2 className="lk-section-head">{t("memoria.profileTitle")}</h2>
      <ul className="mc-list">
        {entries.map((entry) => (
          <li key={entry.memoryId} className="mc-row-item">
            <ProfileFact entry={entry} onOpenDetail={onOpenDetail} />
            <button
              type="button"
              className="lk-btn lk-btn-ghost"
              aria-disabled={busy !== null}
              aria-busy={busy === entry.memoryId}
              onClick={() => {
                void toggle(entry);
              }}
            >
              {t(entry.pinned ? "memoria.actions.unpin" : "memoria.actions.pin")}
            </button>
          </li>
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
