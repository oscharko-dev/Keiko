import { describe, expect, it, vi } from "vitest";
import { loadGitHubReviewTemplates, type GitHubReviewTemplateRequest } from "./reviewTemplates.js";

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
  it.each([50, 51])("bounds a template folder with %i eligible files", async (count) => {
    const rows = Array.from({ length: count }, (_, index) => {
      const name = `review-${String(index).padStart(2, "0")}.md`;
      return { name, path: `.github/review-templates/${name}`, type: "file" };
    });
    const request = vi.fn<GitHubReviewTemplateRequest>(async (operation) => {
      await Promise.resolve();
      if (operation.path.endsWith("/commits")) return response([{ sha: revision }]);
      expect(operation.query.get("ref")).toBe(revision);
      if (operation.path.endsWith("/review-templates")) return response(rows);
      const path = operation.path.slice(operation.path.indexOf(".github/"));
      const name = path.split("/").at(-1) ?? "";
      const body = template.replace("Default review", name);
      return response({
        type: "file",
        path,
        encoding: "base64",
        content: Buffer.from(body).toString("base64"),
      });
    });
    const personal = vi.fn(() => []);
    const choice = await loadGitHubReviewTemplates({ request, personal, organization }, subject);
    if (count === 50) {
      expect(choice.templates).toHaveLength(50);
      expect(choice.templates.at(-1)?.template.name).toBe("review-49.md");
      expect(request).toHaveBeenCalledTimes(52);
    } else {
      expect(choice.templates).toEqual([]);
      expect(choice.errors).toEqual([{ code: "limit-exceeded", key: "directory" }]);
      expect(request).toHaveBeenCalledTimes(2);
    }
    expect(personal).not.toHaveBeenCalled();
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

  it("moves to the organization after checking every repository template", async () => {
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
    const choice = await loadGitHubReviewTemplates({ request, organization }, subject);
    expect(choice.templates).toHaveLength(30);
    expect(choice.templates.at(-1)?.source.kind).toBe("organization-repository");
    expect(choice.templates.at(-1)?.template.name).toBe("review-29.md");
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
  it("checks GitHub's declared file size before it needs encoded content", async () => {
    const request = vi
      .fn<GitHubReviewTemplateRequest>()
      .mockResolvedValueOnce(response([{ sha: revision }]))
      .mockResolvedValueOnce(response([{ path, name: "default.md", type: "file" }]))
      .mockResolvedValueOnce(response({ path, type: "file", size: 24_001, encoding: "none" }));
    const result = await loadGitHubReviewTemplates({ request }, subject);
    expect(result).toMatchObject({
      templates: [],
      errors: [{ code: "limit-exceeded", key: "template", line: 1 }],
    });
  });

  it("loads the default branch template even when the pull request head defines a different one", async () => {
    const head = "b".repeat(40);
    const request = vi.fn<GitHubReviewTemplateRequest>(async (operation) => {
      await Promise.resolve();
      if (operation.path.endsWith("/commits")) return response([{ sha: revision }]);
      if (operation.path.endsWith("/review-templates"))
        return response([{ path, name: "default.md", type: "file" }]);
      return getFile(
        operation.query.get("ref") === head
          ? template.replace("Default review", "Untrusted head review")
          : template,
      );
    });
    const personal = vi.fn(() => []);
    const loaded = await loadGitHubReviewTemplates(
      { request, personal, organization },
      { ...subject, ...{ snapshot: { head, base: revision } } },
    );
    expect(loaded.templates[0]?.template.name).toBe("Default review");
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

  it("refuses an invalid committed template without reading another tier or symlinks", async () => {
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
    const personal = vi.fn(() => [{ body: template, digest: "b".repeat(64), revision: 3 }]);
    const loaded = await loadGitHubReviewTemplates({ request, personal, organization }, subject);
    expect(request).toHaveBeenCalledTimes(3);
    expect(loaded.errors).toEqual([{ code: "invalid-value", key: "version", line: 4 }]);
    expect(loaded.templates).toEqual([]);
    expect(personal).not.toHaveBeenCalled();
  });
});
