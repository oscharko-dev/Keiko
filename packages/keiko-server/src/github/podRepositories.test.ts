import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GITHUB_POD_VERIFICATION_CONCURRENCY,
  gitHubPodVerificationBudgetMs,
  proveEachGitHubRepository,
  proveGitHubRepositories,
} from "./podRepositories.js";

type Body = Record<string, unknown> | unknown[];
type ProbeResult =
  | { readonly status: "read"; readonly body: unknown; readonly more: boolean }
  | {
      readonly status: "failed";
      readonly reason:
        | "unreachable"
        | "repository-unavailable"
        | "ip-allow-list-blocked"
        | "sso-authorization-required"
        | "primary-rate-limit"
        | "secondary-rate-limit"
        | "invalid-or-expired-token";
    };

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
  /** Requests for a repository's pulls that started while its own metadata read was still open. */
  readonly overlaps: string[];
}

/** A probe whose every request stays open until the test releases it. */
function gatedProbe(onStart?: (path: string) => ProbeResult | undefined): Harness {
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const overlaps: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const probe = async (path: string): Promise<ProbeResult> => {
    started.push(path);
    if (path.endsWith("/pulls") && gates.has(path.slice(0, -"/pulls".length))) overlaps.push(path);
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
    overlaps,
  };
}

/**
 * Resolves once every promise continuation that is ready has run. The microtask queue is emptied
 * before the next macrotask starts, so this does not depend on how many awaits the code under
 * test happens to chain.
 */
const quiet = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const metadataPaths = (ids: readonly number[]): string[] =>
  ids.map((id) => `/repos/${OWNER}/repo-${String(id)}`);

