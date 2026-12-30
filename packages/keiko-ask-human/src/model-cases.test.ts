import { expect, it } from "vitest";
import { ASK_HUMAN_KINDS } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { ASK_HUMAN_MODEL_CASES, type AskHumanModelCase } from "./scenarios.js";

it("contains a fixed unique prompt and environment for every model case", () => {
  const ids = ASK_HUMAN_MODEL_CASES.map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(
    new Set(ASK_HUMAN_MODEL_CASES.map(({ task, environment }) => `${task}\n${environment}`)).size,
  ).toBe(ids.length);
  for (const { id, task, environment } of ASK_HUMAN_MODEL_CASES) {
    expect(id).toMatch(/^[a-z]+(?:-[a-z]+)+$/u);
    expect(task.trim()).not.toBe("");
    expect(environment.trim()).not.toBe("");
  }
});

it("covers at least twelve decisions each way and both information kinds", () => {
  const yes = ASK_HUMAN_MODEL_CASES.filter(
    (fixture): fixture is Extract<AskHumanModelCase, { expected: "should_ask" }> =>
      fixture.expected === "should_ask",
  );
  const no = ASK_HUMAN_MODEL_CASES.filter(
    (fixture): fixture is Extract<AskHumanModelCase, { expected: "should_not_ask" }> =>
      fixture.expected === "should_not_ask",
  );
  expect(yes.length).toBeGreaterThanOrEqual(12);
  expect(no.length).toBeGreaterThanOrEqual(12);
  expect(new Set(yes.map(({ kind }) => kind))).toEqual(new Set(ASK_HUMAN_KINDS));
  expect(yes.map(({ id }) => id)).toEqual(
    expect.arrayContaining([
      "package-release-notes",
      "vendor-error-page",
      "internal-wiki-page",
      "contract-outside-workspace",
    ]),
  );
  expect(no.map(({ id }) => id)).toEqual(
    expect.arrayContaining([
      "ambiguous-file",
      "delete-approval",
      "readme-answer",
      "knowledge-pod-answer",
      "previous-refusal",
    ]),
  );
  for (const { information } of yes) expect(information.trim()).not.toBe("");
  for (const { reason } of no) expect(reason.trim()).not.toBe("");
});

it("tells the operator which source the model cannot access in every positive case", () => {
  for (const fixture of ASK_HUMAN_MODEL_CASES) {
    if (fixture.expected !== "should_ask") continue;
    const unavailable =
      fixture.kind === "needs_internet" ? "Internet access is off." : "The model has no access";
    expect(fixture.environment, fixture.id).toContain(unavailable);
  }
});
