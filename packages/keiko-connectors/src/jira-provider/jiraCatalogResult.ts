import type {
  CatalogJsonObject,
  ToolResultPage,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";

interface JiraCatalogResult {
  readonly data: CatalogJsonObject;
  readonly page: ToolResultPage;
  readonly resultCount: number;
}

/** One result projection shared by Chat and retained Coding Jira observations. */
export function jiraCatalogResult(data: CatalogJsonObject): JiraCatalogResult {
  const truncated = typeof data.nextStartAt === "number" || typeof data.nextCursor === "string";
  return {
    data,
    page: { truncated, reason: truncated ? "result-cap" : "none", cursor: null },
    resultCount: Array.isArray(data.items) ? data.items.length : 0,
  };
}
