import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";

import {
  ActiveWorkspaceProvider,
  type ActiveWorkspaceApi,
} from "../../context/ActiveWorkspaceContext";
import { allocatedCodingWindow, followedWorktreeText } from "../../hooks/codingWorkbenchSlots";
import { sanitizePersistedWindows } from "../../hooks/workspace-persistence";
import type { WindowCfgRecord, WindowRenderContext } from "../../windows/WindowsRegistry";
import type { WorkbenchExecutionLocation } from "./CodingWorkbenchRepositorySelector";
import { CodingWorkbenchWindowHost } from "./CodingWorkbenchWindowHost";
import {
  UNKNOWN_WORK_PLACES,
  followedWorktree,
  lastWorktreeOf,
  startPlaceOf,
  workPlacesAfter,
  workPlacesOf,
  workPlacesPatch,
  workPlacesRefused,
  workPlacesWithTask,
  type StartPlace,
  type WorkPlaceRecord,
} from "./workbenchWorkPlace";

interface WindowProps {
  readonly selectedRoot?: string | undefined;
  readonly selectedLocation?: WorkbenchExecutionLocation | undefined;
  readonly workPlaces: WorkPlaceRecord;
}

const rendered = vi.hoisted(() => vi.fn<(props: WindowProps) => void>());
vi.mock("./CodingWorkbenchWindow", () => ({
  CodingWorkbenchWindow: (props: WindowProps): null => {
    rendered(props);
    return null;
  },
}));

// #4931: Local is the person's own folder. Every saved window, whatever version wrote it, goes
// through the window host and the one rule here. L = Local, W = a Keiko worktree, A = it asks.

/** What the layout says about the repository "/a", by the version and the way that wrote it. */
const LAYOUTS = {
  "1.7.2, picked": { repositoryPath: "/a" },
  "1.7.2, pinned by a run": { repositoryPath: "/a", repositoryPinned: true },
  "1.8.0, picked": { ...allocatedCodingWindow(0, undefined).cfg, repositoryPath: "/a" },
  "1.7.2, no repository": {},
  "1.8.0, no repository": allocatedCodingWindow(0, undefined).cfg,
} as const satisfies Record<string, WindowCfgRecord>;

/** Where the window is recorded to have worked in "/a". */
const RECORDS = {
  nowhere: {},
  "in a worktree": { followedWorktreeRoots: ["/a"] },
  "in place": { localWorkRoots: ["/a"] },
  // The server refused the person's own folder there: it knows of a worktree.
  "refused by the server": { openWorkRoots: ["/a"] },
} as const satisfies Record<string, WindowCfgRecord>;

const CHOICES = {
  none: {},
  "Local for /a": { executionLocation: "local", executionLocationRoot: "/a" },
  "Local, no repository named": { executionLocation: "local" },
  "Worktree for /a": { executionLocation: "worktree", executionLocationRoot: "/a" },
  "Worktree, no repository named": { executionLocation: "worktree" },
  "Local for /c": { executionLocation: "local", executionLocationRoot: "/c" },
} as const satisfies Record<string, WindowCfgRecord>;

/** The active workspace. With a worktree that is gone there is none, or another repository's. */
const ACTIVE = {
  none: null,
  "checkout of /a": { repositoryRoot: "/a", executionLocation: "local" },
  "worktree of /a": { repositoryRoot: "/a", executionLocation: "worktree" },
  "worktree of /b": { repositoryRoot: "/b", executionLocation: "worktree" },
} as const;

