import { describe, expect, it, vi } from "vitest";
import { dayPlan, notAsPlanned, taskPlan } from "../testing/release-lab/customer-workbench-day.mjs";

function calls(plan, offered) {
  const names = [];
  let call = plan.next(undefined, { offered });
  while (call !== undefined) {
    names.push(call.name);
    call = plan.next({ git: { proposalId: "proposal-1", status: "ready" } }, { offered });
  }
  return names;
}

describe("the model's part of a working day", () => {
  it("edits each module with the runtime's own tools, asks first and commits in the shell", () => {
    const plan = dayPlan({ tag: "d", modules: [25, 26], ask: true, commit: true });
    const offered = new Set(["edit", "shell", "question"]);
    expect(calls(plan, offered)).toEqual(["question", "edit", "edit", "shell", "shell"]);
    expect(plan.tools).toBe("native");
    expect(plan.commitBy).toBe("shell");
  });

  it("changes all modules in one governed changeset and commits through Keiko's Git tools", () => {
    const plan = dayPlan({ tag: "d", modules: [25, 26], commit: true });
    const offered = new Set(["keiko_changeset_edit", "keiko_verification", "keiko_git_stage"]);
    const names = calls(plan, offered);
    expect(names[0]).toBe("keiko_changeset_edit");
    expect(names).toEqual([
      "keiko_changeset_edit",
      "keiko_verification",
      "keiko_git_stage",
      "keiko_git_execute",
      "keiko_verification",
      "keiko_git_commit",
      "keiko_git_execute",
    ]);
  });

  it("asks nothing when the run offers no question tool", () => {
    const plan = dayPlan({ tag: "c", modules: [21], ask: true });
    expect(calls(plan, new Set(["edit", "shell"]))).toEqual(["edit", "shell"]);
    expect(plan.asked).toBe(false);
  });
});

describe("a break in the model's part", () => {
  it("answers the planned fault before the changes and runs the rest after it", () => {
    const plan = dayPlan({
      tag: "x",
      modules: [41],
      mistake: { fault: "bad-gateway", times: 12, at: "changes" },
    });
    const first = plan.next(undefined, { offered: new Set(["edit", "shell"]) });
    expect(first).toEqual({ fault: "bad-gateway", times: 12, at: "changes" });
    expect(plan.next({}, {}).name).toBe("edit");
    expect(plan.next({}, {}).name).toBe("shell");
  });

  it("lets the lab hold the model back once the check is asked for", () => {
    let held = 0;
    const plan = dayPlan({ tag: "x", modules: [41], beforeCheck: () => (held += 1) });
    const offered = new Set(["keiko_changeset_edit", "keiko_verification"]);
    expect(plan.next(undefined, { offered }).name).toBe("keiko_changeset_edit");
    expect(held).toBe(0);
    expect(plan.next({}, { offered }).name).toBe("keiko_verification");
    expect(held).toBe(1);
  });
});

describe("the verdict of a working day", () => {
  it("counts a task that reports success without all of its change or its commit", () => {
    const records = [
      { step: "whole", sent: true, state: "succeeded", changed: "8/8", committed: true },
      { step: "lost", sent: true, state: "succeeded", changed: "7/8" },
      { step: "uncommitted", sent: true, state: "succeeded", changed: "2/2", committed: false },
    ];
    expect(notAsPlanned(records).map(({ step }) => step)).toEqual(["lost", "uncommitted"]);
  });

  it("plants a lost edit in task b and nowhere else", () => {
    vi.stubEnv("KEIKO_DAY_PLANT", "lost-edit");
    const offered = new Set(["edit", "shell"]);
    expect(calls(taskPlan("b", [13, 14]), offered)).toEqual(["edit", "shell"]);
    expect(calls(taskPlan("c", [21, 22]), offered)).toEqual(["edit", "edit", "shell"]);
    expect(taskPlan("b", [13, 14]).modules).toEqual([13, 14]);
    vi.unstubAllEnvs();
  });
});
