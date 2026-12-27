import { act, renderHook, type RenderHookResult } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-shared-primitives";
import { useCodingWorkbenchIssueIntake } from "./useCodingWorkbenchIssueIntake";

const preview = vi.hoisted(() => vi.fn());
const log = vi.hoisted(() => vi.fn());
const remotes = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
  fetchGitRemotes: remotes,
  previewCodingWorkbenchIssue: preview,
}));
vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: log }));
afterEach(() => vi.clearAllMocks());

function mount(
  scope = "task-one",
): RenderHookResult<
  ReturnType<typeof useCodingWorkbenchIssueIntake>,
  { root: string; task: string }
> {
  return renderHook(({ root, task }) => useCodingWorkbenchIssueIntake(root, task), {
    initialProps: { root: "/repo", task: scope },
  });
}

const response = {
  binding: { bindingDigest: "a".repeat(64), issueNumber: 13 },
  preview: { provenance: { ownerAndRepo: "acme/repo", issueNumber: 13 } },
};

describe("prompt-driven issue intake", () => {
  it("does not start an ordinary prompt cancelled during submit", async () => {
    const { result } = mount();
    const start = vi.fn();
    await act(async () => {
      const pending = result.current.submit("Explain the README", start);
      result.current.cancel();
      await pending;
    });
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    { available: true, truncated: true, remotes: [] },
    { available: true, truncated: false, remotes: [{ name: "origin", githubUnavailable: true }] },
  ])(
    "does not start an issue-free task after an incomplete company origin read",
    async (answer) => {
      remotes.mockResolvedValueOnce(answer);
      const { result } = mount();
      const start = vi.fn();
      await act(() =>
        result.current.submit("Implement https://git.example.test/acme/repo/issues/13", start),
      );
      expect(result.current.state.kind).toBe("failed");
      expect(preview).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    },
  );

  it("submits an ordinary prompt without an issue read", async () => {
    const { result } = mount();
    const start = vi.fn();
    await act(() => result.current.submit("Explain the README", start));
    expect(start).toHaveBeenCalledWith(undefined);
    expect(preview).not.toHaveBeenCalled();
  });

  it.each([
    "Read pull request #13",
    "Read PR acme/repo#13",
    "Read https://github.com/acme/repo/pull/13",
  ])("lets the selected GitHub Pod handle %s", async (prompt) => {
    const { result } = mount();
    const start = vi.fn();
    await act(() => result.current.submit(prompt, start, true));
    expect(start).toHaveBeenCalledWith(undefined);
    expect(preview).not.toHaveBeenCalled();
  });

  it("still resolves an explicit issue mentioned alongside a pull request", async () => {
    preview.mockResolvedValue(response);
    const { result } = mount();
    const start = vi.fn();
    await act(() => result.current.submit("Compare PR #40 with issue #13", start, true));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ issueRef: "#13" }));
  });

  it("resolves a pasted issue before starting with the server-owned digest", async () => {
    preview.mockResolvedValue(response);
    const { result } = mount();
    const start = vi.fn();
    await act(() =>
      result.current.submit("Implement https://github.com/acme/repo/issues/13", start),
    );
    expect(preview).toHaveBeenCalledWith(
      { repositoryPath: "/repo", issueRef: "https://github.com/acme/repo/issues/13" },
      expect.any(AbortSignal),
      expect.any(String),
    );
    expect(start).toHaveBeenCalledWith({
      issueRef: "https://github.com/acme/repo/issues/13",
      expectedIssueBindingDigest: "a".repeat(64),
    });
    expect(log).toHaveBeenCalledWith("[keiko] coding workbench prompt issue resolved", {
      correlationId: preview.mock.calls[0]?.[2] as unknown,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("acme/repo");
  });

  it.each([
    ["Implement #13", "#13"],
    // #3629: a parenthesized bare reference binds the task like any other.
    ["Fix the bug (#13)", "#13"],
    ["(#13) fix the bug", "#13"],
    [
      "Implement https://github.com/acme/repo/issues/13 and verify #13",
      "https://github.com/acme/repo/issues/13",
    ],
    // No server is named, so none is invented: the checkout's own server resolves it.
    ["Implement acme/repo#13", "acme/repo#13"],
    [
      "Implement acme/repo#13, see https://github.com/acme/repo/issues/13",
      "https://github.com/acme/repo/issues/13",
    ],
    [
      "[Issue](https://github.com/acme/repo/issues/13). See https://github.com/acme/repo/issues/13",
      "https://github.com/acme/repo/issues/13",
    ],
  ])("recognizes and deduplicates %s", async (prompt, issueRef) => {
    preview.mockResolvedValue(response);
    const { result } = mount();
    const start = vi.fn();
    await act(() => result.current.submit(prompt, start));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ issueRef }));
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({ issueRef: prompt.includes("verify #13") ? "#13" : issueRef }),
      expect.any(AbortSignal),
      expect.any(String),
    );
    expect(remotes).not.toHaveBeenCalled();
  });

  describe("on a connected GitHub server", () => {
    const WEB_URL = "https://git.example.test/github";
    const ISSUE = `${WEB_URL}/acme/repo/issues/13`;
    const origin = (webUrl?: string): unknown => ({
      available: true,
      remotes: [
        { name: "upstream", github: { webUrl: "https://other.example.test", ownerAndRepo: "a/b" } },
        {
          name: "origin",
          ...(webUrl === undefined ? {} : { github: { webUrl, ownerAndRepo: "acme/repo" } }),
        },
      ],
    });

    it.each([
      [`Implement ${ISSUE}`, ISSUE],
      [`Implement ${ISSUE}. Then verify acme/repo#13`, ISSUE],
      ["Implement https://GIT.example.test/github/acme/repo/issues/13", ISSUE],
    ])("binds %s", async (prompt, issueRef) => {
      remotes.mockResolvedValue(origin(WEB_URL));
      preview.mockResolvedValue(response);
      const { result } = mount();
      const start = vi.fn();
      await act(() => result.current.submit(prompt, start));
      expect(preview).toHaveBeenCalledWith(
        { repositoryPath: "/repo", issueRef },
        expect.any(AbortSignal),
        expect.any(String),
      );
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ issueRef }));
      expect(JSON.stringify(log.mock.calls)).not.toContain("example.test");
    });

    it.each(["timeout", "git-error", "git-missing"])(
      "stops visibly when the checkout's remotes cannot be read (%s)",
      async (reason) => {
        remotes.mockResolvedValue({ available: false, reason, remotes: [] });
        const { result } = mount();
        const start = vi.fn();
        await act(() => result.current.submit(`Implement ${ISSUE}`, start));
        expect(result.current.state).toMatchObject({ kind: "failed", failure: "unknown" });
        expect(start).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith(
          "[keiko] coding workbench prompt issue failed: unknown",
          expect.objectContaining({ correlationId: expect.any(String) as unknown }),
        );
      },
    );

    it("starts in a plain folder, where a link is text", async () => {
      remotes.mockResolvedValue({ available: false, reason: "not-a-repository", remotes: [] });
      const { result } = mount();
      const start = vi.fn();
      await act(() => result.current.submit(`Implement ${ISSUE}`, start));
      expect(start).toHaveBeenCalledWith(undefined);
    });

    it("refuses a link without a number like the same link on github.com", async () => {
      remotes.mockResolvedValue(origin(WEB_URL));
      const { result } = mount();
      const start = vi.fn();
      await act(() => result.current.submit(`Open ${WEB_URL}/acme/repo/issues/new`, start));
      expect(result.current.state).toMatchObject({ kind: "failed", failure: "invalid-reference" });
      expect(start).not.toHaveBeenCalled();
    });

    it("keeps one issue number on two servers distinct", async () => {
      remotes.mockResolvedValue(origin(WEB_URL));
      const { result } = mount();
      const start = vi.fn();
      const prompt = `Compare ${ISSUE} with https://github.com/acme/repo/issues/13`;
      await act(() => result.current.submit(prompt, start));
      expect(result.current.state).toMatchObject({ kind: "failed", failure: "multiple-issues" });
      expect(start).not.toHaveBeenCalled();
    });

    it("leaves a pull request link to the selected Pod", async () => {
      remotes.mockResolvedValue(origin(WEB_URL));
      const { result } = mount();
      const start = vi.fn();
      await act(() => result.current.submit(`Read ${WEB_URL}/acme/repo/pull/13`, start, true));
      expect(start).toHaveBeenCalledWith(undefined);
    });

    // A link on a server that is not this checkout's GitHub is text, as it always was.
    it.each([
      ["no connection", undefined],
      ["another server", "https://git.example.test.attacker.test/github"],
      ["a server whose name merely starts the same", "https://git.example.test/git"],
    ])("treats the link as text with %s", async (_case, webUrl) => {
      remotes.mockResolvedValue(origin(webUrl));
      const { result } = mount();
      const start = vi.fn();
      await act(() => result.current.submit(`Implement ${ISSUE}`, start));
      expect(start).toHaveBeenCalledWith(undefined);
      expect(preview).not.toHaveBeenCalled();
    });

    it("stops visibly when the checkout's server cannot be read", async () => {
      remotes.mockRejectedValue(new ApiError("SOME_CODE", "private response body", 503));
      const { result } = mount();
      const start = vi.fn();
      await act(() => result.current.submit(`Implement ${ISSUE}`, start));
      expect(result.current.state).toMatchObject({ kind: "failed", failure: "unknown" });
      expect(start).not.toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain("private response body");
    });

    it("abandons the server read after a repository switch", async () => {
      let resolve!: (value: unknown) => void;
      remotes.mockReturnValue(new Promise((done) => (resolve = done)));
      const { result, rerender } = mount();
      const start = vi.fn();
      let submitted!: Promise<void>;
      act(() => {
        submitted = result.current.submit(`Implement ${ISSUE}`, start);
      });
      rerender({ root: "/other", task: "task-two" });
      await act(async () => {
        resolve(origin(WEB_URL));
        await submitted;
      });
      expect(start).not.toHaveBeenCalled();
      expect(preview).not.toHaveBeenCalled();
    });
  });

  it("keeps equal issue numbers from different repositories distinct", async () => {
    preview.mockResolvedValue({
      ...response,
      preview: { provenance: { ownerAndRepo: "acme/current", issueNumber: 13 } },
    });
    const { result } = mount();
    const start = vi.fn();
    await act(() =>
      result.current.submit("Implement https://github.com/acme/other/issues/13 and #13", start),
    );
    expect(result.current.state).toMatchObject({ kind: "failed", failure: "multiple-issues" });
    expect(start).not.toHaveBeenCalled();
    const correlationId = preview.mock.calls.at(-1)?.[2];
    expect(correlationId).toEqual(expect.any(String));
    expect(result.current.state).toMatchObject({ correlationId });
    expect(log).toHaveBeenCalledWith(
      "[keiko] coding workbench prompt issue refused: multiple-issues",
      { correlationId, errorKind: "validation-failed", codingIssueOutcome: "multiple-issues" },
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain("acme/");
  });

  it.each([
    [
      "Compare https://github.com/acme/repo/issues/1 and https://github.com/acme/repo/issues/2",
      "multiple-issues",
    ],
    ["Implement https://github.com/acme/repo/issues/13 and #14", "multiple-issues"],
    ["Implement #14 with acme/repo#13", "multiple-issues"],
    ["Implement https://github.com/acme/repo/pull/13", "invalid-reference"],
    ["Implement https://github.com/acme/repo/issues/0", "invalid-reference"],
  ])("does not guess a binding for %s", async (prompt, failure) => {
    const { result } = mount();
    const start = vi.fn();
    await act(() => result.current.submit(prompt, start));
    expect(result.current.state).toMatchObject({ kind: "failed", failure });
    expect(start).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
  });

  it.each([
    ["CODING_WORKBENCH_ISSUE_READ_TRANSIENT_FAILURE", "read-transient-failure"],
    ["UNKNOWN_REPOSITORY", "unknown-repository"],
    ["CODING_WORKBENCH_ISSUE_REPOSITORY_NOT_CONNECTED", "repository-not-connected"],
    ["SOME_UNRELATED_CODE", "unknown"],
  ])("retains bounded failure classification for %s", async (code, failure) => {
    preview.mockRejectedValue(new ApiError(code, "private response body", 503));
    const { result } = mount();
    const start = vi.fn();
    await act(() => result.current.submit("Implement #13", start));
    expect(result.current.state).toMatchObject({ kind: "failed", failure });
    expect(start).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain("private response body");
  });

  it("abandons a read after a repository or task switch", async () => {
    let resolve!: (value: typeof response) => void;
    preview.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const { result, rerender } = mount();
    const start = vi.fn();
    let submitted!: Promise<void>;
    act(() => {
      submitted = result.current.submit("Implement #13", start);
    });
    rerender({ root: "/other", task: "task-two" });
    await act(async () => {
      resolve(response);
      await submitted;
    });
    expect(start).not.toHaveBeenCalled();
  });
});
