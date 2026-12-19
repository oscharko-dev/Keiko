import { describe, expect, it } from "vitest";
import { failureCause } from "./failure-cause";

describe("failureCause", () => {
  it("names the search model for the indexer's model codes only", () => {
    expect(failureCause("EMBEDDING_GATEWAY_UNAVAILABLE")).toBe("search-model");
    expect(failureCause("EMBEDDING_ADAPTER_FAILED")).toBe("search-model");
    expect(failureCause("READ_FAILED")).toBe("document");
    expect(failureCause("")).toBe("document");
    expect(failureCause(undefined)).toBe("document");
  });
});
