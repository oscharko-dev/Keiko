import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertLabRepository, labJobLogApi } from "../testing/github-chat-lab/lab-api.mjs";
import { withLabLock } from "../testing/github-chat-lab/lab-lock.mjs";
import { mergeFixtureSuffix } from "../testing/github-chat-lab/merge-link-fixtures.mjs";
import { provisionRepository } from "../testing/github-chat-lab/seed-author.mjs";
import {
  loadLabAuthorSession,
  loadLabSession,
  privateLabRoot,
} from "../testing/github-chat-lab/lab-session.mjs";

const REPO = "example-team/synthetic-lab-project";
const AUTHOR = "synthetic-author-fixture-token";
const REVIEWER = "synthetic-reviewer-fixture-token";
const DEAD_PID = 1_900_000_000;
const cleanups = [];

it("keeps qualification merge generations in the private lab directory", () => {
  expect(mergeFixtureSuffix()).toBe("");
  expect(mergeFixtureSuffix("after-base-update")).toBe("-after-base-update");
  for (const invalid of ["", "../previous", "record.json", "x".repeat(33)]) {
    expect(() => mergeFixtureSuffix(invalid)).toThrow("merge-fixture-generation-invalid");
  }
});

function scratch(root = homedir()) {
  const directory = mkdtempSync(join(root, ".keiko-github-guard-"));
  cleanups.push(directory);
  return directory;
}

