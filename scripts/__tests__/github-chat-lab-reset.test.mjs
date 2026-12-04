import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTHOR_TOKEN,
  REVIEWER_TOKEN,
  SYNTHETIC_LAB,
  scriptedGitHubSeed,
} from "./support/github-lab-seed-fixture.mjs";
import { readFixtureRegistry } from "../testing/github-chat-lab/fixture-registry.mjs";
import { seedGitHubLab } from "../testing/github-chat-lab/seed.mjs";

const cleanups = [];
afterEach(() => {
  for (const directory of cleanups.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(homedir(), ".keiko-github-reset-"));
  cleanups.push(directory);
  const gitHub = scriptedGitHubSeed();
  writeFileSync(
    join(directory, "session.json"),
    JSON.stringify({
      version: 1,
      syntheticOnly: true,
      organization: "example-team",
      repository: SYNTHETIC_LAB.full_name,
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(directory, "author.token"), AUTHOR_TOKEN, { mode: 0o600 });
  writeFileSync(join(directory, "reviewer.token"), REVIEWER_TOKEN, { mode: 0o600 });
  return {
    gitHub,
    reset: (headPoll) =>
      seedGitHubLab(directory, "reset", { fetchImpl: gitHub.fetchImpl, headPoll }),
    registry: () => readFixtureRegistry(directory, SYNTHETIC_LAB.id),
  };
}

describe("reset with two distinct scripted GitHub identities", () => {
  it("creates distinct generations with equivalent qualification, closes only retired fixture PRs", async () => {
    const f = fixture();
    const first = await f.reset();
    const original = f.registry().active;
    const firstNumbers = Object.values(original.pulls).map(({ number }) => number);
    f.gitHub.data.pulls.set(1000, {
      number: 1000,
      state: "open",
      title: "Not a qualification fixture",
      head: { ref: "unrelated-fixture", repo: SYNTHETIC_LAB },
      threads: [],
    });

    const second = await f.reset();
    const current = f.registry().active;
    const secondNumbers = Object.values(current.pulls).map(({ number }) => number);
    expect(first).toMatchObject({
      fixtureCount: 11,
      accountCount: 2,
      complete: true,
      fixtureDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(second).toEqual(first);
    expect(current.id).not.toBe(original.id);
    expect(f.registry().pending).toBeUndefined();
    expect(secondNumbers.every((number) => !firstNumbers.includes(number))).toBe(true);
    for (const number of firstNumbers)
      expect(f.gitHub.data.pulls.get(number)?.state).toBe("closed");
    const active = secondNumbers.map((number) => f.gitHub.data.pulls.get(number));
    expect(active.filter(({ state }) => state === "open")).toHaveLength(9);
    expect(f.gitHub.data.pulls.get(1000)?.state).toBe("open");
  });

  it("waits until GitHub shows the moved head on its pull request", async () => {
    const f = fixture();
    f.gitHub.interrupt("head-lag");
    await expect(f.reset({ attempts: 2, intervalMs: 0 })).resolves.toMatchObject({
      fixtureCount: 11,
      complete: true,
    });
    expect(f.gitHub.data.laggingHead).toBeUndefined();
  });

  it("stops with a closed reason when the moved head never appears, and resumes", async () => {
    const f = fixture();
    f.gitHub.interrupt("head-lag");
    await expect(f.reset({ attempts: 1, intervalMs: 0 })).rejects.toThrow(
      "moving-head-pull-update-pending",
    );
    await expect(f.reset()).resolves.toMatchObject({ fixtureCount: 11, complete: true });
  });

  it.each([
    ["merge", "fixture-merge-refused"],
    ["publish", "moving-head-publication-refused"],
  ])("resumes the pending generation after interrupted %s", async (phase, reason) => {
    const f = fixture();
    f.gitHub.interrupt(phase);
    await expect(f.reset()).rejects.toThrow(reason);
    const partial = f.registry();
    const pending = partial.pending;
    if (pending === undefined) throw new Error("Missing durable pending generation");
    const createdNumbers = [...f.gitHub.data.pulls.keys()];
    expect(createdNumbers.length).toBeGreaterThan(1);
    expect(partial.active).toBeUndefined();

    await expect(f.reset()).resolves.toMatchObject({
      fixtureCount: 11,
      accountCount: 2,
      complete: true,
    });
    const current = f.registry();
    const active = current.active;
    expect(current.pending).toBeUndefined();
    expect(active.id).toBe(pending.id);
    expect(f.gitHub.data.pulls.size).toBe(11);
    expect(Object.values(active.pulls).map(({ number }) => number)).toEqual(
      expect.arrayContaining(createdNumbers),
    );
    const moved = active.pulls["moving-head"];
    expect(moved).toMatchObject({ initialDraftObserved: true, initialHeadSha: expect.any(String) });
    expect(moved.headSha).not.toBe(moved.initialHeadSha);
    expect(f.gitHub.data.pulls.get(moved.number)?.draft).toBe(false);
  });
});
