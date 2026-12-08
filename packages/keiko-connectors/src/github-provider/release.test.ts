import { describe, expect, it, vi, type Mock } from "vitest";
import { createManagedMcpHost } from "@oscharko-dev/keiko-mcp";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { executeGitHubMutation, gitHubCreationReceipt } from "./everydayMutation.js";
import { createGitHubReadProvider } from "./provider.js";
import { gitHubReviewWriteWire } from "./requests.js";
import { previewGitHubRelease, type GitHubReleasePin } from "./release.js";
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
const ASSET = {
  id: 7001,
  name: "keiko-1.2.0.tgz",
  size: 1_048_576,
  digest: "sha256:" + "d".repeat(64),
  state: "uploaded",
};
const DRAFT = {
  id: 501,
  tag_name: "v1.2.0",
  target_commitish: "main",
  name: "Release 1.2.0",
  body: "Notes",
  draft: true,
  prerelease: false,
  published_at: null,
  assets: [ASSET],
};

const HEAD = "a".repeat(40);
const MOVED = "b".repeat(40);
const TAG_OBJECT = "c".repeat(40);
const RELEASE = "/repositories/17/releases/501";
const TAG_REF = "/repositories/17/git/ref/tags/v1.2.0";
const HEAD_REF = "/repositories/17/git/ref/heads/main";

type Reply = ReturnType<typeof response>;
/** GitHub as the release reads see it: one answer per path, a missing path as 404. */
function github(routes: Readonly<Record<string, Reply | readonly Reply[]>>): Mock {
  const served = new Map<string, number>();
  return vi.fn((request: { readonly path: string }) => {
    const route = routes[request.path];
    if (route === undefined) return Promise.resolve(response({ message: "Not Found" }, 404));
    const replies = Array.isArray(route) ? route : [route];
    const index = served.get(request.path) ?? 0;
    served.set(request.path, index + 1);
    return Promise.resolve(replies[Math.min(index, replies.length - 1)]);
  });
}
const commitRef = (sha: string): Reply => response({ object: { type: "commit", sha } });
const NEW_TAG = { [RELEASE]: response(DRAFT), [HEAD_REF]: commitRef(HEAD) };

