"use client";

import { reportMemoryWindowAction } from "@/lib/memory-window-diagnostics";

// MemoriaViva, the one plain place where a person sees what Keiko knows, corrects it and deletes it
// (#4214). Three views: the list, one entry, and the Journal of recent learning.

import { useCallback, useEffect, useState, type ReactNode } from "react";
import type {
  deleteMemory,
  fetchMemories,
  fetchRecentCaptures,
  forgetMemory,
} from "@/lib/memory-api";

import { MemoryDetail } from "./MemoryDetail";
import { MemoryEnablementControl } from "./MemoryEnablementControl";
import { MemoryListContent } from "./MemoryList";
import { MemoryJournal } from "./MemoryJournal";

type MemoriaVivaWindowView =
  | { readonly kind: "list" }
  | { readonly kind: "detail"; readonly id: string }
  | { readonly kind: "journal" };

interface MemoriaVivaWindowProps {
  readonly fetchMemoriesImpl?: typeof fetchMemories;
  readonly fetchRecentCapturesImpl?: typeof fetchRecentCaptures;
  readonly forgetMemoryImpl?: typeof forgetMemory;
  readonly deleteMemoryImpl?: typeof deleteMemory;
}

export function MemoriaVivaWindow({
  fetchMemoriesImpl,
  fetchRecentCapturesImpl,
  forgetMemoryImpl,
  deleteMemoryImpl,
}: MemoriaVivaWindowProps = {}): ReactNode {
  const [view, setView] = useState<MemoriaVivaWindowView>({ kind: "list" });
  const [query, setQuery] = useState("");

  useEffect(() => {
    reportMemoryWindowAction("window opened");
  }, []);
  const openList = useCallback((): void => {
    setView({ kind: "list" });
  }, []);
  const openDetail = useCallback((id: string): void => {
    reportMemoryWindowAction("entry opened");
    setView({ kind: "detail", id });
  }, []);
  const openJournal = useCallback((): void => {
    reportMemoryWindowAction("journal opened");
    setView({ kind: "journal" });
  }, []);

  return (
    <div className="memoria-window">
      {view.kind === "list" ? (
        <MemoryListContent
          query={query}
          onQueryChange={setQuery}
          onOpenDetail={openDetail}
          onOpenJournal={openJournal}
          showWorkspaceBackLink={false}
          memoryControl={<MemoryEnablementControl />}
          fetchMemoriesImpl={fetchMemoriesImpl}
          deleteMemoryImpl={deleteMemoryImpl}
        />
      ) : null}
      {view.kind === "detail" ? <MemoryDetail id={view.id} onBack={openList} /> : null}
      {view.kind === "journal" ? (
        <MemoryJournal
          onBack={openList}
          fetchRecentCapturesImpl={fetchRecentCapturesImpl}
          forgetMemoryImpl={forgetMemoryImpl}
        />
      ) : null}
    </div>
  );
}
