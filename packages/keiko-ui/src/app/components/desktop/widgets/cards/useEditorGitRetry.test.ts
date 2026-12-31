import { act, renderHook, type RenderHookResult } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { ApiError } from "@/lib/api";
import { useEditorGitRetry } from "./useEditorGitRetry";

vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));

const DEADLINE = new ApiError("GIT_READ_TIMEOUT", "internal", 504);

afterEach(() => {
  vi.clearAllMocks();
});

function outcomes(): (string | undefined)[] {
  return vi
    .mocked(reportClientDiagnostic)
    .mock.calls.flatMap(([, options]) =>
      options?.gitClientOperation === undefined ? [] : [options.gitClientOperation.outcome],
    );
}

interface Target {
  readonly root?: string;
  readonly file: string;
}

type Hook = RenderHookResult<ReturnType<typeof useEditorGitRetry>, Target>;

function renderRetry(): Hook {
  return renderHook(({ root = "/repo", file }: Target) => useEditorGitRetry(root, file), {
    initialProps: { file: "a.ts" },
  });
}

async function read(
  hook: Hook,
  signal: AbortSignal | undefined,
  request: () => Promise<string>,
  options: { readonly retry?: (() => void) | undefined; readonly isCurrent?: () => boolean } = {
    retry: vi.fn(),
  },
): Promise<void> {
  await act(async () => {
    await hook.result.current
      .read({
        operation: "blame-read",
        signal,
        request,
        answer: () => ({ available: true }),
        retry: options.retry,
        isCurrent: options.isCurrent,
      })
      .catch(() => undefined);
  });
}

function reachDeadline(hook: Hook, signal: AbortSignal): Promise<void> {
  return read(hook, signal, () => Promise.reject(DEADLINE));
}

