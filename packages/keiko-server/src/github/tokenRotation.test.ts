import { describe, expect, it } from "vitest";
import type { GitHubStoredPod } from "./podStore.js";
import {
  GITHUB_ROTATION_STEP_REPOSITORIES,
  isGitHubTokenRotationIntent,
  isGitHubTokenRotationKey,
  takeGitHubRotationStep,
} from "./tokenRotation.js";

// Only the repositories of a stored Pod matter to a step.
function pod(name: string, ids: readonly number[]): GitHubStoredPod {
  return {
    id: name,
    repositories: ids.map((id) => ({ id, owner: "fixture-organization", name: `r${String(id)}` })),
  } as unknown as GitHubStoredPod;
}

const range = (from: number, count: number): number[] =>
  Array.from({ length: count }, (_, index) => from + index);

describe("takeGitHubRotationStep", () => {
  it("takes the leading Pods whose unproven repositories fit the limit", () => {
    const pods = [pod("a", range(0, 3)), pod("b", range(3, 3)), pod("c", range(6, 3))];
    const step = takeGitHubRotationStep(pods, new Set(), 6);
    expect(step.map(({ id }) => id)).toEqual(["a", "b"]);
  });

  it("always takes one Pod, also one that alone is over the limit", () => {
    const pods = [pod("a", range(0, 9)), pod("b", range(9, 1))];
    expect(takeGitHubRotationStep(pods, new Set(), 4).map(({ id }) => id)).toEqual(["a"]);
  });

  it("counts a repository two Pods share once, and a proven one not at all", () => {
    const pods = [pod("a", [1, 2]), pod("b", [2, 3]), pod("c", [3, 4]), pod("d", [5, 6])];
    // Unproven and distinct: 2 after a, 2 after b (1 is proven), 3 after c, 5 after d.
    const step = takeGitHubRotationStep(pods, new Set([1]), 3);
    expect(step.map(({ id }) => id)).toEqual(["a", "b", "c"]);
  });

  it("takes nothing from no Pod and everything when it all fits", () => {
    expect(takeGitHubRotationStep([], new Set(), 5)).toEqual([]);
    const pods = [pod("a", range(0, 50)), pod("b", range(50, 50))];
    expect(takeGitHubRotationStep(pods, new Set(), GITHUB_ROTATION_STEP_REPOSITORIES)).toEqual(
      pods,
    );
  });

  it("keeps a step within one fifth of GitHub's hourly request budget", () => {
    // Two requests prove one repository; an authenticated token has 5,000 requests an hour.
    expect(GITHUB_ROTATION_STEP_REPOSITORIES * 2).toBeLessThanOrEqual(1000);
  });
});

describe("rotation keys and records", () => {
  const UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  it.each([
    ["a random UUID", UUID, true],
    ["an upper-case UUID", UUID.toUpperCase(), false],
    ["a UUID with text after it", `${UUID}x`, false],
    ["a record", `${UUID}|${UUID}|1|${UUID}|1`, false],
    ["a number", 5, false],
  ])("reads %s as a key: %s", (_label, value, expected) => {
    expect(isGitHubTokenRotationKey(value)).toBe(expected);
  });

  it.each([
    [
      "key, replaced and new connection with their generations",
      `${UUID}|${UUID}|3|${UUID}|1`,
      true,
    ],
    ["a record without generations", `${UUID}|${UUID}|${UUID}`, false],
    ["a generation of zero", `${UUID}|${UUID}|0|${UUID}|1`, false],
    ["a generation that is no number", `${UUID}|${UUID}|x|${UUID}|1`, false],
    ["a generation of seven digits", `${UUID}|${UUID}|1234567|${UUID}|1`, false],
    ["a connection id with its prefix", `${UUID}|github:${UUID}|1|${UUID}|1`, false],
    ["a line break inside", `${UUID}|${UUID}|1|${UUID}|1\n`, false],
  ])("reads %s as a record: %s", (_label, value, expected) => {
    expect(isGitHubTokenRotationIntent(value)).toBe(expected);
  });
});
