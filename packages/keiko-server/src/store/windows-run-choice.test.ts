import { describe, expect, it } from "vitest";
import type { WindowsRunChoice } from "@oscharko-dev/keiko-contracts";
import { createInMemoryUiStore, type UiStore, type WindowsRunChoiceRecord } from "./index.js";

const REPO = "repository-0123456789abcdef";
const OTHER = "repository-fedcba9876543210";
const PROJECT = "/projects/one";
const FOLDER = "1".repeat(64);
const OTHER_FOLDER = "2".repeat(64);

const update = (
  store: UiStore,
  repositoryId: string,
  choice: WindowsRunChoice,
  expectedRevision: number,
  projectPath = PROJECT,
  folderIdentity: string | undefined = FOLDER,
): WindowsRunChoiceRecord | undefined =>
  store.updateWindowsRunChoice({
    repositoryId,
    projectPath,
    folderIdentity,
    choice,
    expectedRevision,
  });

describe("the stored choice of how a project runs on Windows", () => {
  it("knows nothing until a person chose, and then only for that project", () => {
    const store = createInMemoryUiStore();
    expect(store.readWindowsRunChoice(REPO)).toBeUndefined();
    const chosen = {
      repositoryId: REPO,
      choice: "standalone",
      revision: 1,
      folderIdentity: FOLDER,
    };
    expect(update(store, REPO, "standalone", 0)).toEqual(chosen);
    expect(store.readWindowsRunChoice(REPO)).toEqual(chosen);
    expect(store.readWindowsRunChoice(OTHER)).toBeUndefined();
    store.close();
  });

  it("always admits the way back to the sandbox, and the way out only from the current state", () => {
    const store = createInMemoryUiStore();
    update(store, REPO, "standalone", 0);
    expect(update(store, REPO, "sandbox", 0)).toMatchObject({
      choice: "sandbox",
      revision: 2,
    });
    expect(update(store, REPO, "standalone", 1)).toBeUndefined();
    expect(store.readWindowsRunChoice(REPO)).toMatchObject({ choice: "sandbox", revision: 2 });
    expect(update(store, REPO, "standalone", 2)?.revision).toBe(3);
    store.close();
  });

  it("stores nothing under a name that is not a repository id", () => {
    const store = createInMemoryUiStore();
    for (const id of ["", "/absolute/path", "a b", "a".repeat(129)]) {
      expect(update(store, id, "standalone", 0), id).toBeUndefined();
      expect(store.readWindowsRunChoice(id), id).toBeUndefined();
    }
    store.close();
  });

  it("keeps one choice for a project, and leaves another project's alone", () => {
    const store = createInMemoryUiStore();
    const third = "repository-third";
    update(store, REPO, "standalone", 0);
    update(store, third, "standalone", 0, "/projects/two", OTHER_FOLDER);
    // A refused choice ends nothing.
    expect(update(store, OTHER, "standalone", 7)).toBeUndefined();
    expect(store.readWindowsRunChoice(REPO)?.choice).toBe("standalone");
    update(store, OTHER, "standalone", 0);
    expect(store.readWindowsRunChoice(REPO)).toMatchObject({ choice: "sandbox", revision: 2 });
    expect(store.readWindowsRunChoice(OTHER)?.choice).toBe("standalone");
    expect(store.readWindowsRunChoice(third)?.choice).toBe("standalone");
    store.close();
  });

  it("belongs to the project that chose last", () => {
    const store = createInMemoryUiStore();
    update(store, REPO, "standalone", 0);
    update(store, REPO, "standalone", 1, "/projects/two", OTHER_FOLDER);
    update(store, OTHER, "standalone", 0);
    expect(store.readWindowsRunChoice(REPO)?.choice).toBe("standalone");
    store.close();
  });

  it("keeps one choice for a folder, whichever project it is opened as", () => {
    const store = createInMemoryUiStore();
    update(store, REPO, "standalone", 0);
    update(store, OTHER, "sandbox", 0, "/projects/two");
    expect(store.readWindowsRunChoice(REPO)).toMatchObject({ choice: "sandbox", revision: 2 });
    store.close();
  });

  it("stores only the sandbox for a folder without a lasting identity", () => {
    const store = createInMemoryUiStore();
    const unnamed = { repositoryId: REPO, projectPath: PROJECT, folderIdentity: undefined };
    expect(
      store.updateWindowsRunChoice({ ...unnamed, choice: "standalone", expectedRevision: 0 }),
    ).toBeUndefined();
    expect(store.readWindowsRunChoice(REPO)).toBeUndefined();
    store.updateWindowsRunChoice({ ...unnamed, choice: "sandbox", expectedRevision: 0 });
    expect(store.readWindowsRunChoice(REPO)).toEqual({
      repositoryId: REPO,
      choice: "sandbox",
      revision: 1,
      folderIdentity: undefined,
    });
    store.close();
  });
});
