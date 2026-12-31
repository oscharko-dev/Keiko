import { describe, expect, it } from "vitest";
import { offeredAgents, shownAgent } from "./codingWorkbenchOfferedAgents";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";

const t = ((key: string) => key) as CodingWorkbenchTranslate;

function names(
  ...input: [Parameters<typeof offeredAgents>[0], Parameters<typeof offeredAgents>[1]]
): string[] {
  return offeredAgents(...input, t).map(({ agent }) => agent);
}

describe("the agents the composer offers", () => {
  it("offers no choice where the server runs the default agent alone", () => {
    expect(names(["build"], [])).toEqual([]);
    // Own agents exist only where the server runs OpenCode's agents (`plan` offered).
    expect(names(["build"], [{ name: "reviewer" }])).toEqual([]);
  });

  it("offers Build, then Plan, whatever the server's order", () => {
    expect(names(["plan", "build"], [])).toEqual(["build", "plan"]);
  });

  it("offers a paused run's own agents behind them, by name, never one posing as a built-in", () => {
    const own = [{ name: "reviewer", description: "Reviews the change." }, { name: "docs" }];
    expect(names(["build", "plan"], [...own, { name: "plan" }])).toEqual([
      "build",
      "plan",
      "reviewer",
      "docs",
    ]);
    const offered = offeredAgents(["build", "plan"], own, t);
    expect(offered[2]).toMatchObject({ label: "reviewer", description: "Reviews the change." });
    expect(offered[3]?.description).toBe("codingWorkbench.composer.agent.custom.description");
  });

  it("names a running run's own agent, which only a paused run lists", () => {
    const agents = offeredAgents(["build", "plan"], [], t);
    expect(shownAgent(agents, "reviewer", t)).toMatchObject({
      agent: "reviewer",
      label: "reviewer",
    });
    expect(shownAgent(agents, "plan", t)).toBe(agents[1]);
    // Where nothing can be chosen, the chip names no agent at all.
    expect(shownAgent([], "build", t)).toBeUndefined();
  });
});
