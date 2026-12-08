import { describe, expect, it, vi, type Mock } from "vitest";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { createGitHubReadProvider, type GitHubHttpReadResult } from "./provider.js";
import { wereReleaseNotesGenerated } from "./releaseNotesLedger.js";
import { GITHUB_READ_REFUSAL_SCHEMA, GITHUB_RELEASE_NOTES_PERMISSION_RULE } from "./refusals.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";

const repository = { id: 17, owner: "fixture", name: "sample" };
const endpoints = githubConnectionEndpoints("https://github.com");
if (!endpoints) throw new Error("Missing endpoints");
const binding = {
  accountId: 31,
  endpoints,
  scope: createGitHubRepositoryScope([repository], 17, 1),
};
const context: ManagedMcpInvocationContext = {
  invocationId: "i",
  correlationId: "release-reads-correlation",
  signal: new AbortController().signal,
  beforeEffect: () => true,
};
const RELEASE = {
  id: 501,
  tag_name: "v1.2.0",
  target_commitish: "main",
  name: "Release 1.2.0",
  body: "Notes",
  draft: false,
  prerelease: false,
};

function tool(
  name: string,
  body: unknown,
  status = 200,
): { run: ManagedMcpTool<ManagedMcpInvocationContext>; request: Mock } {
  const request = vi.fn((): Promise<GitHubHttpReadResult> =>
    Promise.resolve({ kind: "response", status, body, headers: new Headers(), more: false }),
  );
  const provider = createGitHubReadProvider({
    binding: () => binding,
    request,
    activity: { recordRead: vi.fn() },
    maxTextBytes: () => 4096,
  });
  const run = provider.tools().find((entry) => entry.name === name);
  if (run === undefined) throw new Error("missing " + name);
  return { run, request };
}

describe("release read by tag", () => {
  it("reads the route of the tag by repository id and keeps a slash in the tag", async () => {
    const { run, request } = tool("github.release-by-tag", { ...RELEASE, tag_name: "app/v1" });
    const result = await run.execute({ tag: "app/v1" }, context);
    expect(request).toHaveBeenCalledWith(
      binding,
      expect.objectContaining({ path: "/repositories/17/releases/tags/app/v1" }),
      context,
    );
    expect(result.data).toMatchObject({ outcome: "succeeded", items: [{ name: "app/v1" }] });
  });

  it("refuses an answer for another tag, a missing tag and hostile tag names", async () => {
    const other = tool("github.release-by-tag", { ...RELEASE, tag_name: "v9" });
    await expect(other.run.execute({ tag: "v1.2.0" }, context)).resolves.toMatchObject({
      isError: true,
    });
    const missing = tool("github.release-by-tag", { message: "Not Found" }, 404);
    await expect(missing.run.execute({ tag: "v1.2.0" }, context)).resolves.toMatchObject({
      isError: true,
    });
    const { run, request } = tool("github.release-by-tag", RELEASE);
    for (const tag of ["../x", "a/../b", "refs/tags/v1", "a\\b", ""]) {
      await expect(run.execute({ tag }, context)).resolves.toMatchObject({ isError: true });
    }
    await expect(run.execute({}, context)).resolves.toMatchObject({ isError: true });
    expect(request).not.toHaveBeenCalled();
  });
});

describe("release asset listing", () => {
  const ASSET = {
    id: 7001,
    name: "keiko-1.2.0.tgz",
    size: 1_048_576,
    digest: `sha256:${"d".repeat(64)}`,
    state: "uploaded",
    browser_download_url: "https://example.invalid/never-shown",
  };

  it("lists name, size, state and digest without any download address", async () => {
    const { run, request } = tool("github.release-assets", [
      ASSET,
      { ...ASSET, id: 7002, digest: null },
    ]);
    const result = await run.execute({ releaseId: 501, page: 2 }, context);
    expect(request).toHaveBeenCalledWith(
      binding,
      expect.objectContaining({ path: "/repositories/17/releases/501/assets" }),
      context,
    );
    const [first, second] = result.data.items as readonly Record<string, unknown>[];
    expect(first).toMatchObject({
      id: "7001",
      name: "keiko-1.2.0.tgz",
      byteCount: 1_048_576,
      state: "uploaded",
      digest: ASSET.digest,
    });
    expect(second).not.toHaveProperty("digest");
    expect(JSON.stringify(result.data)).not.toContain("example.invalid");
  });

  it("drops a digest that is not a checksum and refuses a call without a release id", async () => {
    const { run } = tool("github.release-assets", [{ ...ASSET, digest: "javascript:alert(1)" }]);
    const result = await run.execute({ releaseId: 501 }, context);
    const [only] = result.data.items as readonly Record<string, unknown>[];
    expect(only).not.toHaveProperty("digest");
    await expect(run.execute({}, context)).resolves.toMatchObject({ isError: true });
  });
});