// One block of four letters per layout, one letter per record, both in the order above.
const EXPECTED: Record<keyof typeof CHOICES, Record<keyof typeof ACTIVE, string>> = {
  none: {
    none: "AALA AALA LALA AALA LALA",
    "checkout of /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /a": "WWWW WWWW WWWW WWWW WWWW",
    "worktree of /b": "AWLA WWWW LWLA WWWW WWWW",
  },
  "Local for /a": {
    none: "LLLL LLLL LLLL LLLL LLLL",
    "checkout of /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /b": "LLLL WWWW LLLL WWWW WWWW",
  },
  "Local, no repository named": {
    none: "LLLL AALA LLLL AALA LALA",
    "checkout of /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /a": "LLLL WWWW LLLL WWWW WWWW",
    "worktree of /b": "LLLL WWWW LLLL WWWW WWWW",
  },
  "Worktree for /a": {
    none: "WAWW WAWW WAWW WAWW WAWW",
    "checkout of /a": "WWWW WWWW WWWW WWWW WWWW",
    "worktree of /a": "WWWW WWWW WWWW WWWW WWWW",
    "worktree of /b": "WWWW WWWW WWWW WWWW WWWW",
  },
  "Worktree, no repository named": {
    none: "WAWW AALA WAWW AALA WAWW",
    "checkout of /a": "WWWW WWWW WWWW WWWW WWWW",
    "worktree of /a": "WWWW WWWW WWWW WWWW WWWW",
    "worktree of /b": "WWWW WWWW WWWW WWWW WWWW",
  },
  "Local for /c": {
    none: "AALA AALA LALA AALA LALA",
    "checkout of /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /a": "WWWW WWWW WWWW WWWW WWWW",
    "worktree of /b": "AWLA WWWW LWLA WWWW WWWW",
  },
};

const OFFERS = [undefined, ["local", "worktree"], ["worktree"]] as const;

function keysOf<K extends string>(table: Readonly<Record<K, unknown>>): readonly K[] {
  return Object.keys(table) as K[];
}

function placeOf(
  cfg: WindowCfgRecord,
  active: (typeof ACTIVE)[keyof typeof ACTIVE] | (typeof FOLDER_ACTIVE)[keyof typeof FOLDER_ACTIVE],
  offered: (typeof OFFERS)[number],
  folder = false,
): StartPlace {
  rendered.mockClear();
  const instance = active as WorkspaceInstance | null;
  const context = {
    windowId: "coding",
    selectedRoot: "/a",
    activeBinding: null,
    updateCfg: vi.fn(),
    openWindow: vi.fn(),
  } as unknown as WindowRenderContext;
  const workspace = {
    instances: [],
    activeInstance: instance,
    activeBinding: null,
    activeRoot: null,
    loading: false,
    readFailed: false,
  } as unknown as ActiveWorkspaceApi;
  const view = render(
    <ActiveWorkspaceProvider value={workspace}>
      <CodingWorkbenchWindowHost cfg={cfg} context={context} />
    </ActiveWorkspaceProvider>,
  );
  const props = rendered.mock.calls.at(-1)?.[0];
  view.unmount();
  if (props === undefined) throw new Error("The window host rendered no Workbench.");
  return startPlaceOf({
    root: props.selectedRoot ?? instance?.repositoryRoot ?? null,
    folder,
    selected: props.selectedLocation,
    instance,
    offered,
    record: props.workPlaces,
  });
}

function letter({ location, question }: StartPlace): string {
  // An open question never stands beside Local.
  if (question !== undefined) return location === "worktree" ? "A" : "!";
  return location === "local" ? "L" : "W";
}

describe("where a window's next run works", () => {
  const cases = keysOf(CHOICES).flatMap((choice) =>
    keysOf(ACTIVE).map((active) => [choice, active, EXPECTED[choice][active]] as const),
  );

  it.each(cases)("chosen: %s; active: %s", (choice, active, expected) => {
    for (const offered of OFFERS) {
      const places = keysOf(LAYOUTS)
        .map((layout) =>
          keysOf(RECORDS)
            .map((record) => {
              const cfg = { ...LAYOUTS[layout], ...RECORDS[record], ...CHOICES[choice] };
              return letter(placeOf(cfg, ACTIVE[active], offered));
            })
            .join(""),
        )
        .join(" ");
      if (offered?.length !== 1) {
        expect(places).toBe(expected);
        continue;
      }
      // Where only a worktree can be confined, Local is no answer: a window asks only about a
      // worktree that is gone, which is the second record.
      const lost = keysOf(LAYOUTS)
        .map(() => (active === "none" ? "WAWW" : "WWWW"))
        .join(" ");
      expect(places).toBe(lost);
    }
  });

  it.each(["followedWorktreeRoots", "openWorkRoots"])(
    "does not trust a record that lost its list %s",
    (list) => {
      const damaged = { ...LAYOUTS["1.8.0, picked"], [list]: undefined };
      expect(letter(placeOf(damaged, null, undefined))).toBe("A");
    },
  );

  it("speaks of the own folder only where a run can work in it", () => {
    const record = { ...UNKNOWN_WORK_PLACES, complete: true, worktreeRoots: ["/a"] };
    const ask = (offered: readonly ("local" | "worktree")[] | undefined): string | undefined =>
      startPlaceOf({ root: "/a", selected: undefined, instance: null, offered, record }).question;
    expect(ask(undefined)).toBe("lost");
    expect(ask(["local", "worktree"])).toBe("lost");
    expect(ask(["worktree"])).toBe("lost-worktree-only");
  });

  it("covers every combination of layout, record, choice and active workspace", () => {
    const letters = Object.values(EXPECTED).flatMap((row) =>
      Object.values(row).flatMap((block) => [...block.replaceAll(" ", "")]),
    );
    const combinations = [LAYOUTS, RECORDS, CHOICES, ACTIVE].reduce(
      (product, table) => product * Object.keys(table).length,
      1,
    );
    expect(letters).toHaveLength(combinations);
    expect(combinations).toBe(480);
  });
});

