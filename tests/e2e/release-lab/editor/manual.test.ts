import { describe, expect, it, vi } from "vitest";
import {
  assertRepositoryDialogBodyFree,
  assertRepositoryDialogSettlement,
  assertRepositorySearchRoot,
  selectChatRepositoryFile,
} from "../../../../scripts/testing/release-lab/editor/manual.mjs";

// The picker journey drives real Playwright locators; this stand-in keeps only the matchers it uses.
vi.mock("@playwright/test", () => {
  const settled = (): Promise<void> => Promise.resolve();
  return {
    expect: (): object => ({ toBeVisible: settled, toHaveText: settled, toHaveCount: settled }),
  };
});

const first = "/lab/Selected repository";
const second = "/lab/Peer repository";
const marker = "marker.txt";

function locator(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const self: Record<string, unknown> = {
    click: (): Promise<void> => Promise.resolve(),
    fill: (): Promise<void> => Promise.resolve(),
    innerText: (): Promise<string> => Promise.resolve("Selected repository"),
    getByRole: (): object => self,
    ...overrides,
  };
  return self;
}

function pickerChat(pickedRoot: string): object {
  const roots = [first, second, first];
  const page = {
    request: {
      patch: (): Promise<object> =>
        Promise.resolve({
          ok: (): boolean => true,
          json: (): Promise<object> =>
            Promise.resolve({ chat: { connectedScopes: [{ root: first }, { root: second }] } }),
        }),
    },
    reload: (): Promise<void> => Promise.resolve(),
    getByRole: (): object => locator(),
    waitForResponse: (): Promise<object> => {
      const root = roots.shift();
      return Promise.resolve({
        ok: (): boolean => true,
        json: (): Promise<object> => Promise.resolve({ results: [{ root, path: marker }] }),
      });
    },
  };
  const token = locator({
    getAttribute: (): Promise<string> => Promise.resolve(`${marker} - ${pickedRoot}`),
  });
  return {
    page,
    chat: { id: "chat" },
    composer: locator(),
    region: locator({ locator: (): object => token }),
  };
}

describe("installed Editor repository picker evidence", () => {
  it("passes only when the picked reference belongs to the chosen repository", async () => {
    await expect(
      selectChatRepositoryFile(pickerChat(first), first, second),
    ).resolves.toBeUndefined();
    await expect(selectChatRepositoryFile(pickerChat(second), first, second)).rejects.toThrow(
      "editor-chat-repository-reference-root",
    );
  });
  it("accepts only the one marker result of the searched root", () => {
    const result = { root: first, path: marker };
    expect(() => {
      assertRepositorySearchRoot({ results: [result] }, first);
    }).not.toThrow();
    for (const results of [
      undefined,
      [],
      [result, result],
      [{ ...result, root: second }],
      [{ ...result, path: "other.txt" }],
    ])
      expect(() => {
        assertRepositorySearchRoot({ results }, first);
      }).toThrow("editor-chat-repository-search-root");
  });
});

const row = {
  correlationId: "correlation",
  operation: "repository-register",
  completeness: "complete",
  loss: "none",
};
const attempted = { ...row, op: "client.git-operation.attempted" };
const settled = { ...row, op: "client.git-operation.settled", outcome: "succeeded" };

describe("installed Editor repository dialog evidence", () => {
  it("requires one complete attempt before one complete settlement of the outcome", () => {
    expect(() => {
      assertRepositoryDialogSettlement([attempted, settled], "correlation", "succeeded");
    }).not.toThrow();
    for (const rows of [
      [],
      [attempted],
      [settled, attempted],
      [attempted, settled, settled],
      [attempted, { ...settled, outcome: "failed" }],
      [{ ...attempted, completeness: "partial" }, settled],
      [attempted, { ...settled, loss: "dropped" }],
    ])
      expect(() => {
        assertRepositoryDialogSettlement(rows, "correlation", "succeeded");
      }).toThrow("repository-dialog-lifecycle");
  });
  it("rejects a repository name on any line of the dialog's correlations", () => {
    const correlations = new Set(["correlation"]);
    const roots = { stale: "/lab/Dismissed repository" };
    const leak = { correlationId: "correlation", op: "http.request.failed", path: roots.stale };
    expect(() => {
      assertRepositoryDialogBodyFree([attempted, settled], correlations, roots);
    }).not.toThrow();
    expect(() => {
      assertRepositoryDialogBodyFree([{ ...leak, correlationId: "other" }], correlations, roots);
    }).not.toThrow();
    expect(() => {
      assertRepositoryDialogBodyFree([attempted, settled, leak], correlations, roots);
    }).toThrow("repository-dialog-path-in-evidence");
  });
});