function privateSession(directory, fields = {}) {
  const descriptor = {
    version: 1,
    syntheticOnly: true,
    repository: REPO,
    organization: "example-team",
    ...fields,
  };
  writeFileSync(join(directory, "session.json"), JSON.stringify(descriptor), { mode: 0o600 });
  writeFileSync(join(directory, "author.token"), AUTHOR, { mode: 0o600 });
  writeFileSync(join(directory, "reviewer.token"), REVIEWER, { mode: 0o600 });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of cleanups.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("private GitHub lab directory and credentials", () => {
  it("accepts a private directory outside the checkout with two distinct mode-0600 credentials", () => {
    const directory = scratch();
    privateSession(directory);
    expect(loadLabSession(directory)).toEqual({
      directory: realpathSync(directory),
      repository: REPO,
      authorToken: AUTHOR,
      reviewerToken: REVIEWER,
    });
  });

  it("refuses a copied session whose repository is outside its explicitly allowed organization", () => {
    const directory = scratch();
    privateSession(directory, { repository: "another-team/synthetic-lab-project" });
    expect(() => loadLabAuthorSession(directory)).toThrow("lab-organization-mismatch");
  });

  it.each([
    ["temporary directory", () => scratch(tmpdir()), "unsafe-private-directory"],
    [
      "symbolic alias",
      () => {
        const directory = scratch();
        const link = join(directory, "alias");
        symlinkSync(scratch(), link, "dir");
        return link;
      },
      "unsafe-private-directory",
    ],
    [
      "group-readable directory",
      () => {
        const directory = scratch();
        chmodSync(directory, 0o750);
        return directory;
      },
      "unsafe-private-directory",
    ],
    [
      "nested under a worktree",
      () => {
        const directory = scratch();
        writeFileSync(join(directory, ".git"), "gitdir: synthetic");
        const child = join(directory, "child");
        mkdirSync(child, { mode: 0o700 });
        return child;
      },
      "private-directory-inside-worktree",
    ],
  ])("refuses a %s", (_, makeDirectory, reason) => {
    expect(() => privateLabRoot(makeDirectory())).toThrow(reason);
  });

  it.each([
    ["author", loadLabAuthorSession],
    ["reviewer", loadLabSession],
  ])("refuses group access to the %s credential", (actor, load) => {
    const directory = scratch();
    privateSession(directory);
    chmodSync(join(directory, `${actor}.token`), 0o640);
    expect(() => load(directory)).toThrow(`${actor}-token-file-invalid`);
  });

  it("refuses a credential symlink even when its target is owner-readable", () => {
    const directory = scratch();
    privateSession(directory);
    const credential = join(directory, "author.token");
    rmSync(credential);
    symlinkSync(join(directory, "reviewer.token"), credential);
    expect(() => loadLabAuthorSession(directory)).toThrow("author-token-file-invalid");
  });
});

describe("GitHub lab repository admission", () => {
  const PRIVATE_REPO = {
    private: true,
    full_name: REPO,
    fork: false,
    archived: false,
    id: 12,
    default_branch: "main",
    description: "Synthetic GitHub connector qualification lab",
  };
  function directReply(overrides) {
    return vi.fn(() =>
      Promise.resolve({
        status: 200,
        value: { ...PRIVATE_REPO, ...overrides },
        headers: new globalThis.Headers(),
      }),
    );
  }

  it("accepts the exact privately authorized non-fork repository", async () => {
    const api = directReply({});
    await expect(assertLabRepository(api, REPO)).resolves.toMatchObject(PRIVATE_REPO);
    expect(api).toHaveBeenCalledExactlyOnceWith(`/repos/${REPO}`);
  });

  it("refuses an unmarked private repo before issuing any write", async () => {
    const api = directReply({ description: "Ordinary private engineering repository" });
    await expect(provisionRepository(api, REPO)).rejects.toThrow("synthetic-lab-marker-required");
    expect(api.mock.calls).toEqual([[`/repos/${REPO}`, { statusOnly: true }], [`/repos/${REPO}`]]);
  });

  it.each([
    { private: false },
    { fork: true },
    { archived: true },
    { full_name: "example-team/wrong-lab" },
  ])("refuses an unsafe or mismatching repository %#", async (metadata) => {
    await expect(assertLabRepository(directReply(metadata), REPO)).rejects.toThrow(
      "synthetic-private-repository-required",
    );
  });
});

describe("GitHub lab session lock", () => {
  it("fails closed when the owner record cannot prove a positive process identifier", async () => {
    const directory = scratch();
    const generation = join(directory, "work-project.lock.000000000001");
    mkdirSync(generation, { mode: 0o700 });
    writeFileSync(join(generation, "owner.json"), JSON.stringify({ pid: -1 }), { mode: 0o600 });
    const run = vi.fn();
    await expect(withLabLock(directory, run)).rejects.toThrow("lab-already-running");
    expect(run).not.toHaveBeenCalled();
  });

  it("recovers a recorded dead owner without admitting a concurrent live contender", async () => {
    const directory = scratch();
    const deadGeneration = join(directory, "work-project.lock.000000000001");
    mkdirSync(deadGeneration, { mode: 0o700 });
    writeFileSync(join(deadGeneration, "owner.json"), JSON.stringify({ pid: DEAD_PID }), {
      mode: 0o600,
    });
    const originalSignal = process.kill;
    const signal = vi.spyOn(process, "kill").mockImplementation((pid, name) => {
      if (pid === DEAD_PID && name === 0)
        throw Object.assign(new Error("fixture unavailable"), { code: "ESRCH" });
      return originalSignal(pid, name);
    });
    const contender = vi.fn();
    const result = await withLabLock(directory, async () => {
      await expect(withLabLock(directory, contender)).rejects.toThrow("lab-already-running");
      return "recovered";
    });
    expect(signal).toHaveBeenCalledWith(DEAD_PID, 0);
    expect(result).toBe("recovered");
    expect(contender).not.toHaveBeenCalled();
    expect(existsSync(deadGeneration)).toBe(false);
    await expect(withLabLock(directory, () => "reusable")).resolves.toBe("reusable");
  });

  it.each([true, false])(
    "preserves the original run outcome when cleanup fails (%s)",
    async (success) => {
      const directory = scratch();
      const primary = new Error("primary-fixture-refusal");
      const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const result = withLabLock(directory, () => {
        const legacy = join(directory, "lab.lock");
        if (existsSync(legacy)) {
          rmSync(legacy);
          mkdirSync(legacy);
        } else {
          const generation = readdirSync(directory).find((name) =>
            name.startsWith("work-project.lock."),
          );
          if (generation === undefined) throw new Error("lock generation missing");
          mkdirSync(join(directory, generation, "released"));
        }
        if (!success) throw primary;
        return "original";
      });
      if (success) await expect(result).resolves.toBe("original");
      else await expect(result).rejects.toBe(primary);
      expect(warn).toHaveBeenCalledExactlyOnceWith("GitHub lab lock cleanup failed.\n");
    },
  );
});

describe("the lab's independent read of a job log", () => {
  const ROUTE = "/repos/fixture/sample/actions/jobs/77/logs";
  const STORAGE = "https://productionresultssa1.blob.core.windows.net/log?sig=x";

  it("sends the credential to the API only and follows the one redirect to GitHub's storage", async () => {
    const calls = [];
    const fetchImpl = (url, init) => {
      calls.push({ url: String(url), headers: { ...init.headers } });
      return Promise.resolve(
        calls.length === 1
          ? new globalThis.Response(null, { status: 302, headers: { location: STORAGE } })
          : new globalThis.Response("line one\n##[error]boom\n"),
      );
    };
    const text = await labJobLogApi("lab-token", { fetchImpl })(ROUTE);
    expect(text).toBe("line one\n##[error]boom\n");
    expect(calls[0].headers.Authorization).toBe("Bearer lab-token");
    expect(calls[1].url).toBe(STORAGE);
    expect(calls[1].headers.Authorization).toBeUndefined();
  });

  it.each([
    ["a storage host that is not GitHub's", "https://evil.example.com/log"],
    ["plain http", "http://x.blob.core.windows.net/log"],
    ["user information", "https://u:p@x.blob.core.windows.net/log"],
    ["no address", null],
  ])("refuses %s", async (_case, location) => {
    const fetchImpl = () =>
      Promise.resolve(
        new globalThis.Response(null, {
          status: 302,
          headers: location === null ? {} : { location },
        }),
      );
    await expect(labJobLogApi("lab-token", { fetchImpl })(ROUTE)).rejects.toThrow(
      /storage|redirect/u,
    );
  });

  it("refuses a route that is not a job log", async () => {
    await expect(
      labJobLogApi("lab-token", { fetchImpl: () => Promise.resolve(new globalThis.Response("")) })(
        "/user",
      ),
    ).rejects.toThrow("bad-api-route");
  });
});