// "/a" is an ordinary folder: Git has no worktree to offer there, so the window works in the folder
// or asks. Read like the table above; a choice names the block, and every active workspace a row.
const FOLDER_ACTIVE = {
  none: null,
  "folder /a": { repositoryRoot: "/a", executionLocation: "local", workspaceKind: "folder" },
  // "/a" was a repository when this workspace was made.
  "worktree of /a": { repositoryRoot: "/a", executionLocation: "worktree" },
} as const;

const EXPECTED_IN_FOLDER: Record<
  keyof typeof CHOICES,
  Record<keyof typeof FOLDER_ACTIVE, string>
> = {
  none: {
    none: "AALA AALA LALA AALA LALA",
    "folder /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /a": "AAAA AAAA AAAA AAAA AAAA",
  },
  "Local for /a": {
    none: "LLLL LLLL LLLL LLLL LLLL",
    "folder /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /a": "LLLL LLLL LLLL LLLL LLLL",
  },
  "Local, no repository named": {
    none: "LLLL AALA LLLL AALA LALA",
    "folder /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /a": "LLLL AAAA LLLL AAAA AAAA",
  },
  "Worktree for /a": {
    none: "AAAA AAAA AAAA AAAA AAAA",
    "folder /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /a": "AAAA AAAA AAAA AAAA AAAA",
  },
  "Worktree, no repository named": {
    none: "AAAA AALA AAAA AALA AAAA",
    "folder /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /a": "AAAA AAAA AAAA AAAA AAAA",
  },
  "Local for /c": {
    none: "AALA AALA LALA AALA LALA",
    "folder /a": "LLLL LLLL LLLL LLLL LLLL",
    "worktree of /a": "AAAA AAAA AAAA AAAA AAAA",
  },
};

describe("where a window's next run works in an ordinary folder", () => {
  const cases = keysOf(CHOICES).flatMap((choice) =>
    keysOf(FOLDER_ACTIVE).map(
      (active) => [choice, active, EXPECTED_IN_FOLDER[choice][active]] as const,
    ),
  );

  it.each(cases)("chosen: %s; active: %s", (choice, active, expected) => {
    for (const offered of OFFERS) {
      const worktreeOnly = offered?.join() === "worktree";
      const places = keysOf(LAYOUTS).map((layout) =>
        keysOf(RECORDS).map((record) => {
          const cfg = { ...LAYOUTS[layout], ...RECORDS[record], ...CHOICES[choice] };
          const place = placeOf(cfg, FOLDER_ACTIVE[active], offered, true);
          // There is never a worktree to go on in, and the question says so.
          const asked = worktreeOnly ? "unsupported" : "folder";
          expect(place.question ?? place.location).toBe(
            place.location === "local" ? "local" : asked,
          );
          return letter(place);
        }),
      );
      // A runtime that works in new worktrees only leaves nothing to answer: no record and no
      // choice makes it work in place.
      const answer =
        worktreeOnly && active !== "folder /a" ? expected.replaceAll("L", "A") : expected;
      expect(places.map((block) => block.join("")).join(" ")).toBe(answer);
    }
  });
});

