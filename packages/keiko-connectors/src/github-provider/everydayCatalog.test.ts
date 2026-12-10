import { describe, expect, it, vi, type Mock } from "vitest";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { GitHubEverydayWriteInput } from "./writeDispatcher.js";
import { createGitHubReadProvider, type GitHubReadProviderOptions } from "./provider.js";
import { createGitHubChatProvider, GITHUB_DISCOVERY_DESCRIPTION_MAX } from "./chatCatalog.js";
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
type Write = NonNullable<GitHubReadProviderOptions<ManagedMcpInvocationContext>["everydayWrite"]>;
type TestTool = ManagedMcpTool<ManagedMcpInvocationContext>;
function fixture(): {
  tool: (name: string) => TestTool;
  request: Mock;
  recordWrite: Mock;
  everydayWrite: Mock<Write>;
} {
  const request = vi.fn();
  const everydayWrite = vi.fn<Write>().mockResolvedValue({ data: { outcome: "completed" } });
  const recordWrite = vi.fn();
  const provider = createGitHubChatProvider(
    createGitHubReadProvider<ManagedMcpInvocationContext>({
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
  it("lists every operation within github_discover's own result contract", async () => {
    const discover = fixture().tool("github.discover");
    const result = await discover.execute({}, context);
    const { operations } = result.data as {
      readonly operations: readonly { readonly description: string }[];
    };
    const { properties } = discover.descriptor.resultSchema as {
      readonly properties: { readonly operations: { readonly maxItems: number } };
    };
    const listing = properties.operations;
    expect(result.isError).not.toBe(true);
    expect(operations.length).toBeGreaterThan(40);
    expect(operations.length).toBeLessThanOrEqual(listing.maxItems);
    const tooLong = operations.filter(
      ({ description }) => description.length > GITHUB_DISCOVERY_DESCRIPTION_MAX,
    );
    expect(tooLong).toEqual([]);
  });

  it("binds a confirmed write to its registry operation, immutable repository and original Chat arguments", async () => {
    const f = fixture();
    const args = { operation: "github_create_issue", title: "Synthetic title" };
    await f.tool("github.write").execute(args, context);
    expect(f.everydayWrite).toHaveBeenCalledOnce();
    const received = f.everydayWrite.mock.calls[0];
    if (!received) throw new Error("Missing GitHub change request");
    const [{ onDispatch, signal, ...input }, invocation] = received;
    expect(onDispatch).toBeTypeOf("function");
    expect(signal).toBe(context.signal);
    expect(invocation).toBe(context);
    expect(input).toEqual({
      operation: "github.create-issue",
      arguments: { title: args.title },
      binding,
      repository,
      // Fixed SHA-256 for the wire arguments { operation: "github_create_issue", title: "Synthetic title" }.
      argumentsDigest: "6c4b8174538020d2143ca14fbe71dd26c0cc00cb98a1f9b6c8053c4280cf9447",
    });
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

  it.each([
    { dispatched: false, aborted: false, outcome: "refused", reason: "internal" },
    { dispatched: false, aborted: true, outcome: "refused", reason: "aborted" },
    { dispatched: true, aborted: false, outcome: "uncertain", reason: "outcome-unknown" },
    { dispatched: true, aborted: true, outcome: "uncertain", reason: "outcome-unknown" },
  ])("logs one body-free terminal effect on thrown failures: %o", async (fault) => {
    const f = fixture();
    const error = fault.aborted ? new DOMException("private", "AbortError") : new Error("private");
    f.everydayWrite.mockImplementation((input: GitHubEverydayWriteInput) => {
      if (fault.dispatched) input.onDispatch?.(true);
      throw error;
    });
    const args = { operation: "github.create-issue", title: "never in the log" };
    await expect(f.tool("github.write").execute(args, context)).rejects.toBe(error);
    expect(f.recordWrite.mock.calls).toEqual([
      [context.correlationId, args.operation, fault.outcome, fault.reason],
    ]);
  });

  it.each([false, true])(
    "fails closed on an incomplete host result after native dispatch %s",
    async (sent) => {
      const f = fixture();
      f.everydayWrite.mockImplementation((input) => {
        input.onDispatch?.(sent);
        return Promise.resolve({ data: {} });
      });
      const args = { operation: "github.create-issue", title: "Synthetic title" };
      const reason = sent ? "outcome-unknown" : "internal";
      await expect(f.tool("github.write").execute(args, context)).resolves.toMatchObject({
        isError: true,
        data: { operation: args.operation, reason },
      });
      expect(f.recordWrite.mock.calls).toEqual([
        [context.correlationId, args.operation, sent ? "uncertain" : "refused", reason],
      ]);
    },
  );

  it.each(["../../x", "a b/c", "owner/name/extra"])(
    "refuses an everyday write for the malformed repository %s as invalid arguments",
    async (repository) => {
      const f = fixture();
      const args = { operation: "github.rerun-failed-jobs", number: 7, runId: 900, repository };
      await expect(f.tool("github.write").execute(args, context)).resolves.toMatchObject({
        isError: true,
        data: { operation: args.operation, reason: "invalid-arguments" },
      });
      expect(f.everydayWrite).not.toHaveBeenCalled();
    },
  );

  it("records a write refused for another GitHub with a closed marker and no host", async () => {
    const f = fixture();
    f.everydayWrite.mockResolvedValue({
      isError: true,
      data: {
        outcome: "refused",
        reason: "repository-outside-scope",
        podHost: "github.com",
        linkHost: "octo.ghe.com",
      },
    });
    const args = { operation: "github.rerun-failed-jobs", number: 7, runId: 900 };
    await f.tool("github.write").execute(args, context);
    expect(f.recordWrite.mock.calls).toEqual([
      [context.correlationId, args.operation, "refused", "repository-outside-scope", true],
    ]);
    expect(JSON.stringify(f.recordWrite.mock.calls)).not.toContain("octo.ghe.com");
  });

  it("records a pre-aborted invocation without calling the host", async () => {
    const f = fixture();
    const signal = AbortSignal.abort(new Error("private abort reason"));
    const args = { operation: "github.create-issue", title: "unused" };
    await expect(f.tool("github.write").execute(args, { ...context, signal })).rejects.toBe(
      signal.reason,
    );
    expect(f.everydayWrite).not.toHaveBeenCalled();
    expect(f.recordWrite.mock.calls).toEqual([
      [context.correlationId, args.operation, "refused", "aborted"],
    ]);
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