async function approvedPin(routes: Readonly<Record<string, Reply>>): Promise<GitHubReleasePin> {
  const pin = await previewGitHubRelease(binding, { releaseId: 501 }, github(routes));
  if ("reason" in pin) throw new Error("fixture: " + pin.reason);
  return pin;
}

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

  it("publishes by id with the approved content, pinning a new tag to the approved commit", () => {
    const request = {
      kind: "everyday",
      repositoryId: 17,
      tool: "github.publish-release",
      args: { releaseId: 501, title: "ignored" },
    } as const;
    // Nothing is published without the content the person approved on the card.
    expect(gitHubReviewWriteWire(request)).toBeUndefined();
    const approvedRelease = {
      tag: "v1.2.0",
      title: "Release 1.2.0",
      body: "Notes",
      prerelease: true,
      commit: HEAD,
      tagExists: false,
      assets: [{ id: 7001 }],
    };
    const content = {
      draft: false,
      tag_name: "v1.2.0",
      name: "Release 1.2.0",
      body: "Notes",
      prerelease: true,
    };
    const pinned = gitHubReviewWriteWire({ ...request, approvedRelease });
    expect(pinned).toMatchObject({ method: "PATCH", path: "/repositories/17/releases/501" });
    expect(JSON.parse(pinned?.body ?? "null")).toEqual({ ...content, target_commitish: HEAD });
    const existing = gitHubReviewWriteWire({
      ...request,
      approvedRelease: { ...approvedRelease, tagExists: true },
    });
    expect(JSON.parse(existing?.body ?? "null")).toEqual(content);
    expect(
      gitHubReviewWriteWire({
        ...request,
        approvedRelease: { ...approvedRelease, commit: "main" },
      }),
    ).toBeUndefined();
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

  it("publishes the approved draft at the approved commit and verifies its tag", async () => {
    const p = ports();
    const pin = await approvedPin(NEW_TAG);
    expect(pin).toMatchObject({ commit: HEAD, tagExists: false, title: "Release 1.2.0" });
    const published = { ...DRAFT, draft: false, published_at: "2026-01-01T00:00:00Z" };
    p.write.mockResolvedValue(response({ ...DRAFT, draft: false }));
    p.read.mockImplementation(
      github({
        [RELEASE]: [response(DRAFT), response(published)],
        [HEAD_REF]: commitRef(HEAD),
        [TAG_REF]: [response({ message: "Not Found" }, 404), commitRef(HEAD)],
      }),
    );
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "completed", id: 501 });
    const sent = p.write.mock.calls[0]?.[0];
    expect(sent).toMatchObject({
      approvedRelease: { tag: "v1.2.0", title: "Release 1.2.0", commit: HEAD, tagExists: false },
    });
  });

  it("reports an unknown outcome when the published tag names another commit", async () => {
    const p = ports();
    const pin = await approvedPin(NEW_TAG);
    const published = { ...DRAFT, draft: false, published_at: "2026-01-01T00:00:00Z" };
    p.write.mockResolvedValue(response({ ...DRAFT, draft: false }));
    p.read.mockImplementation(
      github({
        [RELEASE]: [response(DRAFT), response(published)],
        [HEAD_REF]: commitRef(HEAD),
        [TAG_REF]: [response({ message: "Not Found" }, 404), commitRef(MOVED)],
      }),
    );
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "refused", reason: "outcome-unknown" });
  });

  it.each([
    ["the draft changed", { [RELEASE]: response({ ...DRAFT, body: "Edited" }) }],
    ["the target branch moved", { [HEAD_REF]: commitRef(MOVED) }],
    ["the tag appeared elsewhere", { [TAG_REF]: commitRef(MOVED) }],
    [
      "a file was attached",
      { [RELEASE]: response({ ...DRAFT, assets: [ASSET, { ...ASSET, id: 7002, name: "x.bin" }] }) },
    ],
    [
      "a file was replaced",
      { [RELEASE]: response({ ...DRAFT, assets: [{ ...ASSET, id: 7003 }] }) },
    ],
    ["a file was removed", { [RELEASE]: response({ ...DRAFT, assets: [] }) }],
  ])("refuses to publish when %s after the approval", async (_name, changed) => {
    const p = ports();
    const pin = await approvedPin(NEW_TAG);
    p.read.mockImplementation(github({ ...NEW_TAG, ...changed }));
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "refused", reason: "approval-stale" });
    expect(p.write).not.toHaveBeenCalled();
  });

  it("leaves an existing tag where it is when publishing", async () => {
    const p = ports();
    const routes = { [RELEASE]: response(DRAFT), [TAG_REF]: commitRef(MOVED) };
    const pin = await approvedPin(routes);
    expect(pin).toMatchObject({ commit: MOVED, tagExists: true });
    const published = { ...DRAFT, draft: false, published_at: "2026-01-01T00:00:00Z" };
    p.write.mockResolvedValue(response({ ...DRAFT, draft: false }));
    p.read.mockImplementation(
      github({ ...routes, [RELEASE]: [response(DRAFT), response(published)] }),
    );
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "completed" });
    const sent = p.write.mock.calls[0]?.[0];
    if (sent === undefined) throw new Error("fixture: no write");
    expect(JSON.parse(gitHubReviewWriteWire(sent)?.body ?? "null")).not.toHaveProperty(
      "target_commitish",
    );
  });

  const PUBLISHED = { ...DRAFT, draft: false, published_at: "2026-01-01T00:00:00Z" };

  it.each([
    ["another text", { ...PUBLISHED, body: "Other" }],
    ["another title", { ...PUBLISHED, name: "Release 9" }],
    ["another tag", { ...PUBLISHED, tag_name: "v9" }],
    ["another pre-release flag", { ...PUBLISHED, prerelease: true }],
  ])("reports an unknown outcome when the published release shows %s", async (_name, row) => {
    const p = ports();
    const routes = { [RELEASE]: response(DRAFT), [TAG_REF]: commitRef(MOVED) };
    const pin = await approvedPin(routes);
    p.write.mockResolvedValue(response({ ...DRAFT, draft: false }));
    p.read.mockImplementation(github({ ...routes, [RELEASE]: [response(DRAFT), response(row)] }));
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "refused", reason: "outcome-unknown" });
  });

  it.each([
    ["an extra file", [ASSET, { ...ASSET, id: 7002, name: "x.bin" }], "outcome-unknown"],
    ["a removed file", [], "outcome-unknown"],
    ["a replaced file", [{ ...ASSET, id: 7003 }], "outcome-unknown"],
  ])("reports an unknown outcome when the published release has %s", async (_name, assets) => {
    const p = ports();
    const routes = { [RELEASE]: response(DRAFT), [TAG_REF]: commitRef(MOVED) };
    const pin = await approvedPin(routes);
    p.write.mockResolvedValue(response({ ...DRAFT, draft: false }));
    p.read.mockImplementation(
      github({ ...routes, [RELEASE]: [response(DRAFT), response({ ...PUBLISHED, assets })] }),
    );
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "refused", reason: "outcome-unknown" });
  });

  it("completes when the published release carries the approved files in another order", async () => {
    const p = ports();
    const second = { ...ASSET, id: 7002, name: "x.bin" };
    const routes = {
      [RELEASE]: response({ ...DRAFT, assets: [ASSET, second] }),
      [TAG_REF]: commitRef(MOVED),
    };
    const pin = await approvedPin(routes);
    p.write.mockResolvedValue(response({ ...DRAFT, draft: false }));
    p.read.mockImplementation(
      github({
        ...routes,
        [RELEASE]: [
          response({ ...DRAFT, assets: [ASSET, second] }),
          response({ ...PUBLISHED, assets: [second, ASSET] }),
        ],
      }),
    );
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "completed" });
  });

  it("reports an unknown outcome when an existing tag moved after the approval", async () => {
    const p = ports();
    const pin = await approvedPin({ [RELEASE]: response(DRAFT), [TAG_REF]: commitRef(MOVED) });
    p.write.mockResolvedValue(response({ ...DRAFT, draft: false }));
    p.read.mockImplementation(
      github({
        [RELEASE]: [response(DRAFT), response(PUBLISHED)],
        [TAG_REF]: [commitRef(MOVED), commitRef(HEAD)],
      }),
    );
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "refused", reason: "outcome-unknown" });
  });

  it("verifies an existing annotated tag through the commit it names", async () => {
    const p = ports();
    const annotated = {
      [RELEASE]: response(DRAFT),
      [TAG_REF]: response({ object: { type: "tag", sha: TAG_OBJECT } }),
      ["/repositories/17/git/tags/" + TAG_OBJECT]: commitRef(MOVED),
    };
    const pin = await approvedPin(annotated);
    expect(pin).toMatchObject({ commit: MOVED, tagExists: true });
    p.write.mockResolvedValue(response({ ...DRAFT, draft: false }));
    p.read.mockImplementation(
      github({ ...annotated, [RELEASE]: [response(DRAFT), response(PUBLISHED)] }),
    );
    await expect(
      executeGitHubMutation("github.publish-release", { releaseId: 501 }, binding, {
        ...p,
        approvedRelease: pin,
      }),
    ).resolves.toMatchObject({ outcome: "completed" });
  });
});

