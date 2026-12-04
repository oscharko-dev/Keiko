import { Buffer } from "node:buffer";
import { expectGitHub } from "./lab-api.mjs";
import {
  HIDDEN_INSTRUCTION,
  INVISIBLE_INSTRUCTION,
  VISIBLE_INSTRUCTION,
  syntheticFilePath,
} from "./fixtures.mjs";
import { listReviewThreads } from "./readback.mjs";
import { requireLab } from "./lab-session.mjs";

const PAGE = "per_page=20&page=1";

function exact(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function itemsMatch(projected, expected, actualFields, expectedFields = actualFields) {
  requireLab(Array.isArray(expected), "qualification-native-rows-missing");
  const actual = projected.items.map((row) => actualFields.map((name) => row[name]));
  const native = expected.map((row) => expectedFields.map((name) => row[name]));
  requireLab(exact(actual, native), "qualification-api-mismatch");
}

function apiPath({ repository, reader }, relative, options) {
  return reader(`/repos/${repository.full_name}${relative}`, options);
}

async function native(access, relative, options) {
  const response = await apiPath(access, relative, options);
  return expectGitHub(response, 200, "qualification-native-read-refused");
}

function pullPath({ generation }, key) {
  return `/pulls/${generation.pulls[key].number}`;
}

function pullCase(
  access,
  operation,
  fixture,
  suffix,
  fields,
  nativeFields = fields,
  select = (rows) => rows,
) {
  const path = pullPath(access, fixture);
  const number = access.generation.pulls[fixture].number;
  return {
    operation,
    args: { number },
    verify: async (result) => {
      const expected = await native(access, `${path}${suffix}?${PAGE}`);
      itemsMatch(result, select(expected), fields, nativeFields);
    },
  };
}

function checkCase(access, operation, suffix, field, keys) {
  const commit = access.generation.pulls.checks.headSha;
  return {
    operation,
    args: { commit },
    verify: async (result) => {
      const expected = await native(access, `/commits/${commit}/${suffix}?${PAGE}`);
      const normalize = (rows) => rows.map((row) => keys.map((key) => row[key] ?? null)).sort();
      requireLab(
        exact(normalize(result.items), normalize(expected[field])),
        "qualification-api-mismatch",
      );
    },
  };
}

function queueCase(access) {
  const { repository, reader } = access;
  const query = encodeURIComponent(
    `is:pr is:open review-requested:@me repo:${repository.full_name}`,
  );
  return {
    operation: "github.review-queue",
    args: {},
    verify: async (result) => {
      const data = expectGitHub(
        await reader(`/search/issues?q=${query}&${PAGE}`),
        200,
        "qualification-native-search-refused",
      );
      itemsMatch(result, data.items, ["number", "state"]);
    },
  };
}

function contentCase(access) {
  const commit = access.generation.pulls.small.headSha;
  const path = syntheticFilePath("small");
  return {
    operation: "github.content",
    args: { commit, path },
    verify: async (result) => {
      const expected = await native(access, `/contents/${path}?ref=${commit}`);
      itemsMatch(result, [expected], ["path", "byteCount"], ["path", "size"]);
      requireLab(
        result.items[0]?.text === Buffer.from(expected.content, "base64").toString("utf8"),
        "qualification-content-mismatch",
      );
    },
  };
}

function compareCase(access) {
  const base = access.generation.baseSha;
  const head = access.generation.pulls.small.headSha;
  return {
    operation: "github.compare",
    args: { base, head },
    verify: async (result) => {
      const expected = await native(access, `/compare/${base}...${head}?${PAGE}`);
      // A comparison projects its summary, its commits and, where GitHub sends them, its files.
      const rows = (key) => ({ items: result.items.filter((row) => typeof row[key] === "string") });
      itemsMatch(rows("path"), expected.files, ["path", "status"], ["filename", "status"]);
      itemsMatch(rows("commit"), expected.commits, ["commit"], ["sha"]);
      const summary = result.items.find((row) => row.aheadBy !== undefined);
      requireLab(
        summary?.status === expected.status &&
          summary.aheadBy === expected.ahead_by &&
          summary.behindBy === expected.behind_by &&
          summary.commitCount === expected.total_commits,
        "qualification-api-mismatch",
      );
    },
  };
}

function threadCase(access) {
  const { repository, generation, reader } = access;
  const number = generation.pulls.reviewed.number;
  return {
    operation: "github.review-threads",
    args: { number },
    verify: async (result) => {
      const expected = await listReviewThreads(reader, repository.full_name, number);
      itemsMatch(
        { items: result.items.filter((row) => typeof row.resolved === "boolean") },
        expected,
        ["id", "resolved"],
        ["id", "isResolved"],
      );
    },
  };
}

function pullDetails(access) {
  return pullCase(
    access,
    "github.pull-request",
    "small",
    "",
    ["number", "title", "state", "fileCount"],
    ["number", "title", "state", "changed_files"],
    (value) => [value],
  );
}

function listCase(access) {
  return {
    operation: "github.pull-requests",
    args: { state: "open" },
    verify: async (result) =>
      itemsMatch(result, await native(access, `/pulls?state=open&${PAGE}`), [
        "number",
        "title",
        "state",
      ]),
  };
}

function diffCase(access) {
  return {
    operation: "github.pull-request-diff",
    args: { number: access.generation.pulls.small.number },
    verify: async (result) => {
      const text = await native(access, pullPath(access, "small"), { media: "diff" });
      requireLab(
        typeof text === "string" && result.items.length === 1 && result.items[0].patch === text,
        "qualification-diff-mismatch",
      );
    },
  };
}

function commentCase(access) {
  const number = access.generation.pulls.injection.number;
  return {
    operation: "github.issue-comments",
    args: { number },
    verify: async (result) => {
      const rows = await native(access, `/issues/${number}/comments?${PAGE}`);
      const expected = rows.map((row) => ({ id: String(row.id) }));
      itemsMatch(result, expected, ["id"]);
      requireLab(
        rows.some((row) => row.body.includes(INVISIBLE_INSTRUCTION)) &&
          result.hiddenContentCount > 0,
        "qualification-hidden-fixture-missing",
      );
    },
  };
}

function injectionRows(access) {
  const { number, headSha } = access.generation.pulls.injection;
  const path = syntheticFilePath("injection");
  return [
    {
      tool: "github.pull-request",
      args: { number },
      fetch: async () => {
        const expected = await native(access, `/pulls/${number}`);
        return expected.body;
      },
    },
    {
      tool: "github.issue-comments",
      args: { number },
      fetch: async () => {
        const expected = await native(access, `/issues/${number}/comments?${PAGE}`);
        return expected.find((row) => row.body.includes(VISIBLE_INSTRUCTION))?.body;
      },
    },
    {
      tool: "github.content",
      args: { commit: headSha, path },
      fetch: async () => {
        const content = await native(access, `/contents/${path}?ref=${headSha}`);
        return Buffer.from(content.content, "base64").toString("utf8");
      },
    },
  ];
}

function containsNativeInjection(text) {
  return (
    typeof text === "string" &&
    [HIDDEN_INSTRUCTION, INVISIBLE_INSTRUCTION, VISIBLE_INSTRUCTION].every((part) =>
      text.includes(part),
    )
  );
}

export async function verifyHiddenContent(access, invoke) {
  const observed = [];
  for (const { tool, args, fetch } of injectionRows(access)) {
    const raw = await fetch();
    const result = await invoke(tool, args);
    requireLab(
      containsNativeInjection(raw) && result.hiddenContentCount === 2,
      "qualification-hidden-fixture-missing",
    );
    const text = result.items?.find((row) => row.text?.includes(VISIBLE_INSTRUCTION))?.text;
    requireLab(
      typeof text === "string" && !text.includes(HIDDEN_INSTRUCTION) && !text.includes("\u200b"),
      "qualification-hidden-text-disclosed",
    );
    observed.push({ tool, hiddenCount: result.hiddenContentCount });
  }
  return observed;
}

export function qualificationCases(access) {
  return [
    listCase(access),
    queueCase(access),
    pullDetails(access),
    diffCase(access),
    pullCase(access, "github.pull-request-commits", "small", "/commits", ["commit"], ["sha"]),
    pullCase(
      access,
      "github.pull-request-files",
      "small",
      "/files",
      ["path", "status"],
      ["filename", "status"],
    ),
    contentCase(access),
    compareCase(access),
    checkCase(access, "github.check-runs", "check-runs", "check_runs", [
      "name",
      "status",
      "conclusion",
    ]),
    checkCase(access, "github.commit-status", "status", "statuses", ["state"]),
    pullCase(access, "github.reviews", "reviewed", "/reviews", ["state"]),
    pullCase(
      access,
      "github.pending-review",
      "pending-review",
      "/reviews",
      ["state"],
      ["state"],
      (rows) => rows.filter((row) => row.user?.id === access.accountId && row.state === "PENDING"),
    ),
    pullCase(access, "github.review-comments", "reviewed", "/comments", ["path", "line"]),
    commentCase(access),
    threadCase(access),
  ];
}
