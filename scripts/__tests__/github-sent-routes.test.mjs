import { describe, expect, it } from "vitest";
import {
  sentIdentities,
  uncoveredSentRoutes,
} from "../testing/github-chat-lab/openapi-sent-routes.mjs";

const GET_REF = "GET /repos/{owner}/{repo}/git/refs/{ref}";
const DELETE_REF = "DELETE /repos/{owner}/{repo}/git/refs/{ref}";
const GET_LABELS = "GET /repos/{owner}/{repo}/labels";
const POST_LABELS = "POST /repos/{owner}/{repo}/labels";
const OPERATIONS = [GET_REF, DELETE_REF, GET_LABELS, POST_LABELS];
const source = (text) => [{ name: "fixture.ts", text }];

// #4659 review: the gate matched a sent path to any registered method, so a sent DELETE passed
// when only a GET was registered, and single-segment routes were never looked at.
describe("the provider's sent routes", () => {
  it("fails for a sent DELETE when only a GET on that path is registered", () => {
    const text = 'export const w = (b: string) => ({ method: "DELETE", path: "git/refs/" + b });';
    expect(uncoveredSentRoutes(source(text), OPERATIONS, new Set([GET_REF]))).toEqual([
      "DELETE git/refs/{}",
    ]);
    expect(uncoveredSentRoutes(source(text), OPERATIONS, new Set([DELETE_REF]))).toEqual([]);
  });

  it("reads the method of a write helper call, including a conditional one", () => {
    const text =
      'export const w = (r: boolean, b: string) => jsonWrite(r ? "DELETE" : "POST", "git/refs/" + b, {});';
    expect(uncoveredSentRoutes(source(text), OPERATIONS, new Set([GET_REF]))).toEqual([
      "DELETE|POST git/refs/{}",
    ]);
    expect(
      uncoveredSentRoutes(source(text), OPERATIONS, new Set([POST_LABELS, DELETE_REF])),
    ).toEqual([]);
  });

  it("checks a path built elsewhere against every method, as before", () => {
    const text = "export const p = (b: string) => `git/refs/${b}`;";
    expect(uncoveredSentRoutes(source(text), OPERATIONS, new Set([GET_REF]))).toEqual([]);
    expect(uncoveredSentRoutes(source(text), OPERATIONS, new Set())).toEqual(["git/refs/{}"]);
  });

  it("covers a single-segment route", () => {
    const text = 'export const w = () => ({ method: "POST", path: "labels" });';
    expect(sentIdentities(source(text), OPERATIONS).get("POST labels")).toEqual([POST_LABELS]);
    expect(uncoveredSentRoutes(source(text), OPERATIONS, new Set([GET_LABELS]))).toEqual([
      "POST labels",
    ]);
    expect(uncoveredSentRoutes(source(text), OPERATIONS, new Set([POST_LABELS]))).toEqual([]);
  });

  it("does not read a plain word or a field name as a single-segment route", () => {
    const text = 'export const f = () => ["labels", "assignees"]; export const k = "labels";';
    expect(sentIdentities(source(text), OPERATIONS).size).toBe(0);
  });
});
