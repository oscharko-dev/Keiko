import { URLSearchParams } from "node:url";
import { assertLabRepository, expectGitHub } from "./lab-api.mjs";
import { read } from "./everyday-issue-walk.mjs";
import { labRepositoryName, readLabJson, requireLab } from "./lab-session.mjs";

export async function searchWalk(ctx) {
  const { lab, api } = ctx;
  for (const [family, qualifier] of [
    ["issues", " is:issue"],
    ["pulls", " is:pr"],
    ["code", ""],
  ]) {
    const operation = "github.search-" + family;
    const phrase = family === "issues" ? "Keiko" : "synthetic";
    const route = family === "code" ? "/search/code" : "/search/issues";
    const params = new URLSearchParams({
      q: `"${phrase}"${qualifier} repo:${lab.repository.full_name}`,
      per_page: "20",
      page: "1",
    });
    const expected = expectGitHub(
      await api(route + "?" + params.toString()),
      200,
      "native-search-unavailable",
    ).items;
    requireLab(expected.length > 0, "positive-search-fixture-required");
    await ctx.step(
      "search-" + family,
      {
        ...read(
          operation,
          { query: phrase, repository: lab.repository.full_name },
          `Search the connected repository's ${family} for ${phrase}.`,
        ),
        observeNative: true,
      },
      async (data) => {
        const key = family === "code" ? "path" : "number";
        return (
          Array.isArray(data.items) &&
          data.items.length === expected.length &&
          expected.every((x, i) => x[key] === data.items[i][key])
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
  await verifySearchPages(ctx, members, query);
}

async function nativePullSearch(ctx, repository, query, page) {
  const params = new URLSearchParams({
    q: `"${query}" is:pr repo:${repository}`,
    per_page: "20",
    page: String(page),
  });
  return expectGitHub(
    await ctx.api("/search/issues?" + params.toString()),
    200,
    "native-search-unavailable",
  );
}

async function commonQuery(ctx, primary, secondary, title) {
  const terms = title.match(/[A-Za-z0-9][A-Za-z0-9-]{2,30}/gu) ?? [];
  const queries = new Set([terms.slice(0, 3).join(" "), ...terms.slice(-4), "synthetic", "Keiko"]);
  for (const query of queries) {
    if (!query) continue;
    const pages = await Promise.all(
      [primary, secondary].map((repo) => nativePullSearch(ctx, repo.full_name, query, 1)),
    );
    if (pages.every((data) => data.items.length > 0 && data.total_count <= 100)) return query;
  }
  requireLab(false, "positive-multi-repository-fixtures-required");
}

async function verifySearchPages(ctx, members, query) {
  const positions = new Map(members.map((repo) => [repo.owner + "/" + repo.name, 1]));
  const seen = new Set();
  let cursor;
  let index = 0;
  do {
    const fields = cursor === undefined ? { query } : { query, cursor };
    const previous = cursor;
    const page = await ctx.step(
      "pod-search-page-" + String(++index),
      {
        ...read(
          "github.search-pulls",
          fields,
          "Search all GitHub Pod repositories without choosing a repository. Return this page only.",
        ),
        exactRead: true,
      },
      async (data) => {
        const current = positions.get(data.repository);
        if (!current || data.items.length === 0) return false;
        const expected = await nativePullSearch(ctx, data.repository, query, current);
        positions.set(data.repository, current + 1);
        seen.add(data.repository);
        return (
          data.items.length === expected.items.length &&
          data.items.every((item, i) => item.number === expected.items[i].number)
        );
      },
    );
    cursor = page.nextCursor;
    requireLab(!cursor || (cursor !== previous && index < 12), "pod-search-no-progress");
  } while (cursor);
  requireLab(seen.size === members.length, "pod-search-missing-repository");
}