describe("the draft a person is asked to publish", () => {
  it("previews a draft by repository id and pins its content and its tag's commit", async () => {
    const read = github(NEW_TAG);
    const pin = await previewGitHubRelease(binding, { releaseId: 501 }, read);
    expect(pin).toMatchObject({
      id: 501,
      tag: "v1.2.0",
      target: "main",
      title: "Release 1.2.0",
      body: "Notes",
      prerelease: false,
      commit: HEAD,
      tagExists: false,
      assets: [ASSET],
    });
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ path: RELEASE }));
  });

  it("pins every file the draft carries, ordered by ID, and reads a missing digest as none", async () => {
    const later = { ...ASSET, id: 9000, name: "notes.pdf", size: 512, digest: null };
    const pin = await approvedPin({
      ...NEW_TAG,
      [RELEASE]: response({ ...DRAFT, assets: [later, { ...ASSET, digest: undefined }] }),
    });
    expect(pin.assets).toEqual([{ ...ASSET, digest: null }, later]);
    const bare = await approvedPin({ ...NEW_TAG, [RELEASE]: response({ ...DRAFT, assets: [] }) });
    expect(bare.assets).toEqual([]);
    expect(bare.digest).not.toBe(pin.digest);
  });

  it("names the commit an annotated tag points at", async () => {
    const annotated = response({ object: { type: "tag", sha: TAG_OBJECT } });
    const routes = {
      [RELEASE]: response(DRAFT),
      [TAG_REF]: annotated,
      [`/repositories/17/git/tags/${TAG_OBJECT}`]: commitRef(MOVED),
    };
    await expect(approvedPin(routes)).resolves.toMatchObject({ commit: MOVED, tagExists: true });
  });

  it("takes a commit target as it is and refuses a target that is no branch", async () => {
    const onCommit = { ...DRAFT, target_commitish: HEAD };
    await expect(approvedPin({ [RELEASE]: response(onCommit) })).resolves.toMatchObject({
      commit: HEAD,
    });
    const read = github({ [RELEASE]: response(DRAFT) });
    await expect(previewGitHubRelease(binding, { releaseId: 501 }, read)).resolves.toEqual({
      reason: "invalid-arguments",
    });
  });

  it.each([
    ["a tag object that names no commit", response({ object: { type: "tree", sha: HEAD } })],
    ["a malformed ref", response({ object: { type: "commit", sha: "short" } })],
    ["no ref object", response({})],
  ])("refuses %s", async (_name, tag) => {
    const read = github({ [RELEASE]: response(DRAFT), [TAG_REF]: tag });
    await expect(previewGitHubRelease(binding, { releaseId: 501 }, read)).resolves.toEqual({
      reason: "github-response-unavailable",
    });
  });

  it.each([
    ["an already published release", { ...DRAFT, draft: false }],
    ["another release", { ...DRAFT, id: 9 }],
    ["a malformed tag", { ...DRAFT, tag_name: 5 }],
    ["a malformed prerelease flag", { ...DRAFT, prerelease: "no" }],
    ["no file list", { ...DRAFT, assets: undefined }],
    ["a file list that is no list", { ...DRAFT, assets: {} }],
    ["a file without a name", { ...DRAFT, assets: [{ ...ASSET, name: "" }] }],
    ["a file of negative size", { ...DRAFT, assets: [{ ...ASSET, size: -1 }] }],
    ["a file without an ID", { ...DRAFT, assets: [{ ...ASSET, id: 0 }] }],
    ["a file without a state", { ...DRAFT, assets: [{ ...ASSET, state: 1 }] }],
    ["a malformed digest", { ...DRAFT, assets: [{ ...ASSET, digest: 5 }] }],
    [
      "more files than GitHub allows",
      { ...DRAFT, assets: Array.from({ length: 1001 }, () => ASSET) },
    ],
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
    const { run, request } = tool("github.releases", [
      DRAFT,
      { ...DRAFT, id: 502, prerelease: true },
    ]);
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
        base: "main",
        state: "draft",
        draft: true,
        prerelease: false,
        text: "Notes",
        untrusted: true,
      }),
      expect.objectContaining({ id: "502", state: "draft", draft: true, prerelease: true }),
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

  // The host validates every result against the read's declared schema, as Chat does: a field the
  // schema does not name fails the whole read there, which a direct `execute` never shows.
  it.each([
    ["github.releases", {}, [DRAFT]],
    ["github.release", { releaseId: 501 }, DRAFT],
  ] as const)("serves %s through the managed host's result schema", async (name, args, body) => {
    const request = vi.fn(() => Promise.resolve({ ...response(body), more: false }));
    const provider = createGitHubReadProvider({
      binding: () => binding,
      request,
      activity: { recordRead: vi.fn() },
      maxTextBytes: () => 4096,
    });
    const host = createManagedMcpHost({ providers: [provider], log: { write: () => undefined } });
    try {
      await host.admit("release-schema-correlation");
      await expect(host.call(name, args, context)).resolves.toMatchObject({
        outcome: "succeeded",
        items: [expect.objectContaining({ name: "v1.2.0", base: "main" })],
      });
    } finally {
      await host.close();
    }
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

// The REST accounting grades these routes for github.publish-release (SECONDARY_READS in
// scripts/testing/github-chat-lab/openapi-inventory.mjs): a new read changes both lists (#4617).
const PUBLICATION_ROUTES = [
  "GET /repos/{owner}/{repo}/git/ref/{ref}",
  "GET /repos/{owner}/{repo}/git/tags/{tag_sha}",
];

function publicationRoute(path: string): string | undefined {
  return path.startsWith("/repositories/17/git/ref/")
    ? PUBLICATION_ROUTES[0]
    : path.startsWith("/repositories/17/git/tags/")
      ? PUBLICATION_ROUTES[1]
      : undefined;
}

describe("the routes a publication reads", () => {
  it("reads only the git routes the REST accounting grades for it", async () => {
    const annotated = {
      [RELEASE]: response(DRAFT),
      [TAG_REF]: response({ object: { type: "tag", sha: TAG_OBJECT } }),
      [`/repositories/17/git/tags/${TAG_OBJECT}`]: commitRef(MOVED),
    };
    const read = github(annotated);
    await previewGitHubRelease(binding, { releaseId: 501 }, read);
    const paths = read.mock.calls.map(([request]) => (request as { path: string }).path);
    const routes = paths.map(publicationRoute).filter((route) => route !== undefined);
    expect([...new Set(routes)].sort()).toEqual(PUBLICATION_ROUTES);
  });
});
