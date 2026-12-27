import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The gate `check:grounded-retrieval-quality` must judge retrieval, not the host: on Windows the
// product asks its file system for `\eval-repository\src\…`, and a corpus that answered only `/`
// paths reported every document as unavailable. This runs the same eval under Windows path rules on
// any host. It simulates the path rules only; it is no run on Windows.
vi.mock("node:path", async (importOriginal) => {
  const path = await importOriginal<typeof import("node:path")>();
  return { ...path.win32, default: path.win32 };
});

import {
  evaluateGroundedRetrievalBudget,
  openGroundedRetrievalEvalStores,
  runGroundedRetrievalQualityEval,
} from "./grounded-retrieval-eval.js";

describe("grounded retrieval eval under Windows path rules", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  let stores: ReturnType<typeof openGroundedRetrievalEvalStores>;

  beforeEach(() => {
    // The stores load the host's native code, so they open before the platform is switched.
    stores = openGroundedRetrievalEvalStores();
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  });

  afterEach(() => {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  });

  it.each(["baseline", "reranker-off"] as const)("clears the floors (%s)", async (mode) => {
    const scorecard = await runGroundedRetrievalQualityEval(mode, stores);

    expect(scorecard.failedCases).toEqual([]);
    expect(evaluateGroundedRetrievalBudget(scorecard)).toEqual({ ok: true, failures: [] });
  });
});
