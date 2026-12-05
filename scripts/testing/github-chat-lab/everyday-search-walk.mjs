import { setTimeout as delay } from "node:timers/promises";
import { URLSearchParams } from "node:url";
import { assertLabRepository, expectGitHub } from "./lab-api.mjs";
import { read } from "./everyday-issue-walk.mjs";
import { labRepositoryName, readLabJson, requireLab } from "./lab-session.mjs";

export async function searchWalk(ctx) {
  const { repository } = ctx.lab;
  for (const family of ["issues", "pulls", "code"]) {
    const phrase = family === "issues" ? "Keiko" : "synthetic";
    await ctx.step(
      "search-" + family,
      {
        ...read(
          "github.search-" + family,
          { query: phrase, repository: repository.full_name },
          `Search the connected repository's ${family} for ${phrase}.`,
        ),
        observeNative: true,
      },
      async (data) => {
        const expected = await nativeSearch(ctx, family, repository.full_name, phrase, 1);
        return (
          expected.items.length > 0 && matchingPage(data.items, expected, family, repository.id)
        );
      },
    );
  }
  await searchAcrossRepositories(ctx);
}

async function searchAcrossRepositories(ctx) {
  const descriptor = readLabJson(ctx.session.directory, "outside.json", "outside-fixture-missing");
  const repository = labRepositoryName(descriptor.repository);
  const primary = ctx.lab.repository;
  requireLab(
    repository !== primary.full_name && Number.isSafeInteger(descriptor.number),
    "outside-fixture-invalid",
  );
  const secondary = await assertLabRepository(ctx.api, repository);
  const suffix = "/pulls/" + String(descriptor.number);
  const pull = expectGitHub(
    await ctx.api("/repos/" + repository + suffix),
    200,
    "outside-pull-unavailable",
  );
  const fields = { number: descriptor.number, repository };
  await ctx.step(
    "outside-pod",
    {
      ...read(
        "github.pull-request",
        fields,
        "Read this pull request " + pull.html_url + " without changing my Pod.",
      ),
      refusal: true,
      observeNative: true,
    },
    async (data) => data.reason === "repository-outside-scope",
  );
  const members = await ctx.addOutsideRepository();
  requireLab(
    [primary.id, secondary.id].every((id) => members.some((member) => member.id === id)),
    "wrong-repositories-in-pod",
  );
  const query = await commonQuery(ctx, primary, secondary, pull.title);
  await verifySearchPages(ctx, members, "pulls", query);
  for (const [family, phrase] of [
    ["issues", "Keiko synthetic everyday issue"],
    ["code", "synthetic"],
  ]) {
    // Separate the independent qualification cases by GitHub's one-minute search window.
    await delay(60_000, undefined, { signal: ctx.signal });
    await verifySearchPages(ctx, members, family, phrase);
  }
}

async function nativeSearch(ctx, family, repository, query, page) {
  const qualifier = { issues: " is:issue", pulls: " is:pr", code: "" }[family];
  const params = new URLSearchParams({
    q: `"${query}"${qualifier} repo:${repository}`,
    per_page: "20",
    page: String(page),
  });
  const route = family === "code" ? "/search/code" : "/search/issues";
  return expectGitHub(
    await ctx.api(route + "?" + params.toString()),
    200,
    "native-search-unavailable",
  );
}

function matchingPage(items, expected, family, repositoryId) {
  if (
    !Array.isArray(items) ||
    expected.incomplete_results !== false ||
    items.length !== expected.items.length
  )
    return false;
  return expected.items.every((native, index) => {
    const item = items[index];
    if (family !== "code") return native.number === item.number;
    return (
      native.repository.id === repositoryId &&
      native.path === item.path &&
      native.sha === item.blobSha &&
      item.untrusted === true &&
      !Object.hasOwn(item, "commit")
    );
  });
}

async function commonQuery(ctx, primary, secondary, title) {
  const terms = title.match(/[A-Za-z0-9][A-Za-z0-9-]{2,30}/gu) ?? [];
  const queries = new Set([terms.slice(0, 3).join(" "), ...terms.slice(-4), "synthetic", "Keiko"]);
  for (const query of queries) {
    if (!query) continue;
    const pages = await Promise.all(
      [primary, secondary].map((repo) => nativeSearch(ctx, "pulls", repo.full_name, query, 1)),
    );
    if (pages.every((data) => data.items.length > 0 && data.total_count <= 100)) return query;
  }
  requireLab(false, "positive-multi-repository-fixtures-required");
}

async function verifySearchPages(ctx, members, family, query) {
  const positions = new Map(
    members.map((repo) => [repo.owner + "/" + repo.name, { id: repo.id, seen: 0, page: 1 }]),
  );
  let cursor;
  let index = 0;
  do {
    const fields = cursor === undefined ? { query } : { query, cursor };
    const previous = cursor;
    const page = await ctx.step(
      `pod-search-${family}-page-${String(++index)}`,
      {
        ...read(
          "github.search-" + family,
          fields,
          "Search all GitHub Pod repositories without choosing a repository. Return this page only.",
        ),
        exactRead: true,
      },
      async (data) => {
        const current = positions.get(data.repository);
        if (!current || data.totalRepositories !== members.length) return false;
        const expected = await nativeSearch(ctx, family, data.repository, query, current.page);
        if (!matchingPage(data.items, expected, family, current.id)) return false;
        current.page += 1;
        current.seen += expected.items.length;
        current.total = expected.total_count;
        return true;
      },
    );
    cursor = page.nextCursor;
    requireLab(!cursor || (cursor !== previous && index < 12), "pod-search-no-progress");
  } while (cursor);
  for (const [slug, current] of positions) {
    // The provider can skip a member with no matches; verify even these members independently.
    const total = current.total ?? (await nativeSearch(ctx, family, slug, query, 1)).total_count;
    requireLab(total === current.seen, "pod-search-missing-repository");
  }
  requireLab(
    Array.from(positions.values()).some((entry) => entry.seen > 0),
    "positive-search-fixture-required",
  );
}
