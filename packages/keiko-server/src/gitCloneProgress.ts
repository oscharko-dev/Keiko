// Projects git's `clone --progress` output to body-free facts: a closed phase and a percentage.
// The text itself (URLs, paths, remote messages) is never kept or forwarded.

export type CloneProgressPhase = "preparing" | "receiving" | "resolving" | "checkout";

export interface CloneProgress {
  readonly phase: CloneProgressPhase;
  readonly percent: number;
}

const PHASE_BY_LABEL: Readonly<Record<string, CloneProgressPhase>> = {
  "Enumerating objects": "preparing",
  "Counting objects": "preparing",
  "Compressing objects": "preparing",
  "Receiving objects": "receiving",
  "Resolving deltas": "resolving",
  "Updating files": "checkout",
  "Checking out files": "checkout",
};

const PROGRESS_LINE =
  /^(?:remote: )?(Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files|Checking out files):\s+(\d{1,3})%/u;
// An unterminated tail is kept only up to the longest progress line git writes.
const MAX_PENDING_CHARS = 512;

/** The progress one terminated git output segment reports, or undefined for any other text. */
export function parseCloneProgress(segment: string): CloneProgress | undefined {
  const match = PROGRESS_LINE.exec(segment);
  const label = match?.[1];
  const phase = label === undefined ? undefined : PHASE_BY_LABEL[label];
  if (phase === undefined || match?.[2] === undefined) return undefined;
  return { phase, percent: Math.min(100, Number.parseInt(match[2], 10)) };
}

/**
 * Accepts git's output chunks (progress updates end in a carriage return) and reports each change
 * of phase or percentage once.
 */
export function createCloneProgressReader(
  report: (progress: CloneProgress) => void,
): (chunk: string) => void {
  let pending = "";
  let last: CloneProgress | undefined;
  return (chunk): void => {
    const segments = (pending + chunk).split(/[\r\n]/u);
    pending = (segments.pop() ?? "").slice(-MAX_PENDING_CHARS);
    for (const segment of segments) {
      const progress = parseCloneProgress(segment);
      if (progress === undefined) continue;
      if (last?.phase === progress.phase && last.percent === progress.percent) continue;
      last = progress;
      report(progress);
    }
  };
}
