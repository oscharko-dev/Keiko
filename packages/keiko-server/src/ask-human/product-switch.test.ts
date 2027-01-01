import { afterEach, expect, it, vi } from "vitest";

const contract = "@oscharko-dev/keiko-contracts/runtime/ask-human";

afterEach(() => {
  vi.doUnmock("@oscharko-dev/keiko-contracts/runtime/ask-human");
});

it.each([false, true])(
  "exposes the product persistence port only with the switch at %s",
  async (enabled) => {
    vi.resetModules();
    vi.doMock(contract, async (load) => ({
      ...(await load<typeof import("@oscharko-dev/keiko-contracts/runtime/ask-human")>()),
      ASK_HUMAN_PRODUCT_ENABLED: enabled,
    }));
    const { createInMemoryUiStore } = await import("../store/db.js");
    const store = createInMemoryUiStore();
    try {
      expect(store.askHuman !== undefined).toBe(enabled);
    } finally {
      store.close();
    }
  },
);
