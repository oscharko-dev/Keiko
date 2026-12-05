import { expect, it, vi } from "vitest";
import { reopenEverydayReview } from "../testing/github-chat-lab/everyday-review-fixture.mjs";

const tag = "1".repeat(24);
const sha = "a".repeat(40);
const branch = `keiko-lab/${tag}/daily-review`;
const file = `synthetic/everyday-${tag}.txt`;
const roles = { author: { id: 8 } };
const pull = {
  user: roles.author,
  head: { repo: { id: 5 }, ref: branch, sha },
  base: { repo: { id: 5 }, ref: "main" },
  number: 7,
  state: "closed",
  merged_at: null,
  title: "Keiko synthetic fixture: everyday review",
  body: "Independent reviewer fixture.",
};

function context(changes = {}, reviewers = { users: [], teams: [] }) {
  const effects = [];
  const native = vi.fn(async (path, options) => {
    if (options) {
      effects.push([path, options.method]);
      return { ...pull, state: "open" };
    }
    if (path.startsWith("/pulls?")) return [{ ...pull, ...changes }];
    if (path.endsWith("/files")) return [{ filename: file, status: "added" }];
    if (path.includes("/comments?")) return [];
    if (path.endsWith("/requested_reviewers")) return reviewers;
    throw new Error("Unexpected native fixture read");
  });
  return {
    lab: { repository: { id: 5, default_branch: "main" }, reviewer: { id: 9, login: "fixture" } },
    root: "/repos/fixture/test",
    api: vi.fn(async () => ({ status: 404 })),
    native,
    effects,
  };
}

it.each([
  { state: "open" },
  { merged_at: "2026-01-01" },
  { user: { id: 99 } },
  { number: 0 },
  { head: { ...pull.head, sha: "unknown" } },
  { head: { ...pull.head, repo: { id: 6 } } },
  { base: { ...pull.base, ref: "changed" } },
])("leaves an ineligible earlier review untouched (%j)", async (changes) => {
  const ctx = context(changes);
  await expect(reopenEverydayReview(ctx, roles)).resolves.toBeUndefined();
  expect(ctx.effects).toEqual([]);
});

it("leaves an earlier review with a different outstanding reviewer untouched", async () => {
  const ctx = context({}, { users: [{ id: 77 }], teams: [] });
  await expect(reopenEverydayReview(ctx, roles)).resolves.toBeUndefined();
  expect(ctx.effects).toEqual([]);
});

it("restores only the known closed fixture before exercising the product", async () => {
  const ctx = context({}, { users: [{ id: 9 }], teams: [] });
  await expect(reopenEverydayReview(ctx, roles)).resolves.toMatchObject({
    pull: { number: 7, state: "open" },
    file,
  });
  expect(ctx.effects).toEqual([
    ["/git/refs", "POST"],
    ["/pulls/7", "PATCH"],
    ["/pulls/7/requested_reviewers", "DELETE"],
  ]);
});
