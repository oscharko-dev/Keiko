import { describe, expect, it } from "vitest";
import type { ProjectWithAvailability } from "@oscharko-dev/keiko-contracts/bff-wire";
import { listedRegistration } from "./listedRegistration";

function project(overrides: Partial<ProjectWithAvailability>): ProjectWithAvailability {
  return {
    path: "/work/repo",
    name: "repo",
    favorite: false,
    createdAt: 1,
    lastOpenedAt: 1,
    available: true,
    ...overrides,
  };
}

// #4667 review: repository lists leave out only the folders Keiko refuses as its own; a folder the
// operating system could not name may be a person's repository and stays listed for removal.
describe("listedRegistration", () => {
  it("lists readable rows and rows refused only for an unresolvable name", () => {
    expect(listedRegistration(project({}))).toBe(true);
    expect(listedRegistration(project({ readable: true }))).toBe(true);
    expect(listedRegistration(project({ readable: false, readDenial: "unresolvable-name" }))).toBe(
      true,
    );
  });

  it.each(["deny-list", "program-folder", "installation-payload"] as const)(
    "leaves out a row refused as %s",
    (readDenial) => {
      expect(listedRegistration(project({ readable: false, readDenial }))).toBe(false);
    },
  );

  it("leaves out a refused row that names no cause, as an older server sends it", () => {
    expect(listedRegistration(project({ readable: false }))).toBe(false);
  });
});
