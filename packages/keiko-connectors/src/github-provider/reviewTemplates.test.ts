import { describe, expect, it, vi } from "vitest";
import {
  loadGitHubReviewTemplates,
  type GitHubReviewTemplateRequest,
  type GitHubReviewTemplateSnapshot,
} from "./reviewTemplates.js";

const primary = { id: 8, owner: "team", name: "product" };
const organization = { id: 9, owner: "team", name: "standards" };
const revision = "a".repeat(40);
const template = [
  "---",
  "keiko: github-review-template",
  "name: Default review",
  "version: 1",
  "language: en",
  "repositories: [team/product]",
  "baseBranches: [main]",
  "labels: [review]",
  "---",
  "## Summary",
  "Explain the change.",
  "## Risks",
].join("\n");
const subject = { repository: primary, branch: "main", labels: ["review"] };
const path = ".github/review-templates/default.md";

function response(
  body: unknown,
  status = 200,
): { kind: "response"; status: number; headers: Headers; body: unknown } {
  return { kind: "response", status, headers: new Headers(), body };
}

function getFile(body: string): ReturnType<typeof response> {
  return response({
    type: "file",
    path,
    encoding: "base64",
    content: Buffer.from(body).toString("base64"),
  });
}

describe("GitHub review template source", () => {
  it("sets a visible page boundary after twenty sorted file reads", async () => {
    const names = Array.from(
      { length: 30 },
      (_, index) => `review-${String(index).padStart(2, "0")}.md`,
    );
    const rows = names.map((name) => ({
      name,
      path: `.github/review-templates/${name}`,
      type: "file",
    }));
    const request = vi.fn<GitHubReviewTemplateRequest>(async (operation) => {
      await Promise.resolve();
      if (operation.path.endsWith("/commits")) return response([{ sha: revision }]);
      if (operation.path.endsWith("/review-templates")) return response(rows);
      const path = operation.path.slice(operation.path.indexOf(".github/"));
      return response({
        type: "file",
        path,
        encoding: "base64",
        content: Buffer.from(template).toString("base64"),
      });
    });
    const snapshot: GitHubReviewTemplateSnapshot = {};
    const first = await loadGitHubReviewTemplates(
      { request, personal: () => [], snapshot },
      subject,
    );
    expect(first.truncated).toBe(true);
    expect(request).toHaveBeenCalledTimes(22);
    request.mockClear();
    const last = await loadGitHubReviewTemplates({ request, page: 2, snapshot }, subject);
    expect(last.truncated).toBe(false);
    expect(request).toHaveBeenCalledTimes(10);
  });

  it.each([403, 429, 503])(
    "never substitutes another source after repository HTTP %d",
    async (status) => {
      const request = vi.fn<GitHubReviewTemplateRequest>().mockResolvedValue(response({}, status));
      const personal = vi.fn(() => []);
      const result = await loadGitHubReviewTemplates({ request, organization, personal }, subject);
      expect(result.templates).toEqual([]);
      expect(result.unavailable).toHaveLength(1);
      expect(request).toHaveBeenCalledTimes(1);
      expect(personal).not.toHaveBeenCalled();
    },
  );

  it("moves to the organization after the last unmatched repository page", async () => {
    const rows = (size: number): readonly object[] =>
      Array.from({ length: size }, (_, index) => {
        const name = `review-${String(index).padStart(2, "0")}.md`;
        return { name, path: `.github/review-templates/${name}`, type: "file" };
      });
    const request: GitHubReviewTemplateRequest = (operation) => {
      const primary = operation.path.includes("/8/");
      if (operation.path.endsWith("/commits"))
        return Promise.resolve(response([{ sha: revision }]));
      if (operation.path.endsWith("/review-templates"))
        return Promise.resolve(response(rows(primary ? 21 : 30)));
      const path = operation.path.slice(operation.path.indexOf(".github/"));
      const name = path.split("/").at(-1) ?? "";
      const document = template
        .replace("Default review", name)
        .replace("labels: [review]", primary ? "labels: [unmatched]" : "labels: [review]");
      return Promise.resolve(
        response({
          type: "file",
          path,
          encoding: "base64",
          content: Buffer.from(document).toString("base64"),
        }),
      );
    };
    const options = { request, organization, snapshot: {} };
    expect(await loadGitHubReviewTemplates(options, subject)).toMatchObject({
      templates: [],
      truncated: true,
    });
    const second = await loadGitHubReviewTemplates({ ...options, page: 2 }, subject);
    expect(second.templates).toHaveLength(20);
    expect(second.templates[0]?.source.kind).toBe("organization-repository");
    const last = await loadGitHubReviewTemplates({ ...options, page: 3 }, subject);
    expect(last).toMatchObject({ truncated: false });
    expect(last.templates).toHaveLength(10);
    expect(last.templates[0]?.template.name).toBe("review-20.md");
  });

  it("keeps a second page of organization templates reachable after an empty repository directory", async () => {
    const rows = Array.from({ length: 30 }, (_, index) => {
      const name = `review-${String(index).padStart(2, "0")}.md`;
      return { name, path: `.github/review-templates/${name}`, type: "file" };
    });
    let updated = false;
    const nextRevision = "c".repeat(40);
    const request: GitHubReviewTemplateRequest = (operation) => {
      if (operation.path.endsWith("/commits"))
        return Promise.resolve(response([{ sha: updated ? nextRevision : revision }]));
      if (operation.path.endsWith("/review-templates"))
        return Promise.resolve(operation.path.includes("/8/") ? response([], 404) : response(rows));
      const file = operation.path.slice(operation.path.indexOf(".github/"));
      expect(operation.query.get("ref")).toBe(revision);
      const name = file.split("/").at(-1) ?? "";
      const content = Buffer.from(template.replace("Default review", name)).toString("base64");
      return Promise.resolve(response({ type: "file", path: file, encoding: "base64", content }));
    };
    const snapshot: GitHubReviewTemplateSnapshot = {};
    const first = await loadGitHubReviewTemplates({ request, organization, snapshot }, subject);
    expect(first).toMatchObject({ truncated: true });
    expect(first.templates).toHaveLength(20);
    updated = true;
    const last = await loadGitHubReviewTemplates(
      { request, organization, page: 2, snapshot },
      subject,
    );
    expect(last).toMatchObject({ truncated: false });
    expect(last.templates).toHaveLength(10);
    expect(last.templates[0]?.template.name).toBe("review-20.md");
  });

  it("reports a failed personal store without throwing", async () => {
    const request = vi
      .fn<GitHubReviewTemplateRequest>()
      .mockResolvedValueOnce(response([{ sha: revision }]))
      .mockResolvedValueOnce(response({}, 404));
    const result = await loadGitHubReviewTemplates(
      {
        request,
        personal: () => {
          throw new Error("Synthetic storage failure");
        },
      },
      subject,
    );
    expect(result).toMatchObject({ templates: [], unavailable: ["github-response-unavailable"] });
  });

  it("refuses an oversized Markdown document explicitly", async () => {
    const request = vi
      .fn<GitHubReviewTemplateRequest>()
      .mockResolvedValueOnce(response([{ sha: revision }]))
      .mockResolvedValueOnce(response([{ path, name: "default.md", type: "file" }]))
      .mockResolvedValueOnce(getFile(template + "x".repeat(100 * 1024)));
    const result = await loadGitHubReviewTemplates({ request }, subject);
    expect(result).toMatchObject({
      templates: [],
      errors: [{ code: "limit-exceeded", key: "template", line: 1 }],
    });
  });
  it("pins the default commit and selects the repository ahead of organization and personal sources", async () => {
    const request = vi
      .fn<GitHubReviewTemplateRequest>()
      .mockResolvedValueOnce(response([{ sha: revision }]))
      .mockResolvedValueOnce(response([{ path, name: "default.md", type: "file" }]))
      .mockResolvedValueOnce(getFile(template));
    const personal = vi.fn(() => []);
    const loaded = await loadGitHubReviewTemplates({ request, personal, organization }, subject);
    expect(loaded.templates[0]?.template.sections.map(({ heading }) => heading)).toEqual([
      "Summary",
      "Risks",
    ]);
    expect(loaded.templates[0]?.source).toEqual({
      kind: "repository",
      repository: primary,
      commit: revision,
      path,
    });
    expect(request.mock.calls.map(([call]) => [call.path, call.query.get("ref")])).toEqual([
      ["/repositories/8/commits", null],
      ["/repositories/8/contents/.github/review-templates", revision],
      ["/repositories/8/contents/.github/review-templates/default.md", revision],
    ]);
    expect(personal).not.toHaveBeenCalled();
  });

  it("uses the personal revision when a committed template cannot be parsed and omits symlinks", async () => {
    const request = vi
      .fn<GitHubReviewTemplateRequest>()
      .mockResolvedValueOnce(response([{ sha: revision }]))
      .mockResolvedValueOnce(
        response([
          { path, name: "default.md", type: "file" },
          { path: ".github/review-templates/elsewhere.md", name: "elsewhere.md", type: "symlink" },
        ]),
      )
      .mockResolvedValueOnce(getFile(template.replace("version: 1", "version: unknown")));
    const loaded = await loadGitHubReviewTemplates(
      {
        request,
        personal: () => [{ body: template, digest: "b".repeat(64), revision: 3 }],
      },
      subject,
    );
    expect(request).toHaveBeenCalledTimes(3);
    expect(loaded.errors).toEqual([{ code: "invalid-value", key: "version", line: 4 }]);
    expect(loaded.templates[0]?.source).toEqual({
      kind: "personal",
      digest: "b".repeat(64),
      revision: 3,
    });
  });
});
