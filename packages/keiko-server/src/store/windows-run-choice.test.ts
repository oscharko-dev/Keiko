import { expect, it } from "vitest";
import { createInMemoryUiStore } from "./index.js";

it("keeps notice state out of the installation database and exposes no legacy setting", () => {
  const store = createInMemoryUiStore();
  try {
    expect(store).not.toHaveProperty("readWindowsRunChoice");
    expect(store).not.toHaveProperty("updateWindowsRunChoice");
    expect(store).not.toHaveProperty("claimWindowsWorkbenchNotice");
  } finally {
    store.close();
  }
});
