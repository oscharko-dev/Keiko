import { describe, expect, it, vi } from "vitest";
import type { ToolConsumerActionIdentity } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import type { CatalogConsumer } from "../tool-catalog/catalogToolPorts.js";
import type { GitHubCatalogContext } from "./chatCatalogRuntime.js";
import { combinedAuthority, type GitHubObservationSource } from "./chatCatalogComposition.js";

const WRITE: ToolConsumerActionIdentity & { readonly risk: "write" } = {
  actionId: "synthetic-action",
  idempotencyKey: "synthetic-key",
  risk: "write",
};

function authority(source: GitHubObservationSource): ReturnType<typeof combinedAuthority> {
  const primary = {
    authorityPort: {
      preview: vi.fn(() => ({ ok: true }) as const),
      admit: vi.fn(() => ({ ok: true, mutationGuard: { check: () => true } }) as const),
    },
  };
  const context: GitHubCatalogContext = {
    authority: "synthetic",
    signal: new AbortController().signal,
  } as never;
  return combinedAuthority<CatalogConsumer>(primary as never, context, source);
}

describe("mixed-source write guard", () => {
  it("offers a write when neither this turn nor retained history holds GitHub content", () => {
    const port = authority({ hasRead: () => false, retainsObservations: () => false });
    expect(port.preview("synthetic", WRITE)).toEqual({ ok: true });
  });

  it("refuses a write when retained history alone holds earlier GitHub content", () => {
    const port = authority({ hasRead: () => false, retainsObservations: () => true });
    expect(port.preview("synthetic", WRITE)).toMatchObject({ ok: false });
    expect(port.admit("synthetic", WRITE)).toMatchObject({ ok: false });
  });

  it("refuses a write after a read in the current round", () => {
    const port = authority({ hasRead: () => true, retainsObservations: () => false });
    expect(port.preview("synthetic", WRITE)).toMatchObject({ ok: false });
  });
});
