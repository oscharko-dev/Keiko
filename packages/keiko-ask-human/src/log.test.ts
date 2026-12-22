import { describe, expect, it } from "vitest";
import {
  ASK_HUMAN_KINDS,
  ASK_HUMAN_SURFACES,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { LOGGED_KINDS, LOGGED_SURFACES } from "./log.js";

describe("the closed lists of the ask-human.request registration", () => {
  it("restate the contract's surfaces and kinds exactly, so no valid line is refused", () => {
    expect(LOGGED_SURFACES).toEqual(ASK_HUMAN_SURFACES);
    expect(LOGGED_KINDS).toEqual(ASK_HUMAN_KINDS);
  });
});
