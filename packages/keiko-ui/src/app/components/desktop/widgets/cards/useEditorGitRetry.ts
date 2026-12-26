import { useCallback, useEffect, useRef, useState } from "react";
import { isGitReadTimeout } from "@/lib/http";
import {
  beginGitReadRetry,
  settleGitReadRetry,
  type GitReadRetryReport,
} from "./git-client/git-client-operation-diagnostics";

type EditorGitReadOperation = "status-read" | "diff-read" | "blame-read";
type GitReadAnswer = NonNullable<Parameters<typeof settleGitReadRetry>[1]> & {
  readonly available: boolean;
};
type GitRead<T> = (correlationId?: string) => Promise<T>;

interface EditorGitRead<T> {
  readonly operation: EditorGitReadOperation;
  readonly signal: AbortSignal | undefined;
  readonly request: GitRead<T>;
  readonly answer: (result: T) => GitReadAnswer;
  /** Repeats the read after a deadline. A read without one never offers Retry. */
  readonly retry: (() => void) | undefined;
  /** False once the reader shows something else, so its deadline no longer concerns the person. */
  readonly isCurrent?: (() => boolean) | undefined;
}

interface EditorGitRetry {
  readonly read: <T>(read: EditorGitRead<T>) => Promise<T>;
  /** Present while a read waits for its Retry and while that Retry runs. */
  readonly retry: (() => void) | undefined;
  readonly busy: boolean;
}

async function readRetriedGit<T>(
  report: GitReadRetryReport,
  signal: AbortSignal | undefined,
  request: GitRead<T>,
  answer: (result: T) => GitReadAnswer,
): Promise<T> {
  const wasAborted = (): boolean => signal?.aborted === true;
  const supersede = (): void => {
    report.superseded();
  };
  if (wasAborted()) supersede();
  else signal?.addEventListener("abort", supersede, { once: true });
  try {
    const result = await request(report.correlationId);
    if (!wasAborted()) settleGitReadRetry(report, answer(result));
    return result;
  } catch (error: unknown) {
    if (!wasAborted()) report.failed(error);
    throw error;
  } finally {
    signal?.removeEventListener("abort", supersede);
  }
}

type PendingRetries = ReadonlyMap<EditorGitReadOperation, () => void>;
type RunningRetries = ReadonlySet<EditorGitReadOperation>;

const NO_RETRIES: PendingRetries = new Map();
const NONE_RUNNING: RunningRetries = new Set();

// The status belongs to the folder and is not read again for another file, so it keeps its notice.
function statusOf(current: PendingRetries): PendingRetries {
  return new Map([...current].filter(([operation]) => operation === "status-read"));
}

function runningStatusOf(current: RunningRetries): RunningRetries {
  return new Set([...current].filter((operation) => operation === "status-read"));
}

function withoutPending(
  current: PendingRetries,
  operation: EditorGitReadOperation,
): PendingRetries {
  if (!current.has(operation)) return current;
  return new Map([...current].filter(([candidate]) => candidate !== operation));
}

function withoutOperation(
  current: RunningRetries,
  operation: EditorGitReadOperation,
): RunningRetries {
  if (!current.has(operation)) return current;
  return new Set([...current].filter((candidate) => candidate !== operation));
}

interface EditorGitDeadlines {
  readonly pending: PendingRetries;
  readonly running: RunningRetries;
  /** Takes over the operation for one read and returns how to record that read's end. */
  readonly begin: (
    read: Omit<EditorGitRead<never>, "request" | "answer">,
  ) => (end: unknown) => void;
  readonly start: (operations: readonly EditorGitReadOperation[]) => void;
}

// A notice, waiting or running, lasts until the newest read of its operation ends, so a refresh
// that replaces the read keeps the notice and its focus. A dismissed read takes its notice along.
function useEditorGitDeadlines(
  root: string | undefined,
  file: string | undefined,
): EditorGitDeadlines {
  const [pending, setPending] = useState(NO_RETRIES);
  const [running, setRunning] = useState(NONE_RUNNING);
  const newest = useRef(new Map<EditorGitReadOperation, symbol>());
  useEffect(
    () => (): void => {
      setPending(statusOf);
      setRunning(runningStatusOf);
    },
    [file],
  );
  useEffect(
    () => (): void => {
      setPending(NO_RETRIES);
      setRunning(NONE_RUNNING);
    },
    [root],
  );

  const begin = useCallback<EditorGitDeadlines["begin"]>(
    ({ operation, signal, retry, isCurrent }) => {
      const turn = Symbol(operation);
      newest.current.set(operation, turn);
      const finish = (): void => {
        if (newest.current.get(operation) !== turn) return;
        setPending((current) => withoutPending(current, operation));
        setRunning((current) => withoutOperation(current, operation));
      };
      // A replacement read starts in the same task as the abort and then owns the notice.
      const retire = (): void => queueMicrotask(finish);
      if (signal?.aborted === true) retire();
      else signal?.addEventListener("abort", retire, { once: true });
      return (end): void => {
        if (signal?.aborted === true) return;
        finish();
        if (signal === undefined || retry === undefined || isCurrent?.() === false) return;
        if (isGitReadTimeout(end)) {
          setPending((current) => new Map(current).set(operation, retry));
        }
      };
    },
    [],
  );
  const start = useCallback<EditorGitDeadlines["start"]>((operations) => {
    setPending(NO_RETRIES);
    setRunning(new Set(operations));
  }, []);
  return { pending, running, begin, start };
}

// Status and the gutter can share one refresh, while blame only reruns the annotation the person
// already requested.
export function useEditorGitRetry(
  root: string | undefined,
  file: string | undefined,
): EditorGitRetry {
  const { pending, running, begin, start } = useEditorGitDeadlines(root, file);
  const reports = useRef(new Map<EditorGitReadOperation, GitReadRetryReport>());
  useEffect(() => {
    const queued = reports.current;
    return (): void => {
      for (const report of queued.values()) report.superseded();
      queued.clear();
    };
  }, [root, file]);

  const read = useCallback<EditorGitRetry["read"]>(
    async ({ operation, signal, request, answer, retry, isCurrent }) => {
      const end = begin({ operation, signal, retry, isCurrent });
      const report = reports.current.get(operation);
      reports.current.delete(operation);
      try {
        const result = await (report === undefined
          ? request()
          : readRetriedGit(report, signal, request, answer));
        end(answer(result));
        return result;
      } catch (error: unknown) {
        end(error);
        throw error;
      }
    },
    [begin],
  );

  const retry = (): void => {
    if (running.size > 0) return;
    const operations = [...pending.keys()];
    start(operations);
    for (const operation of operations) {
      reports.current.get(operation)?.superseded();
      reports.current.set(operation, beginGitReadRetry(operation));
    }
    for (const run of new Set(pending.values())) run();
  };
  const busy = running.size > 0;
  return { read, retry: busy || pending.size > 0 ? retry : undefined, busy };
}
