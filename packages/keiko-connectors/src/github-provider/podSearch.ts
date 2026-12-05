import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { GitHubReadBinding } from "./provider.js";
import type { GitHubReadOperation } from "./registry.js";
import type { GitHubRepository } from "./repositoryScope.js";
import { githubReadRefusal } from "./refusals.js";
import { fitGitHubResult } from "./resultFit.js";

interface Position {
  readonly index: number;
  readonly page: number;
}

function position(cursor: unknown, fingerprint: string): Position | undefined {
  if (cursor === undefined) return { index: 0, page: 1 };
  if (typeof cursor !== "string") return undefined;
  const match = /^pod-([0-9a-f]{32})-(\d{1,4})-([1-9]\d{0,2})$/u.exec(cursor);
  if (match?.[1] !== fingerprint) return undefined;
  return { index: Number(match[2]), page: Number(match[3]) };
}

// Search is metered separately from ordinary REST reads. Continue large Pods across calls.
const MEMBERS_PER_CALL = 3;

function offerNextPage(data: CatalogJsonObject, searched: number): boolean {
  return (
    searched >= MEMBERS_PER_CALL ||
    data.truncated === true ||
    (Array.isArray(data.items) && data.items.length > 0)
  );
}

function startPosition(args: CatalogJsonObject, fingerprint: string): Position | undefined {
  if (args.repository !== undefined || args.page !== undefined) return undefined;
  const start = position(args.cursor, fingerprint);
  return start !== undefined && start.page <= 100 ? start : undefined;
}

function withCursor(
  result: ManagedMcpToolResult,
  next: Position,
  fingerprint: string,
  maxBytes: number,
): ManagedMcpToolResult {
  const { items, nextPage: _page, ...rest } = result.data;
  if (!Array.isArray(items)) return githubReadRefusal("github-response-unavailable");
  const nextCursor = `pod-${fingerprint}-${String(next.index)}-${String(next.page)}`;
  const fitted = fitGitHubResult(
    { ...rest, truncated: true, nextCursor },
    items as readonly CatalogJsonObject[],
    maxBytes,
  );
  return fitted === undefined
    ? githubReadRefusal("github-response-unavailable", { truncated: true })
    : { data: fitted };
}

/** A page belongs to a single immutable repository. Skip empty repositories and retain a
 * continuation for both later native pages and later members of this exact Pod binding. */
export async function searchGitHubPod(
  binding: GitHubReadBinding,
  operation: GitHubReadOperation,
  args: CatalogJsonObject,
  read: (repository: GitHubRepository, args: CatalogJsonObject) => Promise<ManagedMcpToolResult>,
): Promise<ManagedMcpToolResult> {
  const query = args.query;
  if (typeof query !== "string") return githubReadRefusal("invalid-arguments");
  const fingerprint = sha256Hex(canonicalise({ binding, tool: operation.tool, query })).slice(
    0,
    32,
  );
  const start = startPosition(args, fingerprint);
  if (!start) return githubReadRefusal("invalid-arguments");
  const members = binding.scope.repositories;
  for (let index = start.index; index < members.length; index += 1) {
    const repository = members[index];
    if (!repository) break;
    const page = index === start.index ? start.page : 1;
    const result = await read(repository, { query, page });
    if (result.isError === true) return result;
    const { nextPage } = result.data;
    const next =
      typeof nextPage === "number" ? { index, page: nextPage } : { index: index + 1, page: 1 };
    if (next.index === members.length) return result;
    if (offerNextPage(result.data, index - start.index + 1))
      return withCursor(
        result,
        next,
        fingerprint,
        operation.declaration.descriptor.bounds.maxResultBytes,
      );
  }
  return githubReadRefusal("invalid-arguments");
}
