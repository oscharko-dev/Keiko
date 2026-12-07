import { describe, expect, it, vi, type Mock } from "vitest";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { executeGitHubMutation, gitHubCreationReceipt } from "./everydayMutation.js";
import { createGitHubReadProvider } from "./provider.js";
import { gitHubReviewWriteWire } from "./requests.js";
import { gitHubDraftRelease, previewGitHubRelease } from "./release.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import type { GitHubReviewSubmitPorts } from "./reviewPublication.js";

const repository = { id: 17, owner: "fixture", name: "sample" };
const endpoints = githubConnectionEndpoints("https://github.com");
if (!endpoints) throw new Error("Missing endpoints");
const binding = {
  accountId: 31,
  endpoints,
  scope: createGitHubRepositoryScope([repository], 17, 1),
};

function response(
  body: unknown,
  status = 200,
): { kind: "response"; status: number; body: unknown; headers: Headers } {
  return { kind: "response" as const, body, status, headers: new Headers() };
}
function ports(): {
  read: Mock<GitHubReviewSubmitPorts["read"]>;
  write: Mock<GitHubReviewSubmitPorts["write"]>;
  current: Mock<() => boolean>;
} {
  return {
    read: vi.fn<GitHubReviewSubmitPorts["read"]>(),
    write: vi.fn<GitHubReviewSubmitPorts["write"]>(),
    current: vi.fn(() => true),
  };
}
const DRAFT = {
  id: 501,
  tag_name: "v1.2.0",
  target_commitish: "main",
  name: "Release 1.2.0",
  body: "Notes",
  draft: true,
  prerelease: false,
  published_at: null,
};

describe("release writes", () => {
  it("sends a creation as a draft whatever the caller says", () => {
    const wire = gitHubReviewWriteWire({
      kind: "everyday",
      repositoryId: 17,
      tool: "github.create-release",
      args: { tag: "v1.2.0", title: "Release", target: "main", prerelease: true },
    });
    expect(wire?.method).toBe("POST");
    expect(wire?.path).toBe("/repositories/17/releases");
    expect(JSON.parse(wire?.body ?? "null")).toEqual({
      tag_name: "v1.2.0",
      draft: true,
      name: "Release",
      target_commitish: "main",
      prerelease: true,
    });
  });

  it.each([{ tag: "refs/heads/main" }, { tag: "v1", target: "HEAD" }, { tag: "bad..tag" }, {}])(
    "refuses an unsafe tag or target %j",
    (args) => {
      expect(
        gitHubReviewWriteWire({
          kind: "everyday",
          repositoryId: 17,
          tool: "github.create-release",
          args,
        }),
      ).toBeUndefined();
    },
  );

  it("publishes by id with a draft:false patch only", () => {
    const wire = gitHubReviewWriteWire({
      kind: "everyday",
      repositoryId: 17,
      tool: "github.publish-release",
      args: { releaseId: 501, title: "ignored" },
    });
    expect(wire).toMatchObject({ method: "PATCH", path: "/repositories/17/releases/501" });
    expect(JSON.parse(wire?.body ?? "null")).toEqual({ draft: false });
  });

  it("completes a creation only after an independent readback of the draft", async () => {
    const p = ports();
    p.write.mockResolvedValue(response({ id: 501 }, 201));
    p.read.mockResolvedValue(response(DRAFT));
    await expect(
      executeGitHubMutation(
        "github.create-release",
        { tag: "v1.2.0", title: "Release 1.2.0", body: "Notes", target: "main" },
        binding,
        p,
      ),
    ).resolves.toEqual({ outcome: "completed", id: 501 });
    expect(p.read).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/repositories/17/releases/501" }),
    );
  });

  it.each([
    ["published instead of draft", { ...DRAFT, draft: false }],
    ["another tag", { ...DRAFT, tag_name: "v9" }],
    ["another body", { ...DRAFT, body: "Other" }],
    ["another target", { ...DRAFT, target_commitish: "dev" }],
    ["another id", { ...DRAFT, id: 502 }],
  ])("reports an unknown outcome when the readback shows %s", async (_name, row) => {
    const p = ports();
    p.write.mockResolvedValue(response({ id: 501 }, 201));
    p.read.mockResolvedValue(response(row));
    await expect(
      executeGitHubMutation(
        "github.create-release",
        { tag: "v1.2.0", title: "Release 1.2.0", body: "Notes", target: "main" },
        binding,
        p,
      ),
    ).resolves.toMatchObject({ outcome: "refused", reason: "outcome-unknown" });
  });

  it("keeps the release id as the private receipt of a creation", () => {
    const request = {
      kind: "everyday",
      repositoryId: 17,
      tool: "github.create-release",
      args: { tag: "v1" },
    } as const;
    expect(gitHubCreationReceipt(request, response({ id: 501 }, 201))).toEqual({
      id: 501,
      number: 501,
    });
  });

  it("refuses a publication that was not approved before any request", async () => {
    const p = ports();
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, p),
    ).resolves.toMatchObject({ outcome: "refused", reason: "confirmation-required" });
    expect(p.write).not.toHaveBeenCalled();
  });

  it("publishes the approved draft and verifies it is published", async () => {
    const p = ports();
    const pin = gitHubDraftRelease(DRAFT, 17, 501);
    if (pin === undefined) throw new Error("fixture");
    p.write.mockResolvedValue(response({ ...DRAFT, draft: false }));
    p.read
      .mockResolvedValueOnce(response(DRAFT))
      .mockResolvedValueOnce(
        response({ ...DRAFT, draft: false, published_at: "2026-01-01T00:00:00Z" }),
      );
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "completed", id: 501 });
  });

  it("refuses to publish a draft that changed after the approval", async () => {
    const p = ports();
    const pin = gitHubDraftRelease(DRAFT, 17, 501);
    p.read.mockResolvedValue(response({ ...DRAFT, body: "Edited after approval" }));
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "refused", reason: "approval-stale" });
    expect(p.write).not.toHaveBeenCalled();
  });
});

