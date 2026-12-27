import { expect, it } from "vitest";
import { ApiError } from "./api";
import { withList } from "./list-answer";

interface Answer {
  readonly entries: readonly object[];
}

it("hands on an answer that carries its list, also an empty one", () => {
  const answer = { entries: [{ id: "one" }] };
  expect(withList<Answer>(answer, "entries", "id")).toBe(answer);
  expect(withList<Answer>({ entries: [] }, "entries", "id")).toEqual({ entries: [] });
});

it.each([
  null,
  undefined,
  "text",
  {},
  { entries: null },
  { entries: {} },
  { entries: [{ id: "one" }, null] },
  { entries: [{ id: "one" }, {}] },
  { entries: [{ id: 1 }] },
])("refuses %j as a failed read, never as an empty or shorter list", (value) => {
  const read = (): Answer => withList<Answer>(value, "entries", "id");
  expect(read).toThrow(ApiError);
  expect(read).toThrow(expect.objectContaining({ code: "CONTRACT_VALIDATION_FAILED" }));
});
