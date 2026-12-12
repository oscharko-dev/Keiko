import { URL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { preflight } from "../testing/github-chat-lab/preflight.mjs";
import { labApi } from "../testing/github-chat-lab/lab-api.mjs";
import { verifySampleJourney } from "../testing/github-chat-lab/journey.mjs";
import { assertHeadroom, withResourceGuard } from "../testing/github-chat-lab/resources.mjs";
import { LabError } from "../testing/github-chat-lab/lab-session.mjs";
import { fixtureBranch, fixtureTitle } from "../testing/github-chat-lab/fixtures.mjs";
import { labRepositoryName } from "../testing/github-chat-lab/lab-session.mjs";

const SYNTHETIC_REPOSITORY = "example-team/fixture-lab-synthetic";
const AUTHOR_TOKEN = ["synthetic", "unprivileged", "author", "fixture"].join("-");
const REVIEWER_TOKEN = ["synthetic", "unprivileged", "reviewer", "fixture"].join("-");
const SESSION = {
  directory: "private-fixture-directory",
  authorToken: AUTHOR_TOKEN,
  reviewerToken: REVIEWER_TOKEN,
  repository: SYNTHETIC_REPOSITORY,
};
const REPO = {
  id: 33,
  full_name: SYNTHETIC_REPOSITORY,
  private: true,
  description: "Synthetic GitHub connector qualification lab",
  default_branch: "main",
  permissions: { pull: true, push: true },
};

function scriptedFetch(override = () => undefined) {
  return vi.fn((url, init) => {
    const path = new URL(url).pathname;
    const author = init.headers.Authorization === `Bearer ${AUTHOR_TOKEN}`;
    const replacement = override(path, author);
    if (replacement !== undefined) return replacement;
    if (path === "/user")
      return globalThis.Response.json({
        id: author ? 1 : 2,
        login: author ? "author" : "reviewer",
      });
    if (path === "/rate_limit") {
      return globalThis.Response.json({
        resources: { core: { remaining: 1000 }, graphql: { remaining: 1000 } },
      });
    }
    if (path === `/repos/${SYNTHETIC_REPOSITORY}`) return globalThis.Response.json(REPO);
    if (path === `/repos/${SYNTHETIC_REPOSITORY}/pulls`) return globalThis.Response.json([]);
    throw new TypeError("Unexpected lab route");
  });
}

describe("GitHub lab preflight refuses before reading fixture details", () => {
  it("allows a neutral private fixture slug without pinning a specific organization", () => {
    expect(labRepositoryName("another-team/demo-lab-connector")).toBe(
      "another-team/demo-lab-connector",
    );
  });

  it.each([
    "example-team/ordinary-project",
    "example-team/demo-lab/extra",
    "example-team/../demo-lab",
    "https://example.test/demo-lab",
  ])("refuses non-lab or malformed repository selectors", (candidate) =>
    expect(() => labRepositoryName(candidate)).toThrow("synthetic-repository-name-required"),
  );

  it.each([
    {
      code: "author-token-invalid",
      reply: (path, author) =>
        path === "/user" && author
          ? globalThis.Response.json({ message: AUTHOR_TOKEN }, { status: 401 })
          : undefined,
    },
    {
      code: "synthetic-private-repository-required",
      reply: (path) =>
        path === `/repos/${SYNTHETIC_REPOSITORY}`
          ? globalThis.Response.json({ ...REPO, private: false })
          : undefined,
    },
    {
      code: "reviewer-repository-write-required",
      reply: (path, author) =>
        path === `/repos/${SYNTHETIC_REPOSITORY}` && !author
          ? globalThis.Response.json({ ...REPO, permissions: { pull: true, push: false } })
          : undefined,
    },
    {
      code: "reviewer-pull-read-permission-required",
      reply: (path, author) =>
        path.endsWith("/pulls") && !author
          ? globalThis.Response.json({ message: REVIEWER_TOKEN }, { status: 403 })
          : undefined,
    },
    {
      code: "reviewer-rate-limit-headroom-required",
      reply: (path, author) =>
        path === "/rate_limit" && !author
          ? globalThis.Response.json({
              resources: { core: { remaining: 0 }, graphql: { remaining: 0 } },
            })
          : undefined,
    },
    {
      code: "distinct-lab-accounts-required",
      reply: (path) =>
        path === "/user" ? globalThis.Response.json({ id: 1, login: "same" }) : undefined,
    },
  ])("returns $code without upstream response text", async ({ code, reply }) => {
    const readRegistry = vi.fn();
    const result = preflight(SESSION, { fetchImpl: scriptedFetch(reply), readRegistry });
    await expect(result).rejects.toMatchObject({ code, message: code });
    expect(readRegistry).not.toHaveBeenCalled();
  });

  it("reports an incomplete fixture set after validating credentials and access", async () => {
    const readRegistry = vi.fn(() => ({ active: { pulls: {} } }));
    const result = preflight(SESSION, { fetchImpl: scriptedFetch(), readRegistry });
    await expect(result).rejects.toMatchObject({ code: "fixture-registry-incomplete" });
    expect(readRegistry).toHaveBeenCalledExactlyOnceWith(SESSION.directory, REPO.id);
  });

  it("refuses a second origin without retrieving an authenticated response", async () => {
    const fetchImpl = vi.fn();
    const api = labApi(AUTHOR_TOKEN, { fetchImpl });
    await expect(api("//unexpected.example")).rejects.toMatchObject({ code: "bad-api-route" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("GitHub lab sample uses actual independently observed fixture state", () => {
  const sha = "a".repeat(40);
  const number = 8;
  const title = fixtureTitle("small");
  const generation = {
    id: "1".repeat(24),
    pulls: { small: { number, headSha: sha } },
  };
  const entry = {
    state: "open",
    title,
    number,
    changed_files: 2,
    head: {
      repo: { full_name: SYNTHETIC_REPOSITORY },
      ref: fixtureBranch(generation.id, "small"),
      sha,
    },
  };
  const projected = { number, title, state: "open", fileCount: 2, head: sha };

  it("takes independent reads before and after the product action", async () => {
    const reader = vi.fn(() => Promise.resolve({ status: 200, value: entry }));
    const run = vi.fn(() => Promise.resolve(projected));
    const facts = await verifySampleJourney({ reader, repository: REPO, generation, run });
    expect(facts).toEqual({
      fixture: "small",
      state: "open",
      fileCount: 2,
      headDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(run).toHaveBeenCalledExactlyOnceWith({ number, repository: SYNTHETIC_REPOSITORY });
    expect(reader).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(facts)).not.toContain(SYNTHETIC_REPOSITORY);
    expect(JSON.stringify(facts)).not.toContain(sha);
  });

  it("refuses a product result that disagrees with API readback", async () => {
    const reader = vi.fn(() => Promise.resolve({ status: 200, value: entry }));
    const run = vi.fn(() => Promise.resolve({ ...projected, fileCount: 1 }));
    await expect(
      verifySampleJourney({ reader, repository: REPO, generation, run }),
    ).rejects.toMatchObject({ code: "sample-readback-mismatch" });
  });

  it("reports a ceiling crossed during the journey as the resource refusal", async () => {
    const samples = [{ cpuFraction: 0.5, memoryFraction: 0.5 }];
    const sample = () => samples.shift() ?? { cpuFraction: 0.95, memoryFraction: 0.5 };
    // The journey waits only for the guard; its own abort error is what an adapter would throw.
    const untilAborted = (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () =>
          reject(new globalThis.DOMException("aborted", "AbortError")),
        );
      });
    const journey = withResourceGuard(untilAborted, { sample, pollMs: 1 });
    await expect(journey).rejects.toBeInstanceOf(LabError);
    await expect(journey).rejects.toMatchObject({ code: "host-cpu-limit-exceeded" });
  });

  it("enforces the resource ceiling at admission", () => {
    expect(() => assertHeadroom({ cpuFraction: 0.9, memoryFraction: 0.9 })).not.toThrow();
    expect(() => assertHeadroom({ cpuFraction: 0.91, memoryFraction: 0.9 })).toThrow(
      "host-cpu-limit-exceeded",
    );
    expect(() => assertHeadroom({ cpuFraction: 0.9, memoryFraction: 0.91 })).toThrow(
      "host-memory-limit-exceeded",
    );
  });
});
