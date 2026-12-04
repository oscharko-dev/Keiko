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
