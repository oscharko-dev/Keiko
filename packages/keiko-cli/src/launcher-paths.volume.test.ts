import { win32 } from "node:path";
import { expect, it, vi } from "vitest";
import { linksStayWithin } from "./launcher-paths.js";

const inspected = vi.hoisted(() => new Set<string>());

vi.mock("node:path", async (original) => {
  const paths = await original<typeof import("node:path")>();
  return { ...paths, ...paths.win32 };
});

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    realpathSync: (path: string) => path,
    lstatSync: (path: string) => {
      inspected.add(path);
      return { isSymbolicLink: () => path === "C:\\home\\data" };
    },
    readlinkSync: () => "D:\\outside\\target",
  };
});

it("rejects a link to another drive before inspecting its ancestors", () => {
  const base = "C:\\home";
  inspected.clear();
  expect(linksStayWithin(base, win32.join(base, "data"))).toBe(false);
  expect(inspected.has(win32.join(base, "data"))).toBe(true);
  expect([...inspected].filter((path) => win32.parse(path).root === "D:\\")).toEqual([]);
});
