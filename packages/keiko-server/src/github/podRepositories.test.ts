import { afterEach, describe, expect, it, vi } from "vitest";
import { proveGitHubRepositories } from "./podRepositories.js";

type Body = Record<string, unknown> | unknown[];
type ProbeResult =
  | { readonly status: "read"; readonly body: unknown; readonly more: boolean }
  | { readonly status: "failed"; readonly reason: "unreachable" | "repository-unavailable" };

const MAX_REPOSITORIES = 50;
const OWNER = "fixture-organization";

function repositories(count: number): { id: number; owner: string; name: string }[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    owner: OWNER,
    name: `repo-${String(index + 1)}`,
  }));
}

function read(body: Body): ProbeResult {
  return { status: "read", body, more: false };
}

function repositoryBody(path: string): Body {
  const name = path.slice(`/repos/${OWNER}/`.length);
  return { id: Number(name.slice("repo-".length)), owner: { login: OWNER }, name };
}

interface Harness {
  readonly probe: (path: string, params?: Record<string, string>) => Promise<ProbeResult>;
  readonly started: string[];
  readonly peak: () => number;
  readonly release: (path: string) => void;
  readonly releaseAll: () => void;
  readonly pending: () => string[];
}

/** A probe whose every request stays open until the test releases it. */
function gatedProbe(onStart?: (path: string) => ProbeResult | undefined): Harness {
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  let inFlight = 0;
  let peak = 0;
  const probe = async (path: string): Promise<ProbeResult> => {
    started.push(path);
    const early = onStart?.(path);
    if (early !== undefined) return early;
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise<void>((resolve) => gates.set(path, resolve));
    inFlight -= 1;
    return read(path.endsWith("/pulls") ? [] : repositoryBody(path));
  };
  const release = (path: string): void => {
    gates.get(path)?.();
    gates.delete(path);
  };
  return {
    probe,
    started,
    peak: () => peak,
    release,
    releaseAll: (): void => {
      for (const path of [...gates.keys()]) release(path);
    },
    pending: () => [...gates.keys()],
  };
}

async function drain(harness: Harness, settled: () => boolean): Promise<void> {
  for (let turn = 0; turn < 2000 && !settled(); turn += 1) {
    harness.releaseAll();
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("proveGitHubRepositories", () => {
  it("verifies the supported maximum with bounded concurrency and keeps the input order", async () => {
    const harness = gatedProbe();
    let done = false;
    const outcome = proveGitHubRepositories(harness.probe, repositories(MAX_REPOSITORIES)).then(
      (result) => {
        done = true;
        return result;
      },
    );
    await drain(harness, () => done);
    const result = await outcome;
    expect(harness.peak()).toBeGreaterThan(1);
    expect(harness.peak()).toBeLessThanOrEqual(4);
    expect(Array.isArray(result)).toBe(true);
    expect((result as readonly { id: number }[]).map(({ id }) => id)).toEqual(
      repositories(MAX_REPOSITORIES).map(({ id }) => id),
    );
    expect(harness.started).toHaveLength(MAX_REPOSITORIES * 2);
  });

  it("keeps the two requests of one repository serial", async () => {
    const harness = gatedProbe();
    let done = false;
    const outcome = proveGitHubRepositories(harness.probe, repositories(8)).then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(harness.started.every((path) => !path.endsWith("/pulls"))).toBe(true);
    await drain(harness, () => done);
    await outcome;
  });

  it("starts no further request once the caller aborts and returns a failure, not a partial list", async () => {
    const harness = gatedProbe();
    const controller = new AbortController();
    const outcome = proveGitHubRepositories(harness.probe, repositories(MAX_REPOSITORIES), {
      signal: controller.signal,
    });
    await Promise.resolve();
    for (const path of harness.pending().slice(0, 2)) harness.release(path);
    await Promise.resolve();
    controller.abort();
    const startedAtAbort = harness.started.length;
    harness.releaseAll();
    await Promise.resolve();
    harness.releaseAll();
    const result = await outcome;
    expect(result).toEqual({ status: "failed", reason: "unreachable" });
    expect(harness.started.length).toBeLessThan(MAX_REPOSITORIES * 2);
    expect(harness.started.length - startedAtAbort).toBeLessThanOrEqual(4);
  });

  it("fails the whole verification when the overall deadline passes", async () => {
    vi.useFakeTimers();
    const harness = gatedProbe();
    const outcome = proveGitHubRepositories(harness.probe, repositories(MAX_REPOSITORIES), {
      deadlineMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(999);
    const startedBefore = harness.started.length;
    await vi.advanceTimersByTimeAsync(1);
    harness.releaseAll();
    await Promise.resolve();
    harness.releaseAll();
    const result = await outcome;
    expect(result).toEqual({ status: "failed", reason: "unreachable" });
    expect(harness.started.length).toBeLessThanOrEqual(startedBefore + 4);
    expect(harness.started.length).toBeLessThan(MAX_REPOSITORIES * 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("hands the deadline signal to the request so a hung request is cancelled", async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const probe = (
      _path: string,
      _params?: Record<string, string>,
      signal?: AbortSignal,
    ): Promise<ProbeResult> => {
      seen = signal;
      return new Promise<ProbeResult>((resolve) => {
        signal?.addEventListener("abort", () => {
          resolve({ status: "failed", reason: "unreachable" });
        });
      });
    };
    const outcome = proveGitHubRepositories(probe, repositories(1), { deadlineMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(seen?.aborted).toBe(true);
    expect(await outcome).toEqual({ status: "failed", reason: "unreachable" });
  });

  it("returns the closed reason of the first failing repository in input order", async () => {
    const harness = gatedProbe((path) =>
      path === `/repos/${OWNER}/repo-3`
        ? { status: "failed", reason: "repository-unavailable" }
        : path === `/repos/${OWNER}/repo-5`
          ? { status: "failed", reason: "unreachable" }
          : undefined,
    );
    let done = false;
    const outcome = proveGitHubRepositories(harness.probe, repositories(MAX_REPOSITORIES)).then(
      (result) => {
        done = true;
        return result;
      },
    );
    await drain(harness, () => done);
    expect(await outcome).toEqual({ status: "failed", reason: "repository-unavailable" });
    expect(harness.started.length).toBeLessThan(MAX_REPOSITORIES * 2);
  });

  it("rejects an unusable repository identity with the closed reason", async () => {
    const harness = gatedProbe();
    const result = await proveGitHubRepositories(harness.probe, [
      { id: 1, owner: "not a slug!", name: "x" },
    ]);
    expect(result).toEqual({ status: "failed", reason: "repository-unavailable" });
    expect(harness.started).toHaveLength(0);
  });

  it("stops when the probe's own request context is no longer current", async () => {
    let current = true;
    const harness = gatedProbe();
    const probe = Object.assign(harness.probe, { scope: { current: () => current } });
    const outcome = proveGitHubRepositories(probe, repositories(MAX_REPOSITORIES));
    await Promise.resolve();
    current = false;
    harness.releaseAll();
    await Promise.resolve();
    harness.releaseAll();
    expect(await outcome).toEqual({ status: "failed", reason: "unreachable" });
    expect(harness.started.length).toBeLessThan(MAX_REPOSITORIES * 2);
  });
});