describe("the draft a person is asked to publish", () => {
  it("previews a draft by repository id and pins its content", async () => {
    const read = vi.fn(() => Promise.resolve(response(DRAFT)));
    const pin = await previewGitHubRelease(binding, { releaseId: 501 }, read);
    expect(pin).toMatchObject({ id: 501, tag: "v1.2.0", target: "main" });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/repositories/17/releases/501" }),
    );
  });

  it.each([
    ["an already published release", { ...DRAFT, draft: false }],
    ["another release", { ...DRAFT, id: 9 }],
    ["a malformed tag", { ...DRAFT, tag_name: 5 }],
    ["a malformed prerelease flag", { ...DRAFT, prerelease: "no" }],
  ])("refuses %s", async (_name, row) => {
    const read = vi.fn(() => Promise.resolve(response(row)));
    await expect(previewGitHubRelease(binding, { releaseId: 501 }, read)).resolves.toEqual({
      reason: "invalid-arguments",
    });
  });

  it("refuses a repository outside the Pod scope without reading", async () => {
    const read = vi.fn();
    await expect(
      previewGitHubRelease(binding, { repository: "other/x", releaseId: 501 }, read),
    ).resolves.toEqual({ reason: "repository-outside-scope" });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("release reads", () => {
  const context: ManagedMcpInvocationContext = {
    invocationId: "i",
    correlationId: "release-read-correlation",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };
  function tool(
    name: string,
    body: unknown,
  ): { run: ManagedMcpTool<ManagedMcpInvocationContext>; request: Mock } {
    const request = vi.fn(() => Promise.resolve({ ...response(body), more: false }));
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

  it("lists releases by repository id and marks their text untrusted", async () => {
    const { run, request } = tool("github.releases", [DRAFT]);
    const { data } = await run.execute({ page: 2 }, context);
    expect(request).toHaveBeenCalledWith(
      binding,
      expect.objectContaining({ path: "/repositories/17/releases" }),
      context,
    );
    expect(data.items).toEqual([
      expect.objectContaining({
        id: "501",
        name: "v1.2.0",
        commit: "main",
        state: "draft",
        draft: true,
        text: "Notes",
        untrusted: true,
      }),
    ]);
  });

  it("reads one release by id and refuses an answer for another id", async () => {
    const same = tool("github.release", DRAFT);
    await expect(same.run.execute({ releaseId: 501 }, context)).resolves.toMatchObject({
      data: { outcome: "succeeded" },
    });
    expect(same.request).toHaveBeenCalledWith(
      binding,
      expect.objectContaining({ path: "/repositories/17/releases/501" }),
      context,
    );
    const other = tool("github.release", { ...DRAFT, id: 9 });
    await expect(other.run.execute({ releaseId: 501 }, context)).resolves.toMatchObject({
      isError: true,
      data: { reason: "github-response-unavailable" },
    });
  });

  it("refuses a release read without an id and one outside the Pod", async () => {
    const { run, request } = tool("github.release", DRAFT);
    await expect(run.execute({}, context)).resolves.toMatchObject({ isError: true });
    await expect(
      run.execute({ releaseId: 501, repository: "other/x" }, context),
    ).resolves.toMatchObject({ isError: true, data: { reason: "repository-outside-scope" } });
    expect(request).not.toHaveBeenCalled();
  });
});
