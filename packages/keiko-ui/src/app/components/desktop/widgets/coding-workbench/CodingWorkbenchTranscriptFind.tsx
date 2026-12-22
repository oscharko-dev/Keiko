"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchTranscriptFind.module.css";

const CloseIcon = Icons.close;

export const TranscriptQuery = createContext("");

interface ListMatches {
  readonly query: string;
  readonly count: number;
}

type ReportMatches = (list: string, matches: ListMatches | null) => void;

const TranscriptMatchReport = createContext<ReportMatches>(() => undefined);
const NoTranscriptMatches = createContext(false);

/**
 * One search over everything the conversation shows. Saved messages and the live run are two lists,
 * and only both together can say that nothing matches: each reports its count here, and the search
 * field says it once.
 */
export function TranscriptSearch({
  search,
  children,
}: {
  readonly search: string;
  readonly children: ReactNode;
}): ReactNode {
  const query = search.trim().toLocaleLowerCase();
  const [lists, setLists] = useState<ReadonlyMap<string, ListMatches>>(() => new Map());
  const report = useCallback<ReportMatches>(
    (list, matches) =>
      setLists((current) => {
        const next = new Map(current);
        if (matches === null) next.delete(list);
        else next.set(list, matches);
        return next;
      }),
    [],
  );
  // A list still working on an earlier query has not answered this one yet.
  const nothing = useMemo(
    () =>
      query !== "" && [...lists.values()].every((list) => list.query === query && list.count === 0),
    [lists, query],
  );
  return (
    <TranscriptQuery.Provider value={query}>
      <TranscriptMatchReport.Provider value={report}>
        <NoTranscriptMatches.Provider value={nothing}>{children}</NoTranscriptMatches.Provider>
      </TranscriptMatchReport.Provider>
    </TranscriptQuery.Provider>
  );
}

/** Reports how many messages of one list match; a list that is not searched reports nothing. */
export function useTranscriptMatches(query: string, count: number): void {
  const report = useContext(TranscriptMatchReport);
  const list = useId();
  useEffect(() => {
    if (query === "") return undefined;
    report(list, { query, count });
    return (): void => report(list, null);
  }, [report, list, query, count]);
}

export function matchesTranscript(text: string, query: string): boolean {
  return text.toLocaleLowerCase().includes(query);
}

export function TranscriptFind({
  input,
  value,
  onChange,
  onClose,
}: {
  readonly input: RefObject<HTMLInputElement | null>;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onClose: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const title = t("codingWorkbench.find.label");
  const nothing = useContext(NoTranscriptMatches);
  useEffect(() => input.current?.focus(), [input]);
  return (
    <div role="search" aria-label={title} className={styles.cmpFind}>
      <input
        ref={input}
        type="search"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
        className={styles.cmpFindInput}
        aria-label={title}
        placeholder={title}
      />
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={t("codingWorkbench.find.close")}
        onClick={onClose}
      >
        <CloseIcon size={16} aria-hidden="true" />
      </Button>
      <p>
        <output>{nothing ? `${t("codingWorkbench.find.noMatches")} ` : ""}</output>
        {t("codingWorkbench.find.scope")}
      </p>
    </div>
  );
}