describe("useEditorGitRetry", () => {
  it("records an unread Retry once as superseded when the file changes", async () => {
    const hook = renderRetry();
    await reachDeadline(hook, new AbortController().signal);
    act(() => hook.result.current.retry?.());
    expect(hook.result.current.busy).toBe(true);

    hook.rerender({ file: "b.ts" });

    expect(outcomes()).toEqual(["retry-superseded"]);
    expect(hook.result.current).toMatchObject({ busy: false, retry: undefined });
  });

  it("records a Retry whose read is already cancelled once as superseded", async () => {
    const hook = renderRetry();
    await reachDeadline(hook, new AbortController().signal);
    act(() => hook.result.current.retry?.());

    await read(hook, AbortSignal.abort(), () => Promise.resolve("late"));

    expect(outcomes()).toEqual(["retry-superseded"]);
    expect(hook.result.current).toMatchObject({ busy: false, retry: undefined });
  });

  it.each([
    ["answer", (): Promise<string> => Promise.resolve("late")],
    ["failure", (): Promise<string> => Promise.reject(DEADLINE)],
  ])("ends with a dismissed read and ignores its late %s", async (_name, settle) => {
    const hook = renderRetry();
    await reachDeadline(hook, new AbortController().signal);
    act(() => hook.result.current.retry?.());
    const dismissed = new AbortController();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running!: Promise<unknown>;
    await act(async () => {
      running = hook.result.current
        .read({
          operation: "blame-read",
          signal: dismissed.signal,
          request: () => held.then(settle),
          answer: () => ({ available: true }),
          retry: vi.fn(),
        })
        .catch(() => undefined);
    });
    expect(hook.result.current.busy).toBe(true);
    await act(async () => {
      dismissed.abort();
    });
    expect(hook.result.current).toMatchObject({ busy: false, retry: undefined });

    await act(async () => {
      release();
      await running;
    });

    expect(outcomes()).toEqual(["retry-superseded"]);
    expect(hook.result.current).toMatchObject({ busy: false, retry: undefined });
  });

  it.each([
    ["has no way to repeat itself", { retry: undefined }],
    ["belongs to something no longer shown", { retry: vi.fn(), isCurrent: (): boolean => false }],
  ])("offers no Retry for a deadline of a read that %s", async (_name, options) => {
    const hook = renderRetry();
    await read(hook, new AbortController().signal, () => Promise.reject(DEADLINE), options);

    expect(hook.result.current).toMatchObject({ busy: false, retry: undefined });
  });

  it("offers no Retry for a read with a missing abort signal", async () => {
    const hook = renderRetry();
    await read(hook, undefined, () => Promise.reject(DEADLINE));
    expect(hook.result.current).toMatchObject({ busy: false, retry: undefined });
  });

  it.each([
    ["retry-recovered", (): Promise<string> => Promise.resolve("fresh"), undefined],
    [
      "retry-failed",
      (): Promise<string> => Promise.reject(new Error("offline")),
      expect.any(Function),
    ],
  ])("settles an active read once as %s and ignores a later abort", async (...row) => {
    const [outcome, request, retry] = row;
    const hook = renderRetry();
    const controller = new AbortController();
    await reachDeadline(hook, controller.signal);
    act(() => hook.result.current.retry?.());
    await read(hook, controller.signal, request);
    expect(hook.result.current).toMatchObject({ busy: false, retry });
    await act(async () => {
      controller.abort();
    });
    expect(outcomes()).toEqual([outcome]);
  });

  it.each([
    ["an unavailable gutter", { available: false }, "failed"],
    ["a status Git could not read", { available: false, reason: "git-error" }, "failed"],
    ["another deadline", { available: false, reason: "timeout" }, "timed-out"],
    ["a folder that is no repository", { available: false, reason: "not-a-repository" }, undefined],
  ])("after a Retry that ends with %s", async (_case, answer, cause) => {
    const hook = renderRetry();
    const { signal } = new AbortController();
    await reachDeadline(hook, signal);
    expect(hook.result.current).toMatchObject({ retry: expect.any(Function), cause: "timed-out" });

    act(() => hook.result.current.retry?.());
    await act(async () => {
      await hook.result.current.read({
        operation: "blame-read",
        signal,
        request: () => Promise.resolve("answered"),
        answer: () => answer,
        retry: vi.fn(),
      });
    });

    expect(hook.result.current).toMatchObject({
      busy: false,
      ...(cause === undefined ? { retry: undefined } : { retry: expect.any(Function), cause }),
    });
  });

  it("shows no notice for a first read that fails without a deadline", async () => {
    const hook = renderRetry();
    await read(hook, new AbortController().signal, () => Promise.reject(new Error("offline")));
    expect(hook.result.current.retry).toBeUndefined();
  });

  it("runs once although it is pressed twice", async () => {
    const hook = renderRetry();
    const repeat = vi.fn();
    await read(hook, new AbortController().signal, () => Promise.reject(DEADLINE), {
      retry: repeat,
    });
    act(() => hook.result.current.retry?.());
    act(() => hook.result.current.retry?.());

    expect(repeat).toHaveBeenCalledOnce();
    expect(hook.result.current.busy).toBe(true);
    expect(hook.result.current.retry).toBeDefined();
  });

  it("keeps a waiting Retry while a background refresh replaces its read", async () => {
    const hook = renderRetry();
    const first = new AbortController();
    await reachDeadline(hook, first.signal);
    let answer!: (value: string) => void;
    let replacing!: Promise<void>;
    await act(async () => {
      first.abort();
      replacing = hook.result.current
        .read({
          operation: "blame-read",
          signal: new AbortController().signal,
          request: () =>
            new Promise<string>((resolve) => {
              answer = resolve;
            }),
          answer: () => ({ available: true }),
          retry: vi.fn(),
        })
        .then(() => undefined);
    });
    expect(hook.result.current).toMatchObject({ busy: false, retry: expect.any(Function) });

    await act(async () => {
      answer("fresh");
      await replacing;
    });

    expect(hook.result.current).toMatchObject({ busy: false, retry: undefined });
    expect(outcomes()).toEqual([]);
  });

  it("drops the waiting Retry of the previous file although a read of the next one runs", async () => {
    const hook = renderRetry();
    const first = new AbortController();
    await reachDeadline(hook, first.signal);

    hook.rerender({ file: "b.ts" });
    await act(async () => {
      first.abort();
      void hook.result.current.read({
        operation: "blame-read",
        signal: new AbortController().signal,
        request: () => new Promise<string>(() => undefined),
        answer: () => ({ available: true }),
        retry: vi.fn(),
      });
    });

    expect(hook.result.current.retry).toBeUndefined();
  });

  it("keeps the folder's status Retry for another file and drops it with the folder", async () => {
    const hook = renderRetry();
    await act(async () => {
      await hook.result.current
        .read({
          operation: "status-read",
          signal: new AbortController().signal,
          request: () => Promise.reject(DEADLINE),
          answer: () => ({ available: true }),
          retry: vi.fn(),
        })
        .catch(() => undefined);
    });

    hook.rerender({ file: "b.ts" });
    expect(hook.result.current.retry).toBeDefined();
    act(() => hook.result.current.retry?.());
    hook.rerender({ file: "c.ts" });
    expect(hook.result.current.busy).toBe(true);

    hook.rerender({ root: "/other", file: "c.ts" });
    expect(hook.result.current).toMatchObject({ busy: false, retry: undefined });
  });
});
