// Shared deterministic comparators (epic #2719 W4, issue #2723). Dozens of call sites across the
// monorepo sorted string keys with a locally re-declared `a < b ? -1 : a > b ? 1 : 0` — one
// canonical, fully-tested implementation here instead of re-deriving it at every call site.
// Deliberately plain code-unit comparison, not `String#localeCompare`: locale-aware comparison
// reorders digit-bearing keys (e.g. "b1"/"b10"/"b2") and would silently change the sort order of
// every caller that depends on this exact, locale-independent order.
// Leaf-package rule (ADR-0019): no @oscharko-dev/keiko-* imports; pure functions only.

export function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Issue keys order by project (code-unit order), then numerically, so `REQ-2` precedes `REQ-10`.
 * A key without a numeric suffix orders by its whole text before any numbered key of that text.
 */
export function compareIssueKeys(left: string, right: string): number {
  const split = (key: string): readonly [string, number] => {
    const at = key.lastIndexOf("-");
    const number = Number(key.slice(at + 1));
    return at < 0 || !Number.isFinite(number) ? [key, 0] : [key.slice(0, at), number];
  };
  const [leftProject, leftNumber] = split(left);
  const [rightProject, rightNumber] = split(right);
  return leftProject === rightProject
    ? leftNumber - rightNumber
    : compareStrings(leftProject, rightProject);
}

interface EvidenceLines {
  readonly startLine: number;
  readonly endLine: number;
}

interface EvidencePlace {
  readonly scopePath: string;
  readonly lineRange?: EvidenceLines | undefined;
  readonly symbol?: string | undefined;
}

/** Where a passage stands, plus the id that only separates passages nothing else tells apart. */
export interface EvidencePosition {
  readonly scopePath: string;
  readonly lineRange?: EvidenceLines | undefined;
  readonly provenance?:
    | { readonly kind: string; readonly tool: string; readonly queryFingerprint?: string }
    | undefined;
  readonly edge?:
    | {
        readonly kind: string;
        readonly source: EvidencePlace;
        readonly target: EvidencePlace;
        readonly label?: string | undefined;
        readonly confidence?: string | undefined;
      }
    | undefined;
  readonly stableId: string;
}

function placeKey({ scopePath, symbol, lineRange }: EvidencePlace): readonly unknown[] {
  return [scopePath, symbol, lineRange?.startLine, lineRange?.endLine];
}

// Holds every part of its identity that an atom carries, except the chat, so that only true copies
// reach the id.
function originKey({ provenance, edge }: EvidencePosition): string {
  return JSON.stringify([
    provenance === undefined ? [] : [provenance.kind, provenance.tool, provenance.queryFingerprint],
    edge === undefined
      ? []
      : [edge.kind, placeKey(edge.source), placeKey(edge.target), edge.label, edge.confidence],
  ]);
}

/**
 * Orders equally good passages by path, lines and origin. The stable id carries the chat and the
 * moment its folder was connected, so ordering ties by it gave the same question over the same files
 * other passages in every new chat. It decides only between passages this order cannot tell apart.
 */
export function compareEvidencePosition(left: EvidencePosition, right: EvidencePosition): number {
  const leftLines = left.lineRange ?? { startLine: 0, endLine: 0 };
  const rightLines = right.lineRange ?? { startLine: 0, endLine: 0 };
  return (
    compareStrings(left.scopePath, right.scopePath) ||
    leftLines.startLine - rightLines.startLine ||
    leftLines.endLine - rightLines.endLine ||
    compareStrings(originKey(left), originKey(right)) ||
    compareStrings(left.stableId, right.stableId)
  );
}
