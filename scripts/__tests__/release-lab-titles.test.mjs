import { expect, it } from "vitest";
import { namesConcreteTitle, sourceTestTitles } from "../testing/release-lab/journey-match.mjs";

it("keeps escaped delimiters and comment-like text in source but matches rendered titles", () => {
  const title = String.raw`user\'s // note`;
  expect(sourceTestTitles("test('" + title + "', fn)")).toEqual([title]);
  expect(namesConcreteTitle(title, "user's // note")).toBe(true);
  expect(sourceTestTitles('test("a\\"b", fn)')).toEqual(['a\\"b']);
  expect(sourceTestTitles("test(`a\\`b`, fn)")).toEqual(["a\\`b"]);
});

it("uses the entire expression and requires catalogue text outside placeholders", () => {
  const title = 'opens ${pick({ value: "}" })} now';
  expect(sourceTestTitles("test(`" + title + "`, fn)")).toEqual([title]);
  expect(namesConcreteTitle(title, "opens one now")).toBe(true);
  expect(namesConcreteTitle(title, "opens  now")).toBe(false);
  for (const wildcard of ["${name}", " ${a} ${b} ", "${pick({})}"]) {
    expect(sourceTestTitles("test(`" + wildcard + "`, fn)")).toEqual([]);
    expect(namesConcreteTitle(wildcard, "unrelated test")).toBe(false);
  }
});

it("anchors both ends and handles adjacent substitutions and literal backticks", () => {
  expect(namesConcreteTitle("click `Save`", "click `Save`")).toBe(true);
  expect(namesConcreteTitle("a${x}${y}b", "a🌟b")).toBe(false);
  expect(namesConcreteTitle("a${x}${y}b", "a🌟🌟b")).toBe(true);
  expect(namesConcreteTitle("a${x}${y}b", "a1b")).toBe(false);
  expect(namesConcreteTitle("a${x}${y}b", "a12b")).toBe(true);
  expect(namesConcreteTitle("a${x}b${y}c", "a12c")).toBe(false);
  expect(namesConcreteTitle("a${x", "a1")).toBe(false);
  expect(
    sourceTestTitles("test(name, fn); test.skip('hidden', fn); // test('hidden', fn)"),
  ).toEqual([]);
});

it("preserves literal backticks next to an escaped quote and rejects quoted wildcards", () => {
  const title = 'a`b\\"c';
  expect(sourceTestTitles('test("' + title + '", fn)')).toEqual([title]);
  expect(namesConcreteTitle(title, 'a`b"c')).toBe(true);
  expect(sourceTestTitles('test("${name}", fn)')).toEqual([]);
});
