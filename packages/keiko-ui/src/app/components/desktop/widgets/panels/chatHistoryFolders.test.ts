import { describe, expect, it } from "vitest";
import {
  arrayOf,
  checkProperty,
  shrinkArray,
} from "../../../../../../../../tests/support/property-testing";
import type { Chat, ProjectWithAvailability } from "@/lib/types";
import { chatFolderNames, chatNames } from "./chatHistoryFolders";

const chatIn = (projectPath: string): Chat => ({ projectPath }) as Chat;
const project = (path: string, name: string): ProjectWithAvailability =>
  ({ path, name }) as ProjectWithAvailability;

function names(
  paths: readonly string[],
  projects: readonly ProjectWithAvailability[] = [],
): readonly string[] {
  return [...chatFolderNames(paths.map(chatIn), projects).values()];
}

describe("chatFolderNames", () => {
  it("uses the name of the listed folder, and the folder itself when none is listed", () => {
    expect(names(["/a/shop", "/a/notes"], [project("/a/shop", "My shop")])).toEqual([
      "My shop",
      "notes",
    ]);
    expect(names(["C:\\Users\\me\\Notes"], [project("C:\\Users\\me\\Notes", "")])).toEqual([
      "Notes",
    ]);
  });

  it("names a folder once, however many chats it has", () => {
    expect(names(["/a/shop", "/a/shop"])).toEqual(["shop"]);
  });

  it("tells folders of the same name apart by the folder that holds them", () => {
    expect(names(["/work/shop", "/private/shop", "/work/docs"])).toEqual([
      "work/shop",
      "private/shop",
      "docs",
    ]);
    expect(names(["C:\\work\\shop", "C:\\private\\shop"])).toEqual(["work/shop", "private/shop"]);
  });

  it("treats given names that look the same as the same", () => {
    expect(
      names(
        ["/work/shop", "/private/shop"],
        [project("/work/shop", "My shop"), project("/private/shop", "My  shop")],
      ),
    ).toEqual(["work/shop", "private/shop"]);
  });

  it("falls back to the whole path when the holding folder has the same name too", () => {
    expect(names(["/a/work/shop", "/b/work/shop", "/shop"])).toEqual([
      "/a/work/shop",
      "/b/work/shop",
      "/shop",
    ]);
  });

  it("keeps expanding until a given name no longer collides with an expanded one", () => {
    expect(
      names(["/a/work/shop", "/b/work/shop", "/c/docs"], [project("/c/docs", "/a/work/shop")]),
    ).toEqual(["/a/work/shop", "/b/work/shop", "c/docs"]);
  });

  it("gives every folder a name of its own that its path ends in", async () => {
    await checkProperty<readonly string[]>({
      name: "folders of the history never share a name",
      generate: arrayOf(
        (random) => {
          const depth = random.integer(1, 4);
          const segments = Array.from({ length: depth }, () => random.pick(["a", "b", "shop"]));
          return `/${segments.join("/")}`;
        },
        0,
        8,
      ),
      shrink: (paths) => shrinkArray(paths),
      property: (paths) => {
        const named = chatFolderNames(paths.map(chatIn), []);
        expect(named.size).toBe(new Set(paths).size);
        expect(new Set(named.values()).size).toBe(named.size);
        for (const [path, name] of named) expect(path.endsWith(name)).toBe(true);
      },
    });
  });
});

describe("chatNames", () => {
  const chat = (id: string, title: string): Chat => ({ id, title }) as Chat;

  it("adds the detail only where a title repeats", () => {
    const chats = [chat("1", "New chat"), chat("2", "Plan"), chat("3", "New chat")];
    expect([...chatNames(chats, ({ id }) => `folder ${id}`)]).toEqual([
      ["1", "New chat (folder 1)"],
      ["2", "Plan"],
      ["3", "New chat (folder 3)"],
    ]);
  });

  it("adds the detail to every title that looks like another one, and to no other", async () => {
    await checkProperty<readonly string[]>({
      name: "chats of the history whose titles look the same carry their detail",
      generate: arrayOf(
        (random) =>
          random.pick([
            "a b",
            "a  b",
            " a b",
            "a\tb",
            "a\u200b b",
            "é",
            "e\u0301",
            "e\u200b\u0301",
            "c",
            "",
          ]),
        0,
        6,
      ),
      shrink: (titles) => shrinkArray(titles),
      property: (titles) => {
        const groups = [
          ["a b", "a  b", " a b", "a\tb", "a\u200b b"],
          ["é", "e\u0301", "e\u200b\u0301"],
          ["c"],
          [""],
        ];
        const chats = titles.map((title, index) => chat(String(index), title));
        const named = chatNames(chats, ({ id }) => `folder ${id}`);
        for (const { id, title } of chats) {
          const alike = groups.find((group) => group.includes(title)) ?? [];
          const repeats = titles.filter((other) => alike.includes(other)).length > 1;
          expect(named.get(id)).toBe(repeats ? `${title} (folder ${id})` : title);
        }
      },
    });
  });
});
