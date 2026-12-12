import { describe, expect, it, vi } from "vitest";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { validateToolArguments } from "@oscharko-dev/keiko-tool-catalog";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { createGitHubChatProvider, githubChatDeclarations } from "./chatCatalog.js";
import { createGitHubReadProvider, type GitHubHttpReadResult } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";

const HEAD = "a".repeat(40);
const repository = { id: 8, owner: "team", name: "product" };
const endpoints = githubConnectionEndpoints("https://github.com");
const context: ManagedMcpInvocationContext = {
  invocationId: "chat-audit",
  correlationId: "chat-audit",
  signal: new AbortController().signal,
  beforeEffect: () => true,
};
type Tool = ManagedMcpTool<ManagedMcpInvocationContext>;

function reply(body: unknown): GitHubHttpReadResult {
  return { kind: "response", status: 200, headers: new Headers(), body, more: false };
}

const LISTED = [
  {
    number: 1,
    user: { login: "ada" },
    merged_at: "2026-11-10T10:00:00Z",
    updated_at: "2026-11-20T00:00:00Z",
    head: { sha: HEAD },
  },
  {
    number: 2,
    user: { login: "zed_acme" },
    merged_at: "2026-11-11T10:00:00Z",
    updated_at: "2026-11-19T00:00:00Z",
    head: { sha: HEAD },
  },
];
const REVIEWED = [
  {
    id: 1,
    state: "APPROVED",
    body: "",
    user: { login: "bob_acme" },
    commit_id: HEAD,
    submitted_at: "2026-11-10T09:00:00Z",
  },
];

function readDeclaration(): ReturnType<typeof githubChatDeclarations>[number] {
  const found = githubChatDeclarations().find(({ name }) => name === "github.read");
  if (found === undefined) throw new Error("Missing github.read");
  return found;
}

/** The Chat catalog over a provider whose GitHub answers from fixed rows. */
function chat(): { readonly find: (name: string) => Tool } {
  if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
  const request = vi.fn((_binding: unknown, call: { kind: string; path?: string }) => {
    const path = call.kind === "rest" ? (call.path ?? "") : "";
    if (path.endsWith("/commits")) return Promise.resolve(reply([{ sha: "b".repeat(40) }]));
    if (path.endsWith("/pulls")) return Promise.resolve(reply(LISTED));
    if (path.endsWith("/reviews")) return Promise.resolve(reply(REVIEWED));
    return Promise.resolve(reply([]));
  });
  const provider = createGitHubChatProvider(
    createGitHubReadProvider<ManagedMcpInvocationContext>({
      binding: () => ({
        endpoints,
        scope: createGitHubRepositoryScope([repository], repository.id, 1),
        accountId: 1,
      }),
      request,
      activity: { recordRead: vi.fn(), recordWrite: vi.fn() },
      maxTextBytes: () => 2048,
      reviewTemplates: () => ({}),
    }),
  );
  return {
    find: (name): Tool => {
      const found = provider.tools().find((tool) => tool.name === name);
      if (found === undefined) throw new Error(`Missing ${name}`);
      return found;
    },
  };
}

const WINDOW_ARGUMENTS = {
  operation: "github_review_audit",
  since: "2026-11-01",
  until: "2026-11-30",
  mergedOnly: true,
  author: "ada",
  reviewer: "bob_acme",
} as const;

describe("a window question asked through Chat's github.read", () => {
  it("passes the schema Chat's model is held to, and still refuses an unknown argument", () => {
    const { descriptor } = readDeclaration();
    expect(() => validateToolArguments(WINDOW_ARGUMENTS, descriptor)).not.toThrow();
    expect(() =>
      validateToolArguments({ ...WINDOW_ARGUMENTS, sinse: "2026-11-01" }, descriptor),
    ).toThrow();
    for (const bad of [{ since: "yesterday" }, { mergedOnly: "yes" }, { author: "a b" }])
      expect(() =>
        validateToolArguments({ operation: "github_review_audit", ...bad }, descriptor),
      ).toThrow();
  });

  it("reaches the audit with every filter and answers for that window", async () => {
    const validated = validateToolArguments(WINDOW_ARGUMENTS, readDeclaration().descriptor);
    const result = await chat()
      .find("github.read")
      .execute(validated as Record<string, never>, context);
    expect(result.data).toMatchObject({
      outcome: "succeeded",
      window: {
        since: "2026-11-01",
        until: "2026-11-30",
        mergedOnly: true,
        author: "ada",
        reviewer: "bob_acme",
        pulls: 1,
        scanned: 1,
      },
      pulls: [{ number: 1 }],
    });
  });

  it("reads a managed-user login as author", async () => {
    const result = await chat()
      .find("github.read")
      .execute({ operation: "github_review_audit", mergedOnly: true, author: "zed_acme" }, context);
    expect(result.data).toMatchObject({ window: { author: "zed_acme", pulls: 1 } });
  });
});

describe("github_describe and github.read agree", () => {
  it("accepts every argument github_describe names for a read", async () => {
    const { find } = chat();
    const accepted = new Set(
      Object.keys(readDeclaration().descriptor.inputSchema.properties ?? {}),
    );
    const listing = await find("github.discover").execute({}, context);
    const names = (listing.data.operations as readonly { readonly name: string }[]).map(
      ({ name }) => name,
    );
    expect(names).toContain("github_review_audit");
    const described = await Promise.all(
      names.map((name) => find("github.describe").execute({ operation: name }, context)),
    );
    for (const [index, { data }] of described.entries()) {
      if (data.executor !== "github_read") continue;
      const advertised = [
        ...(data.required as readonly string[]),
        ...(data.optional as readonly string[]),
      ];
      expect(
        advertised.filter((argument) => !accepted.has(argument)),
        names[index],
      ).toEqual([]);
    }
  });
});