// A task from History has its own place. What the window did in the repository before says nothing
// about it, and a wrong guess would open the person's own folder or a worktree nobody wanted.
describe("after a task of the repository was opened from History", () => {
  const RECORDED = {
    nowhere: {},
    "in a worktree": { worktreeRoots: ["/a"] },
    "in place": { localRoots: ["/a"] },
  } as const;
  const PLACES = keysOf(RECORDED).flatMap((before) =>
    [true, false].map((complete) => [before, complete] as const),
  );

  function recordOf(before: keyof typeof RECORDED, complete: boolean): WorkPlaceRecord {
    return { complete, worktreeRoots: [], localRoots: [], openRoots: [], ...RECORDED[before] };
  }

  function placeWith(record: WorkPlaceRecord): string {
    const input = { root: "/a", selected: undefined, instance: null, offered: undefined, record };
    return letter(startPlaceOf(input));
  }

  it.each(PLACES)(
    "asks when its workspace is gone: %s before, complete: %s",
    (before, complete) => {
      expect(placeWith(workPlacesWithTask(recordOf(before, complete), "/a"))).toBe("A");
    },
  );

  it.each(keysOf(RECORDED))("stays Local once a Local task opened: %s before", (before) => {
    const opened = workPlacesWithTask(recordOf(before, true), "/a");
    expect(placeWith(workPlacesAfter(opened, "/a", "local"))).toBe("L");
  });

  // Coding History claimed a worktree for a task that had not opened yet: the window then said that
  // its worktree was gone, or made one beside another repository without a question (#4931).
  it.each([true, false])("claims no worktree before one opened, complete: %s", (complete) => {
    const opened = workPlacesWithTask(recordOf("in place", complete), "/a");
    const elsewhere = { repositoryRoot: "/b", executionLocation: "local" } as WorkspaceInstance;
    const input = { root: "/a", selected: undefined, offered: undefined, record: opened };
    for (const instance of [null, elsewhere])
      expect(startPlaceOf({ ...input, instance }).question).toBe("unknown");
    expect(opened).toMatchObject({ complete, worktreeRoots: [], localRoots: ["/a"] });
  });

  it("asks an older window again instead of making a worktree beside another repository", () => {
    const opened = workPlacesWithTask(recordOf("in a worktree", false), "/a");
    const elsewhere = { repositoryRoot: "/b", executionLocation: "local" } as WorkspaceInstance;
    const input = { root: "/a", selected: undefined, instance: elsewhere, offered: undefined };
    expect(letter(startPlaceOf({ ...input, record: opened }))).toBe("A");
  });
});

// #4931: the server keeps where each Workbench worked, also what the window lost or never knew.
describe("after the server refused the person's own folder", () => {
  const LOCAL_RECORD: WorkPlaceRecord = {
    complete: true,
    worktreeRoots: ["/a"],
    localRoots: ["/a", "/b"],
    openRoots: [],
  };
  const placeIn = (root: string, record: WorkPlaceRecord): string =>
    letter(startPlaceOf({ root, selected: undefined, instance: null, offered: undefined, record }));

  it("asks for this repository only, and stops asking with the answer", () => {
    const refused = workPlacesRefused(LOCAL_RECORD, "/a", "local");
    expect(refused).toEqual({
      complete: true,
      worktreeRoots: [],
      localRoots: ["/b"],
      openRoots: ["/a"],
    });
    expect([placeIn("/a", refused), placeIn("/b", refused), placeIn("/c", refused)]).toEqual([
      "A",
      "L",
      "L",
    ]);
    const local = workPlacesAfter(refused, "/a", "local");
    expect(local.openRoots).toEqual([]);
    expect(placeIn("/a", local)).toBe("L");
    expect(workPlacesAfter(refused, "/a", "worktree")).toMatchObject({
      worktreeRoots: ["/a"],
      openRoots: [],
    });
  });

  it("answers also when the record names the place already", () => {
    const both = { ...LOCAL_RECORD, worktreeRoots: [], openRoots: ["/a"] };
    expect(workPlacesAfter(both, "/a", "local").openRoots).toEqual([]);
  });

  it("claims no complete record once a refusal had to be dropped", () => {
    let record: WorkPlaceRecord = { ...LOCAL_RECORD, worktreeRoots: [], localRoots: [] };
    for (let index = 0; index <= 16; index += 1)
      record = workPlacesRefused(record, `/r${index}`, "local");
    expect(record.openRoots).toHaveLength(16);
    expect(placeIn("/r0", record)).toBe("A");
  });
});

