/**
 * A person names a number, not a kind: "summarize #151" may name an issue or a pull request. The
 * provider settles it here, so no model has to guess the right operation: a read for one kind that
 * meets a number of the other answers with that other read and says which kind it found.
 */
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";

export const GITHUB_NUMBER_KINDS = ["issue", "pull-request"] as const;

interface OtherKind {
  readonly tool: string;
  readonly numberIs: (typeof GITHUB_NUMBER_KINDS)[number];
  /** Whether a refusal can mean the number is of the other kind. */
  readonly when: (refusal: CatalogJsonObject) => boolean;
}

const ISSUE: OtherKind = {
  tool: "github.issue",
  numberIs: "issue",
  when: ({ reason }) => reason === "github-target-not-found",
};

// GitHub's issue endpoint also answers for a pull request; the issue read refuses that answer and
// says so.
const OTHER_KIND: ReadonlyMap<string, OtherKind> = new Map([
  ["github.review-summary", ISSUE],
  ["github.pull-request", ISSUE],
  [
    "github.issue",
    {
      tool: "github.pull-request",
      numberIs: "pull-request",
      when: ({ numberIs }) => numberIs === "pull-request",
    },
  ],
]);

const SUMMARY_FIELDS = new Set([
  "outcome",
  "repository",
  "items",
  "truncated",
  "hiddenContentCount",
  "nativeRefused",
  "reason",
  "rule",
]);

function only(data: CatalogJsonObject, fields: ReadonlySet<string>): CatalogJsonObject {
  return Object.fromEntries(Object.entries(data).filter(([name]) => fields.has(name)));
}

/**
 * What the read of the other kind says, as the answer to the read that was asked. A second "not
 * found" adds nothing; any other refusal is the real reason the number could not be read.
 */
function answeredAsOther(
  asked: string,
  other: OtherKind,
  first: ManagedMcpToolResult,
  found: ManagedMcpToolResult,
): ManagedMcpToolResult {
  if (found.data.reason === "github-target-not-found") return first;
  // The summary declares a result of its own, so it takes only what it declares of the read.
  const data = asked === "github.review-summary" ? only(found.data, SUMMARY_FIELDS) : found.data;
  return found.isError === true
    ? { isError: true, data: { ...data, operation: asked } }
    : { data: { ...data, operation: asked, numberIs: other.numberIs } };
}

/** Wraps the reads that take one number so that the number's kind never has to be guessed. */
export function withEitherNumberKind<Context extends ManagedMcpInvocationContext>(
  tools: readonly ManagedMcpTool<Context>[],
): readonly ManagedMcpTool<Context>[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return tools.map((tool) => {
    const other = OTHER_KIND.get(tool.name);
    const read = other === undefined ? undefined : byName.get(other.tool);
    if (other === undefined || read === undefined) return tool;
    return Object.freeze({
      ...tool,
      async execute(args: CatalogJsonObject, context: Context): Promise<ManagedMcpToolResult> {
        const first = await tool.execute(args, context);
        const { repository, number } = args;
        if (first.isError !== true || !other.when(first.data) || number === undefined) return first;
        const found = await read.execute(
          { ...(repository === undefined ? {} : { repository }), number },
          context,
        );
        return answeredAsOther(tool.name, other, first, found);
      },
    });
  });
}
