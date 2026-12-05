import { describe, expect, it, vi, type Mock } from "vitest";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { createGitHubReadProvider } from "./provider.js";
import { createGitHubChatProvider } from "./chatCatalog.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";

const repository = { id: 17, owner: "fixture", name: "selected" };
const binding = {
  accountId: 7,
  endpoints: {
    deployment: "github-com",
    webUrl: "https://github.com",
    restUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
  },
  scope: createGitHubRepositoryScope([repository], 17, 1),
} as const;
const context: ManagedMcpInvocationContext = {
  correlationId: "test",
  invocationId: "test",
  beforeEffect: () => true,
  signal: new AbortController().signal,
};
type TestTool = ManagedMcpTool<ManagedMcpInvocationContext>;
function fixture(): {
  tool: (name: string) => TestTool;
  request: Mock;
  recordWrite: Mock;
  everydayWrite: Mock;
} {
  const request = vi.fn();
  const everydayWrite = vi.fn().mockResolvedValue({ data: { outcome: "completed" } });
  const recordWrite = vi.fn();
  const provider = createGitHubChatProvider(
    createGitHubReadProvider({
      binding: () => binding,
      request,
      activity: { recordRead: vi.fn(), recordWrite },
      maxTextBytes: () => 2048,
      everydayWrite,
    }),
  );
  function tool(name: string): TestTool {
    const found = provider.tools().find((item) => item.name === name);
    if (!found) throw new Error("Missing " + name);
    return found;
  }
  return { tool, everydayWrite, request, recordWrite };
}
describe("GitHub Release 2 catalog dispatch", () => {
  it("binds a confirmed write to its registry operation, immutable repository and original Chat arguments", async () => {
    const f = fixture();
    const args = { operation: "github_create_issue", title: "Synthetic title" };
    await f.tool("github.write").execute(args, context);
    expect(f.everydayWrite).toHaveBeenCalledWith(
      {
        operation: "github.create-issue",
        arguments: { title: args.title },
        binding,
        repository,
        // Fixed wire vector: changing any approved argument changes its digest.
        argumentsDigest: "6c4b8174538020d2143ca14fbe71dd26c0cc00cb98a1f9b6c8053c4280cf9447",
      },
      context,
    );
    expect(f.tool("github.write").risk).toBe("write");
    expect(f.recordWrite).toHaveBeenCalled();
  });

  it.each([
    [
      { operation: "github.create-issue", title: "X", repository: "fixture/other" },
      "repository-outside-scope",
    ],
    [{ operation: "github.create-issue", title: "X", method: "PUT" }, "invalid-arguments"],
    [{ operation: "github.update-issue", number: 3 }, "invalid-arguments"],
    [
      { operation: "github.merge-pull-request", number: 3, head: "0".repeat(40), strategy: "auto" },
      "invalid-arguments",
    ],
    [{ operation: "github.issue", number: 3 }, "unknown-operation"],
  ] as const)("refuses inadmissible writes before invoking the host", async (args, reason) => {
    const f = fixture();
    await expect(f.tool("github.write").execute(args, context)).resolves.toMatchObject({
      isError: true,
      data: { reason },
    });
    expect(f.everydayWrite).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it("keeps every write out of read dispatch", async () => {
    const f = fixture();
    await expect(
      f.tool("github.read").execute({ operation: "github.merge-pull-request", number: 1 }, context),
    ).resolves.toMatchObject({ isError: true });
    expect(f.everydayWrite).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });
});
