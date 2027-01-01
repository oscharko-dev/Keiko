import { expect, it, vi } from "vitest";
import { openNodeUiDatabase } from "../store/db.js";
import type { CatalogHandlerResult } from "../tool-catalog/catalogToolPorts.js";
import { catalogToolFixture } from "../tool-catalog/__fixtures__/catalogToolFixture.js";
import { bindWithAskHuman } from "./chat-supplement.js";
import { createProductAskHuman } from "./product.js";
import { createUiAskHumanStore } from "./store.js";

it("passes the actual catalog execution deadline to a primary tool beside Ask Human", async () => {
  const fixture = catalogToolFixture(250);
  const db = openNodeUiDatabase(":memory:");
  const product = createProductAskHuman({
    store: createUiAskHumanStore(db),
    log: fixture.primary,
    secrets: () => [],
  });
  const observed = vi.fn();
  const binder = bindWithAskHuman(
    {
      ...fixture.input,
      handlerBindings: [
        {
          ...fixture.handler,
          execute: (args, context): Promise<CatalogHandlerResult> => {
            observed(context.mutationGuard.executionBudget?.deadlineAtMs);
            return fixture.handler.execute(args, context);
          },
        },
      ],
    },
    fixture.options,
    { product, chatId: "fixture-chat", current: () => true },
  );
  try {
    const offer = binder.offer();
    const primary = offer.toolRefs.find(
      (ref) => ref.canonicalId === fixture.handler.toolRef.canonicalId,
    );
    if (primary === undefined) throw new Error("Expected the primary tool.");
    const settled = await binder.dispatch(
      {
        kind: "bound",
        toolRef: primary,
        projectionDigest: offer.binding.projectionDigest,
        offerId: offer.offerId,
        arguments: { path: "fixture.ts" },
      },
      { actionId: "fixture-primary-deadline", idempotencyKey: "fixture-primary-deadline" },
    );
    expect(settled).toMatchObject({ kind: "settled", result: { status: "completed" } });
    expect(observed).toHaveBeenCalledExactlyOnceWith(fixture.now() + 250);
  } finally {
    fixture.options.invocationRegistry.dispose();
    db.close();
  }
});