describe("generated release notes", () => {
  it("posts a body built only from validated arguments and shows the notes as text", async () => {
    const { run, request } = tool("github.release-notes", {
      name: "Release 1.3.0",
      body: "## What's Changed\n* Fix (#1)",
    });
    const result = await run.execute(
      { tag: "v1.3.0", target: "main", previousTag: "v1.2.0" },
      context,
    );
    expect(request).toHaveBeenCalledTimes(1);
    const [sent] = request.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(sent).toBe(binding);
    const wire = (request.mock.calls[0] as [unknown, Record<string, unknown>])[1];
    expect(wire).toMatchObject({
      kind: "rest",
      path: "/repositories/17/releases/generate-notes",
      accept: "json",
      body: JSON.stringify({
        tag_name: "v1.3.0",
        target_commitish: "main",
        previous_tag_name: "v1.2.0",
      }),
    });
    expect(result.data).toMatchObject({
      outcome: "succeeded",
      items: [{ title: "Release 1.3.0", text: "## What's Changed\n* Fix (#1)", untrusted: true }],
    });
  });

  it("remembers the shown notes by digest, per repository, so a draft can say it used them", async () => {
    const { run } = tool("github.release-notes", { name: "R", body: "Remembered notes body" });
    expect(wereReleaseNotesGenerated(17, "Remembered notes body")).toBe(false);
    await run.execute({ tag: "v7.0.0" }, context);
    expect(wereReleaseNotesGenerated(17, "Remembered notes body")).toBe(true);
    expect(wereReleaseNotesGenerated(17, "  Remembered notes body\n")).toBe(true);
    expect(wereReleaseNotesGenerated(18, "Remembered notes body")).toBe(false);
    expect(wereReleaseNotesGenerated(17, "Remembered notes body, edited")).toBe(false);
    expect(wereReleaseNotesGenerated(17, "")).toBe(false);
  });

  it("does not remember notes that were cut to the text budget as generated", async () => {
    const long = `## What's Changed\n${"* A change that is listed in the notes (#1)\n".repeat(400)}`;
    const { run } = tool("github.release-notes", { name: "R", body: long });
    const result = await run.execute({ tag: "v7.1.0" }, context);
    const [first] = result.data.items as readonly { readonly text: string }[];
    expect(result.data).toMatchObject({ truncated: true });
    expect(first?.text.length).toBeLessThan(long.length);
    expect(wereReleaseNotesGenerated(17, first?.text ?? "")).toBe(false);
    expect(wereReleaseNotesGenerated(17, long)).toBe(false);
  });

  it("asks for contents:write when GitHub refuses release notes with a 403", async () => {
    const refused = tool("github.release-notes", { message: "Resource not accessible" }, 403);
    const result = await refused.run.execute({ tag: "v8.0.0" }, context);
    expect(result).toMatchObject({
      isError: true,
      data: { reason: "access-forbidden", rule: GITHUB_RELEASE_NOTES_PERMISSION_RULE },
    });
    expect(GITHUB_RELEASE_NOTES_PERMISSION_RULE).toContain("contents:write");
    expect(GITHUB_READ_REFUSAL_SCHEMA.rule.enum).toContain(GITHUB_RELEASE_NOTES_PERMISSION_RULE);
  });

  it("remembers nothing when GitHub refuses and refuses hostile or missing arguments", async () => {
    const refused = tool("github.release-notes", { message: "Forbidden" }, 403);
    await expect(refused.run.execute({ tag: "v8.0.0" }, context)).resolves.toMatchObject({
      isError: true,
    });
    const { run, request } = tool("github.release-notes", { name: "R", body: "never shown" });
    for (const args of [{}, { tag: "refs/heads/x" }, { tag: "v1", previousTag: "../x" }]) {
      await expect(run.execute(args, context)).resolves.toMatchObject({ isError: true });
    }
    expect(request).not.toHaveBeenCalled();
    expect(wereReleaseNotesGenerated(17, "never shown")).toBe(false);
  });
});
