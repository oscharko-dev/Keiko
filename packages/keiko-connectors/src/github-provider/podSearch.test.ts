import { expect, it, vi } from "vitest";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { githubPodReadOperations } from "./registry.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import { searchGitHubPod } from "./podSearch.js";
import { githubReadRefusal } from "./refusals.js";

function fixture(): {
  binding: Parameters<typeof searchGitHubPod>[0];
  operation: Parameters<typeof searchGitHubPod>[1];
} {
  const members = Array.from({ length: 7 }, (_, index) => ({
    id: index + 1,
    owner: "fixture",
    name: "repo-" + String(index + 1),
  }));
  const endpoints = githubConnectionEndpoints("https://github.com");
  const operation = githubPodReadOperations().find(({ tool }) => tool === "github.search-code");
  if (!endpoints || !operation) throw new Error("Missing GitHub fixture");
  const binding = { accountId: 1, endpoints, scope: createGitHubRepositoryScope(members, 1, 1) };
  return { binding, operation };
}

it("limits empty searches to three repositories per call and resumes without skips or repeats", async () => {
  const { binding, operation } = fixture();
  const read = vi.fn<Parameters<typeof searchGitHubPod>[3]>(() =>
    Promise.resolve({ data: { outcome: "succeeded", items: [], truncated: false } }),
  );
  let cursor: string | undefined;
  for (const [count, hasNext] of [
    [3, true],
    [3, true],
    [1, false],
  ] as const) {
    const before = read.mock.calls.length;
    const args = { query: "fixture", ...(cursor === undefined ? {} : { cursor }) };
    const result = await searchGitHubPod(binding, operation, args, read);
    expect(read.mock.calls.length - before).toBe(count);
    expect(result.data.truncated).toBe(hasNext);
    cursor = typeof result.data.nextCursor === "string" ? result.data.nextCursor : undefined;
    expect(cursor !== undefined).toBe(hasNext);
  }
  expect(read.mock.calls.map(([member]) => member.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

it("returns a native rate-limit refusal without searching another Pod member", async () => {
  const { binding, operation } = fixture();
  const refused = githubReadRefusal("secondary-rate-limit", { retryAfterSeconds: 30 });
  const read = vi.fn<Parameters<typeof searchGitHubPod>[3]>(() => Promise.resolve(refused));
  expect(await searchGitHubPod(binding, operation, { query: "fixture" }, read)).toBe(refused);
  expect(read).toHaveBeenCalledTimes(1);
});
