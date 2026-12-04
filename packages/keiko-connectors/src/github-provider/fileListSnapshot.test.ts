import { describe, expect, it } from "vitest";
import {
  githubPullSnapshot,
  githubSnapshotExpected,
  sameGitHubSnapshot,
} from "./fileListSnapshot.js";
import { githubChangedFileRevisions } from "./projections.js";

const HEAD = "a".repeat(40);
const BASE = "c".repeat(40);
const OTHER = "b".repeat(40);

describe("githubPullSnapshot", () => {
  it("reads the head and base a pull request reports, in lower case", () => {
    expect(githubPullSnapshot({ head: { sha: HEAD.toUpperCase() }, base: { sha: BASE } })).toEqual({
      head: HEAD,
      base: BASE,
    });
  });

  it.each([
    ["no body", undefined],
    ["a list", [{ head: { sha: HEAD }, base: { sha: BASE } }]],
    ["no head", { base: { sha: BASE } }],
    ["no base", { head: { sha: HEAD } }],
    ["a short commit", { head: { sha: HEAD.slice(1) }, base: { sha: BASE } }],
    ["a commit that is no hex", { head: { sha: "g".repeat(40) }, base: { sha: BASE } }],
    ["a commit that is no text", { head: { sha: 7 }, base: { sha: BASE } }],
    ["a head that is no object", { head: HEAD, base: { sha: BASE } }],
  ])("names no snapshot for %s", (_label, body) => {
    expect(githubPullSnapshot(body)).toBeUndefined();
  });
});

describe("githubSnapshotExpected", () => {
  const actual = { head: HEAD, base: BASE };

  it("admits a first page, for which the host expects nothing", () => {
    expect(githubSnapshotExpected(undefined, actual)).toBe(true);
  });

  it("admits the list the host expects and no other", () => {
    expect(githubSnapshotExpected({ head: HEAD, base: BASE }, actual)).toBe(true);
    expect(githubSnapshotExpected({ head: OTHER, base: BASE }, actual)).toBe(false);
    expect(githubSnapshotExpected({ head: HEAD, base: OTHER }, actual)).toBe(false);
  });

  it("refuses a continuation whose list the host cannot name", () => {
    expect(githubSnapshotExpected("unverified", actual)).toBe(false);
  });

  it("compares both commits", () => {
    expect(sameGitHubSnapshot(actual, { head: HEAD, base: BASE })).toBe(true);
    expect(sameGitHubSnapshot(actual, { head: BASE, base: HEAD })).toBe(false);
  });
});

describe("githubChangedFileRevisions", () => {
  const row = (status: string, ref: string, path = "src/a.ts"): Record<string, unknown> => ({
    filename: path,
    status,
    contents_url: `https://api.github.com/repos/o/r/contents/${path}?ref=${ref}`,
  });

  it("names the head the added and changed rows link, once", () => {
    expect(
      githubChangedFileRevisions([
        row("added", HEAD),
        row("modified", HEAD.toUpperCase()),
        row("renamed", HEAD),
        row("copied", HEAD),
        row("changed", HEAD),
      ]),
    ).toEqual([HEAD]);
  });

  it("leaves out rows that say nothing about the head", () => {
    // A removed file links the commit it was removed from; an unchanged one is not a change.
    expect(githubChangedFileRevisions([row("removed", OTHER), row("unchanged", OTHER)])).toEqual(
      [],
    );
  });

  it("reports every head its rows link, so a mixed page is noticed", () => {
    expect(githubChangedFileRevisions([row("added", HEAD), row("modified", OTHER)])).toEqual([
      HEAD,
      OTHER,
    ]);
  });

  it.each([
    ["no list", { files: [] }],
    ["rows without a link", [{ filename: "a", status: "added" }]],
    ["a link that is no URL", [{ status: "added", contents_url: "not a url" }]],
    ["a link without a commit", [{ status: "added", contents_url: "https://api.github.com/x" }]],
    ["a commit that is no hex", [row("added", "z".repeat(40))]],
    ["a row that is no object", ["added", 7, null]],
    ["a status that is no text", [{ status: 1, contents_url: `https://x.invalid/?ref=${HEAD}` }]],
  ])("names no head for %s", (_label, body) => {
    expect(githubChangedFileRevisions(body)).toEqual([]);
  });
});
