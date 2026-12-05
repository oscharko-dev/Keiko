"use client";

import { reportMemoryWindowAction } from "@/lib/memory-window-diagnostics";

import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";

// MemoriaViva search: the one filter a person needs, a free-text query over what Keiko knows.
//
// GEN-PERF-WIDGET-003 — the query drives a full-list fetch (server-side list assembly plus
// per-item vault decrypt), so the trailing edge is debounced: a burst of keystrokes collapses to a
// single downstream onChange. A pending query is dropped on unmount.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

interface MemorySearchProps {
  readonly query: string;
  readonly onChange: (next: string) => void;
}

export const MEMORY_QUERY_DEBOUNCE_MS = 250;

export function MemorySearch({ query, onChange }: MemorySearchProps): ReactNode {
  const t = useTranslate();
  // Local, immediate text state so typing stays responsive while the downstream onChange (which
  // triggers the fetch) is debounced.
  const [draft, setDraft] = useState(query);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const handleChange = useCallback(
    (value: string): void => {
      setDraft(value);
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        reportMemoryWindowAction("search changed");
        onChangeRef.current(value);
      }, MEMORY_QUERY_DEBOUNCE_MS);
    },
    [clearTimer],
  );

  useEffect(() => clearTimer, [clearTimer]);

  return (
    <section className="mc-filters" aria-label={t("memoria.filters")}>
      <label className="mc-filter-search">
        <span className="mc-filter-label">{t("memoria.search")}</span>
        <input
          type="search"
          value={draft}
          placeholder={t("memoria.searchPlaceholder")}
          onChange={(event) => {
            handleChange(event.currentTarget.value);
          }}
        />
      </label>
    </section>
  );
}
