import type { CatalogConsumer, CatalogToolApprovalPort } from "./catalogToolPorts.js";

/** A read-only supplement never enters the primary consumer's approval path. */
export function primaryCatalogApproval<
  Primary extends CatalogConsumer,
  Combined extends CatalogConsumer & Pick<Primary, "context">,
>(
  approval: CatalogToolApprovalPort<Primary>,
  primaryAction: (action: Primary["action"] | Combined["action"]) => action is Primary["action"],
): CatalogToolApprovalPort<Combined> {
  return {
    available: (action, context) => primaryAction(action) && approval.available(action, context),
    request: (action, context) =>
      primaryAction(action) ? approval.request(action, context) : Promise.resolve(undefined),
    preflight: (action, context) =>
      (primaryAction(action) ? approval.preflight?.(action, context) : undefined) ??
      Promise.resolve(),
  };
}