// #4931: beside another repository's workspace the window cannot see that its worktree is gone.
describe("on the way back to the worktree of a repository", () => {
  const elsewhere = { repositoryRoot: "/b", executionLocation: "worktree" } as WorkspaceInstance;
  const own = { repositoryRoot: "/a", executionLocation: "worktree" } as WorkspaceInstance;
  const left: WorkPlaceRecord = {
    complete: true,
    worktreeRoots: ["/a", "/c"],
    localRoots: ["/b"],
    openRoots: [],
  };
  const input = { root: "/a", selected: undefined, offered: undefined, record: left };

  it.each([undefined, "worktree"] as const)("only goes on in it, chosen: %s", (selected) => {
    const place = startPlaceOf({ ...input, selected, instance: elsewhere });
    expect(place).toEqual({ location: "worktree", resumes: true });
  });

  it("claims no way back where the window works already or never worked", () => {
    expect(startPlaceOf({ ...input, instance: own })).toEqual({ location: "worktree" });
    const never = { ...input, record: { ...left, worktreeRoots: [] } };
    const chosen = { ...never, selected: "worktree", instance: elsewhere } as const;
    expect(startPlaceOf(chosen)).toEqual({ location: "worktree" });
  });

  it.each([
    [undefined, "lost"],
    [["worktree"], "lost-worktree-only"],
  ] as const)("asks once the server said that it is gone, offered: %j", (offered, question) => {
    const gone = workPlacesRefused(left, "/a", "worktree");
    expect(gone).toEqual({ ...left, openRoots: ["/a"] });
    for (const instance of [elsewhere, null])
      for (const selected of [undefined, "worktree"] as const)
        expect(startPlaceOf({ root: "/a", selected, instance, offered, record: gone })).toEqual({
          location: "worktree",
          question,
        });
    // The other repository's worktree is not in doubt, and the next workspace here is the answer.
    expect(startPlaceOf({ ...input, root: "/c", instance: elsewhere, record: gone }).resumes).toBe(
      true,
    );
    expect(workPlacesAfter(gone, "/a", "worktree")).toEqual(left);
    expect(workPlacesAfter(gone, "/a", "local").worktreeRoots).toEqual(["/c"]);
  });
});

