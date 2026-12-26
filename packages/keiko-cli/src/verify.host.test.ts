import { describe, expect, it, vi } from "vitest";

import { NODE_VERIFY_HOST } from "./verify.js";

const releaseWindowsProgramProbes = vi.hoisted(() => vi.fn());
vi.mock("@oscharko-dev/keiko-server", () => ({ releaseWindowsProgramProbes }));

describe("the verify command's own host", () => {
  it("releases the server's waiting start checks", async () => {
    await NODE_VERIFY_HOST.releaseStartChecks();
    expect(releaseWindowsProgramProbes).toHaveBeenCalledOnce();
  });
});
