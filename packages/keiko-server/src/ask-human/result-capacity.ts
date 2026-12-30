import type { AskHumanOwnerOptions } from "@oscharko-dev/keiko-ask-human";
import { TOOL_CATALOG_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { askHumanResultRecord } from "@oscharko-dev/keiko-mcp";
import { captureCatalogJson, ToolCatalogError } from "@oscharko-dev/keiko-tool-catalog";

/** Verify exactly the representation the Chat tool dispatcher can return. */
export const canDeliverProductAnswer: NonNullable<AskHumanOwnerOptions["canDeliverAnswer"]> = (
  { surface, requestId, kind },
  answer,
) => {
  if (surface !== "chat") return true;
  const result = askHumanResultRecord({
    status: "answered",
    requestId,
    kind,
    answer,
    authority: "none",
  });
  try {
    captureCatalogJson(result, TOOL_CATALOG_LIMITS.maxResultBytes);
    return true;
  } catch (error) {
    if (error instanceof ToolCatalogError && error.reason === "input-bound") return false;
    throw error;
  }
};