async function drain(harness: Harness, settled: () => boolean, turn = 0): Promise<void> {
  if (settled()) return;
  if (turn > MAX_REPOSITORIES * 4) throw new Error("the verification did not settle");
  harness.releaseAll();
  await quiet();
  return drain(harness, settled, turn + 1);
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
    expect(harness.peak()).toBe(GITHUB_POD_VERIFICATION_CONCURRENCY);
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
    // The first requests are the metadata reads of the first repositories, one per worker.
    expect(harness.pending()).toEqual(metadataPaths([1, 2, 3, 4]));
    // Releasing one metadata read starts that repository's second request and no other.
    harness.release(`/repos/${OWNER}/repo-2`);
    await quiet();
    expect(harness.pending()).toEqual([
      ...metadataPaths([1, 3, 4]),
      `/repos/${OWNER}/repo-2/pulls`,
    ]);
    await drain(harness, () => done);
    await outcome;
    expect(harness.overlaps).toEqual([]);
    expect(harness.started).toHaveLength(8 * 2);
  });

  it("verifies one repository at a time when asked to", async () => {
    const harness = gatedProbe();
    let done = false;
    const outcome = proveGitHubRepositories(harness.probe, repositories(5), {
      concurrency: 1,
    }).then((result) => {
      done = true;
      return result;
    });
    await drain(harness, () => done);
    expect(harness.peak()).toBe(1);
    expect((await outcome) as readonly { id: number }[]).toHaveLength(5);
  });

  it("returns an empty list for no repository without a request or a pending timer", async () => {
    vi.useFakeTimers();
    const harness = gatedProbe();
    expect(await proveGitHubRepositories(harness.probe, [])).toEqual([]);
    expect(harness.started).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no further request once the caller aborts and returns a failure, not a partial list", async () => {
    const harness = gatedProbe();
    const controller = new AbortController();
    const outcome = proveGitHubRepositories(harness.probe, repositories(MAX_REPOSITORIES), {
      signal: controller.signal,
    });
    for (const path of harness.pending().slice(0, 2)) harness.release(path);
    await quiet();
    // Four metadata reads and the second request of the two released repositories.
    expect(harness.started).toHaveLength(6);
    controller.abort();
    harness.releaseAll();
    const result = await outcome;
    expect(result).toEqual({ status: "failed", reason: "unreachable" });
    expect(harness.started).toHaveLength(6);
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
    const result = await outcome;
    expect(result).toEqual({ status: "failed", reason: "unreachable" });
    expect(startedBefore).toBe(GITHUB_POD_VERIFICATION_CONCURRENCY);
    expect(harness.started).toHaveLength(startedBefore);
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

  it("returns the closed reason of the first refusal and asks no repository after it", async () => {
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
    // The refusal has settled while the sibling reads are still open.
    await quiet();
    await drain(harness, () => done);
    expect(await outcome).toEqual({ status: "failed", reason: "repository-unavailable" });
    // The refusal of the third repository ends it: the fifth is never asked.
    expect(harness.started).toEqual(metadataPaths([1, 2, 3, 4]));
  });

  it("lets a healthy maximum-size Pod finish when every request takes half its own timeout", async () => {
    vi.useFakeTimers();
    const slow = (path: string): Promise<ProbeResult> =>
      new Promise((resolve) => {
        setTimeout(() => {
          resolve(read(path.endsWith("/pulls") ? [] : repositoryBody(path)));
        }, 15_000);
      });
    const outcome = proveGitHubRepositories(slow, repositories(MAX_REPOSITORIES));
    await vi.advanceTimersByTimeAsync(gitHubPodVerificationBudgetMs(MAX_REPOSITORIES, 4));
    const result = await outcome;
    expect("status" in result ? result : result.map(({ id }) => id)).toEqual(
      repositories(MAX_REPOSITORIES).map(({ id }) => id),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("derives the budget from the requests a verification of that size can make", () => {
    // 50 repositories, four at a time: 13 rounds of two requests, each within its 30 s timeout.
    const worstHealthy = 13 * 2 * 30_000;
    const budget = gitHubPodVerificationBudgetMs(MAX_REPOSITORIES, 4);
    expect(budget).toBeGreaterThanOrEqual(worstHealthy);
    // No more than one further request of slack: a hung verification is not kept much longer.
    expect(budget).toBeLessThanOrEqual(worstHealthy + 30_000);
    expect(gitHubPodVerificationBudgetMs(1, 4)).toBeLessThan(budget);
    // A width of zero or less counts as one, never as a division by zero.
    expect(gitHubPodVerificationBudgetMs(4, 0)).toBe(gitHubPodVerificationBudgetMs(4, 1));
  });

  it("ends a verification whose request outlives every transport timeout", async () => {
    vi.useFakeTimers();
    const stalled = (): Promise<ProbeResult> => new Promise<ProbeResult>(() => undefined);
    const hung = (
      _path: string,
      _params?: Record<string, string>,
      signal?: AbortSignal,
    ): Promise<ProbeResult> =>
      Promise.race([
        stalled(),
        new Promise<ProbeResult>((resolve) => {
          signal?.addEventListener("abort", () => {
            resolve({ status: "failed", reason: "unreachable" });
          });
        }),
      ]);
    const outcome = proveGitHubRepositories(hung, repositories(4));
    await vi.advanceTimersByTimeAsync(gitHubPodVerificationBudgetMs(4, 4));
    expect(await outcome).toEqual({ status: "failed", reason: "unreachable" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no further provider request once one repository has refused the save", async () => {
    const refused = `/repos/${OWNER}/repo-1`;
    const harness = gatedProbe((path) =>
      path === refused ? { status: "failed", reason: "repository-unavailable" } : undefined,
    );
    const outcome = proveGitHubRepositories(harness.probe, repositories(4));
    // The refusal settles first; the three metadata reads of the siblings are still open.
    await quiet();
    expect(harness.pending()).toEqual(metadataPaths([2, 3, 4]));
    harness.releaseAll();
    expect(await outcome).toEqual({ status: "failed", reason: "repository-unavailable" });
    expect(harness.started.filter((path) => path.endsWith("/pulls"))).toEqual([]);
    expect(harness.started).toHaveLength(4);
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
    current = false;
    harness.releaseAll();
    expect(await outcome).toEqual({ status: "failed", reason: "unreachable" });
    expect(harness.started).toEqual(metadataPaths([1, 2, 3, 4]));
  });

  it("refuses a repository whose stored id is not the one GitHub returns", async () => {
    const harness = gatedProbe();
    const outcome = proveGitHubRepositories(harness.probe, [
      { id: 99, owner: OWNER, name: "repo-1" },
    ]);
    harness.releaseAll();
    expect(await outcome).toEqual({ status: "failed", reason: "repository-unavailable" });
    // The pull requests of a repository that is not the stored one are never read.
    expect(harness.started).toEqual(metadataPaths([1]));
  });

  it("refuses an answer that is no pull request list", async () => {
    const probe = (path: string): Promise<ProbeResult> =>
      Promise.resolve(read(path.endsWith("/pulls") ? { message: "ok" } : repositoryBody(path)));
    expect(await proveGitHubRepositories(probe, repositories(1))).toEqual({
      status: "failed",
      reason: "not-github-api",
    });
  });

  it("starts nothing further and cancels open requests when a request throws", async () => {
    const failure = new Error("storage unavailable");
    const signals: AbortSignal[] = [];
    const started: string[] = [];
    const probe = (
      path: string,
      _params?: Record<string, string>,
      signal?: AbortSignal,
    ): Promise<ProbeResult> => {
      started.push(path);
      if (signal !== undefined) signals.push(signal);
      if (path === `/repos/${OWNER}/repo-2`) return Promise.reject(failure);
      return new Promise<ProbeResult>((resolve) => {
        signal?.addEventListener("abort", () => {
          resolve(read(repositoryBody(path)));
        });
      });
    };
    await expect(proveGitHubRepositories(probe, repositories(MAX_REPOSITORIES))).rejects.toBe(
      failure,
    );
    await quiet();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(started).toEqual(metadataPaths([1, 2, 3, 4]));
  });
});

describe("proveEachGitHubRepository", () => {
  it("decides a repository the token cannot read on its own and still asks the others", async () => {
    const harness = gatedProbe((path) =>
      path === `/repos/${OWNER}/repo-2`
        ? { status: "failed", reason: "repository-unavailable" }
        : undefined,
    );
    let done = false;
    const outcome = proveEachGitHubRepository(harness.probe, repositories(6)).then((result) => {
      done = true;
      return result;
    });
    await drain(harness, () => done);
    const result = await outcome;
    if ("status" in result) throw new Error("Expected one proof per repository.");
    expect(result.map((proof) => ("status" in proof ? proof.reason : proof.id))).toEqual([
      1,
      "repository-unavailable",
      3,
      4,
      5,
      6,
    ]);
    // The refused repository costs one request, every other one its two.
    expect(harness.started).toHaveLength(1 + 5 * 2);
    expect(harness.peak()).toBeLessThanOrEqual(GITHUB_POD_VERIFICATION_CONCURRENCY);
  });

  it.each(["ip-allow-list-blocked", "sso-authorization-required"] as const)(
    "holds back only the repository an organization refuses with %s",
    async (reason) => {
      const harness = gatedProbe((path) =>
        path === `/repos/${OWNER}/repo-2` ? { status: "failed", reason } : undefined,
      );
      let done = false;
      const outcome = proveEachGitHubRepository(harness.probe, repositories(3)).then((result) => {
        done = true;
        return result;
      });
      await drain(harness, () => done);
      const result = await outcome;
      if ("status" in result) throw new Error("Expected one proof per repository.");
      expect(result.map((proof) => ("status" in proof ? proof.reason : proof.id))).toEqual([
        1,
        reason,
        3,
      ]);
    },
  );

  it.each(["primary-rate-limit", "secondary-rate-limit", "invalid-or-expired-token"] as const)(
    "ends the whole verification on %s and asks no further repository",
    async (reason) => {
      const harness = gatedProbe((path) =>
        path === `/repos/${OWNER}/repo-3` ? { status: "failed", reason } : undefined,
      );
      let done = false;
      const outcome = proveEachGitHubRepository(harness.probe, repositories(MAX_REPOSITORIES)).then(
        (result) => {
          done = true;
          return result;
        },
      );
      // The refusal has settled while the sibling reads are still open.
      await quiet();
      await drain(harness, () => done);
      expect(await outcome).toEqual({ status: "failed", reason });
      expect(harness.started).toEqual(metadataPaths([1, 2, 3, 4]));
    },
  );

  it("returns an interruption, not proofs, when the caller aborts", async () => {
    const harness = gatedProbe();
    const controller = new AbortController();
    const outcome = proveEachGitHubRepository(harness.probe, repositories(8), {
      signal: controller.signal,
    });
    controller.abort();
    harness.releaseAll();
    expect(await outcome).toEqual({ status: "failed", reason: "unreachable" });
  });

  it("returns no proof for no repository", async () => {
    const harness = gatedProbe();
    expect(await proveEachGitHubRepository(harness.probe, [])).toEqual([]);
    expect(harness.started).toEqual([]);
  });
});
