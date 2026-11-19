import { describe, expect, it } from "vitest";
import { createInMemoryUiStore } from "./index.js";

// #4214: the person's own memory switch is a singleton in the UI store, like the autonomy policy.
describe("memory person setting store", () => {
  it("reads as absent until a person decided, then keeps the last decision", () => {
    const store = createInMemoryUiStore();
    expect(store.readMemoryPersonSetting()).toBeUndefined();

    store.writeMemoryPersonSetting(false);
    expect(store.readMemoryPersonSetting()).toEqual({ enabled: false });

    store.writeMemoryPersonSetting(true);
    expect(store.readMemoryPersonSetting()).toEqual({ enabled: true });
    store.close();
  });

  it("keeps a single row however often the person changes their mind", () => {
    const store = createInMemoryUiStore();
    store.writeMemoryPersonSetting(false);
    store.writeMemoryPersonSetting(false);
    store.writeMemoryPersonSetting(true);
    store.writeMemoryPersonSetting(false);
    expect(store.readMemoryPersonSetting()).toEqual({ enabled: false });
    store.close();
  });
});