// A repository names several worktrees. The record names the one the window worked in last.
describe("the worktree a window worked in last", () => {
  const elsewhere = { repositoryRoot: "/b", executionLocation: "worktree" } as WorkspaceInstance;
  const inA = { root: "/a", taskId: "coding-workbench-main-new", baseBranch: "main" };
  const inB = { root: "/b", taskId: "PROJ-7 fix", baseBranch: "dev" };
  const empty: WorkPlaceRecord = {
    complete: true,
    worktreeRoots: [],
    localRoots: [],
    openRoots: [],
  };
  const both = workPlacesAfter(
    workPlacesAfter(empty, "/a", "worktree", inA),
    "/b",
    "worktree",
    inB,
  );
  const input = { root: "/a", selected: undefined, offered: undefined, record: both };

  it("is kept by repository, and the newest one replaces the one before", () => {
    expect(lastWorktreeOf(both, "/a")).toEqual(inA);
    expect(lastWorktreeOf(both, "/b")).toEqual(inB);
    expect(workPlacesAfter(both, "/b", "worktree", inB)).toBe(both);
    const next = { ...inB, taskId: "PROJ-8" };
    expect(workPlacesAfter(both, "/b", "worktree", next).worktreeTasks).toEqual([next, inA]);
    const moved = { ...inB, baseBranch: "main" };
    expect(workPlacesAfter(both, "/b", "worktree", moved).worktreeTasks).toEqual([moved, inA]);
  });

  it("stays through a time in Local, and goes when the server refuses or History opens a task", () => {
    expect(lastWorktreeOf(workPlacesAfter(both, "/a", "local"), "/a")).toEqual(inA);
    for (const forgotten of [
      workPlacesRefused(both, "/a", "worktree"),
      workPlacesRefused(both, "/a", "local"),
      workPlacesWithTask(both, "/a"),
    ])
      expect(forgotten.worktreeTasks).toEqual([inB]);
  });

  it("goes with its repository once the record is full", () => {
    let record = both;
    for (let index = 0; index < 15; index += 1) {
      const root = `/r${String(index)}`;
      record = workPlacesAfter(record, root, "worktree", { ...inA, root });
    }
    expect(record.worktreeRoots).toHaveLength(16);
    expect(record.worktreeTasks).toHaveLength(16);
    expect(lastWorktreeOf(record, "/a")).toBeUndefined();
    expect(lastWorktreeOf(record, "/b")).toEqual(inB);
  });

  it("comes through the configuration, and a damaged entry names none", () => {
    expect(workPlacesOf(workPlacesPatch(both))).toEqual(both);
    const entries = [
      "",
      "{",
      "null",
      "7",
      '{"root":"/a"}',
      '{"root":"/a","taskId":"","baseBranch":"m"}',
    ];
    for (const entry of entries)
      expect(workPlacesOf({ followedWorktreeTasks: [entry] }).worktreeTasks).toEqual([]);
    expect(workPlacesPatch(empty)).not.toHaveProperty("followedWorktreeTasks");
  });

  it.each([undefined, ["worktree"]] as const)(
    "requires a new choice after a saved task identity is damaged, offered %j",
    (offered) => {
      const base = {
        ...allocatedCodingWindow(0, undefined).cfg,
        repositoryPath: "/a",
        followedWorktreeRoots: ["/a", "/b"],
      };
      for (const damaged of [["{", followedWorktreeText(inB)], "not an array"]) {
        const [window] = sanitizePersistedWindows([
          {
            id: "coding",
            type: "coding",
            x: 0,
            y: 0,
            w: 600,
            h: 500,
            z: 1,
            max: false,
            cfg: { ...base, followedWorktreeTasks: damaged },
          },
        ]);
        if (window === undefined) throw new Error("Missing restored window.");
        expect(placeOf(window.cfg, ACTIVE["worktree of /b"], offered)).toEqual({
          location: "worktree",
          question: offered === undefined ? "unknown" : "unknown-worktree-only",
        });
      }
      expect(placeOf(base, ACTIVE["worktree of /b"], offered)).toEqual({
        location: "worktree",
        resumes: true,
      });
    },
  );

  it("is a managed worktree, never the person's own folder", () => {
    const instance = { ...elsewhere, taskId: "t", baseBranch: "main" };
    expect(followedWorktree(instance)).toEqual({ root: "/b", taskId: "t", baseBranch: "main" });
    expect(followedWorktree({ ...instance, executionLocation: "local" })).toBeUndefined();
    expect(followedWorktree(null)).toBeUndefined();
  });

  it("is where the window goes on, on its own branch only", () => {
    const place = { location: "worktree", resumes: true };
    expect(startPlaceOf({ ...input, instance: elsewhere })).toEqual(place);
    expect(startPlaceOf({ ...input, instance: elsewhere, branch: "main" })).toEqual(place);
    // Nothing says where the window works on another branch, and its worktree is not gone.
    const other = { ...input, instance: elsewhere, branch: "release" };
    for (const selected of [undefined, "worktree"] as const)
      expect(startPlaceOf({ ...other, selected })).toEqual({
        location: "worktree",
        question: "unknown",
      });
    expect(startPlaceOf({ ...other, offered: ["worktree"] })).toEqual({ location: "worktree" });
  });

  // The window left A for B, and B's worktree went. That was reported as the end of A's as well.
  it("is not gone because the worktree of another repository is", () => {
    expect(startPlaceOf({ ...input, root: "/b", instance: null }).question).toBe("lost");
    expect(startPlaceOf({ ...input, instance: null })).toEqual({
      location: "worktree",
      resumes: true,
    });
    const gone = workPlacesRefused(both, "/a", "worktree");
    expect(startPlaceOf({ ...input, instance: null, record: gone }).question).toBe("lost");
  });
});
