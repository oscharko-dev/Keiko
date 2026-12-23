// Accessibility lab (#4958): the rules discovery follows. They decide what the bench presses in a
// real product, so every guard is tested both ways: openers are pressed, destructive, starting and
// value controls are not, and the two documented exceptions stay narrow.
import { describe, expect, it } from "vitest";
import { A11Y_SURFACES } from "../../tests/e2e/support/a11y-surfaces.ts";
import {
  checkCoverage,
  classifyCandidate,
  displayName,
  matchLanguages,
  parseSnapshotLine,
  surfaceKey,
  windowType,
  withOpenerOrdinals,
} from "../testing/accessibility-lab/discover.mjs";

function candidate(overrides = {}) {
  return {
    role: "button",
    name: "Settings",
    hasPopup: false,
    expandedFalse: false,
    inPrimaryNav: false,
    selected: false,
    inMenu: false,
    ...overrides,
  };
}

describe("accessibility lab discovery rules", () => {
  it("presses the primary navigation and popup openers of the shell, nothing else there", () => {
    expect(classifyCandidate(candidate({ inPrimaryNav: true }), "shell")).toEqual({
      action: "click",
      opens: "surface",
    });
    expect(classifyCandidate(candidate({ name: "Lock layout" }), "shell")).toBeUndefined();
    expect(classifyCandidate(candidate({ name: "More", hasPopup: true }), "shell")).toEqual({
      action: "click",
      opens: "surface",
    });
  });

  it("presses popup openers, ellipsis entries and unselected tabs inside a window", () => {
    expect(
      classifyCandidate(candidate({ name: "Information", expandedFalse: true }), "window"),
    ).toEqual({ action: "click", opens: "surface" });
    expect(classifyCandidate(candidate({ name: "Rename…" }), "window")).toEqual({
      action: "click",
      opens: "surface",
    });
    expect(classifyCandidate(candidate({ role: "tab", name: "Deleted 0" }), "window")).toEqual({
      action: "click",
      opens: "view",
    });
    expect(
      classifyCandidate(candidate({ role: "tab", name: "Active 1", selected: true }), "window"),
    ).toBeUndefined();
    expect(
      classifyCandidate(candidate({ role: "tab", name: "Deleted 0" }), "view"),
    ).toBeUndefined();
    expect(classifyCandidate(candidate({ name: "Minimize Git window" }), "window")).toBeUndefined();
  });

  it("opens the lab's own fixture items and their context menus, and no other entries", () => {
    expect(
      classifyCandidate(
        candidate({ name: "Lab chat Dec 23, 03:50 PM / e2e-chat-model" }),
        "window",
      ),
    ).toEqual({ action: "click", opens: "surface" });
    expect(classifyCandidate(candidate({ role: "treeitem", name: "README.md" }), "window")).toEqual(
      { action: "context", opens: "menu" },
    );
    expect(classifyCandidate(candidate({ name: "Lab chatter" }), "window")).toBeUndefined();
    expect(classifyCandidate(candidate({ name: "Someone else's chat" }), "window")).toBeUndefined();
  });

  it("skips destructive, starting and global actions, in English and German", () => {
    for (const name of [
      "Delete selected (0)",
      "Start coding run",
      "Sign out",
      "Reset layout",
      "Löschen",
      "Ausführen",
      "Abmelden",
    ]) {
      expect(classifyCandidate(candidate({ name, hasPopup: true }), "window")).toEqual({
        skip: "destructive, global or starting action",
      });
    }
    expect(classifyCandidate(candidate({ name: "Delete Lab chat" }), "window")).toBeUndefined();
  });

  it("opens a destructive menu entry only when it ends in an ellipsis, which means a confirmation", () => {
    expect(
      classifyCandidate(candidate({ role: "menuitem", name: "Delete…", inMenu: true }), "window"),
    ).toEqual({ action: "click", opens: "surface" });
    expect(
      classifyCandidate(
        candidate({ role: "menuitem", name: "Löschen...", inMenu: true }),
        "window",
      ),
    ).toEqual({ action: "click", opens: "surface" });
    expect(
      classifyCandidate(candidate({ role: "menuitem", name: "Delete", inMenu: true }), "window"),
    ).toBeUndefined();
    expect(
      classifyCandidate(candidate({ role: "menuitem", name: "Copy path", inMenu: true }), "window"),
    ).toBeUndefined();
    const popup = { hasPopup: true };
    expect(
      classifyCandidate(candidate({ ...popup, name: "Delete chat", inMenu: true }), "window"),
    ).toEqual({ skip: "destructive, global or starting action" });
    expect(classifyCandidate(candidate({ ...popup, name: "Remove project" }), "dialog")).toEqual({
      skip: "destructive, global or starting action",
    });
    expect(
      classifyCandidate(candidate({ ...popup, name: "Delete…", inMenu: true }), "window"),
    ).toEqual({ action: "click", opens: "surface" });
    const inDialog = { skip: "inside a dialog only its Open … button and popups are pressed" };
    expect(classifyCandidate(candidate({ name: "Choose folder…" }), "dialog")).toEqual(inDialog);
    expect(
      classifyCandidate(candidate({ name: "Details", expandedFalse: true }), "dialog"),
    ).toEqual(inDialog);
    expect(classifyCandidate(candidate({ role: "tab", name: "General" }), "dialog")).toEqual(
      inDialog,
    );
    expect(classifyCandidate(candidate({ name: "Cancel" }), "dialog")).toBeUndefined();
    expect(classifyCandidate(candidate({ ...popup, name: "Model" }), "dialog")).toEqual({
      action: "click",
      opens: "surface",
    });
  });

  it("inside a dialog presses only popups and the Open button, never confirm or cancel", () => {
    expect(classifyCandidate(candidate({ name: "Open Files" }), "dialog")).toEqual({
      action: "click",
      opens: "surface",
    });
    expect(classifyCandidate(candidate({ name: "Chat öffnen" }), "dialog")).toEqual({
      action: "click",
      opens: "surface",
    });
    expect(classifyCandidate(candidate({ name: "Delete" }), "dialog")).toBeUndefined();
    expect(classifyCandidate(candidate({ name: "Cancel" }), "dialog")).toBeUndefined();
    expect(
      classifyCandidate(candidate({ role: "link", name: "Open docs" }), "dialog"),
    ).toBeUndefined();
    expect(classifyCandidate(candidate({ name: "Options", hasPopup: true }), "dialog")).toEqual({
      action: "click",
      opens: "surface",
    });
  });

  it("never presses value controls or nameless controls", () => {
    for (const role of ["combobox", "textbox", "checkbox", "switch", "option", "slider"]) {
      expect(classifyCandidate(candidate({ role, expandedFalse: true }), "window")).toBeUndefined();
    }
    expect(classifyCandidate(candidate({ name: "", hasPopup: true }), "window")).toBeUndefined();
  });
});

describe("accessibility lab surface identity", () => {
  it("keys windows by type, dialogs by opener and classes, views by tab position", () => {
    expect(windowType("chat-6f1c2d3e-aaaa-bbbb")).toBe("chat");
    expect(windowType("governedGit")).toBe("governedGit");
    expect(windowType("chat-my0aktbp")).toBe("chat");
    expect(windowType("files-my0al5mc")).toBe("files");
    expect(windowType("editor:abc")).toBe("editor");
    expect(windowType("editor-2")).toBe("editor");
    expect(windowType(undefined)).toBe("");
    const parent = { key: "window:files" };
    expect(surfaceKey(parent, { kind: "window", windowId: "chat-1234567890" })).toBe("window:chat");
    expect(surfaceKey(parent, { kind: "window", windowId: "chat", fromItem: true })).toBe(
      "window:chat@item",
    );
    expect(surfaceKey(parent, { kind: "view", ordinal: 1 })).toBe("window:files#tab1");
    const dialog = surfaceKey(parent, {
      kind: "dialog",
      opener: "menuitem::x:1",
      classes: ["dlg"],
    });
    expect(dialog).toMatch(/^window:files>dialog:[0-9a-f]{10}$/u);
    expect(
      surfaceKey(parent, { kind: "dialog", opener: "menuitem::x:0", classes: ["dlg"] }),
    ).not.toBe(dialog);
  });

  it("drops the selection suffix from window names", () => {
    expect(displayName("Git — selected")).toBe("Git");
    expect(displayName("Git — ausgewählt")).toBe("Git");
    expect(displayName("Chat — Lab chat")).toBe("Chat — Lab chat");
    expect(displayName(undefined)).toBe("");
  });

  it("numbers look-alike openers so a menu's entries stay apart", () => {
    const listed = withOpenerOrdinals([
      { signature: "menuitem:item:" },
      { signature: "menuitem:item:" },
      { signature: "button::" },
    ]);
    expect(listed.map((entry) => entry.opener)).toEqual([
      "menuitem:item::0",
      "menuitem:item::1",
      "button:::0",
    ]);
  });

  it("reads role and name from the first line of an ARIA snapshot", () => {
    expect(parseSnapshotLine('- button "Close \\"x\\" window"')).toEqual({
      role: "button",
      name: 'Close "x" window',
    });
    expect(parseSnapshotLine('- treeitem "README.md":\n  - text: x')).toEqual({
      role: "treeitem",
      name: "README.md",
    });
    expect(parseSnapshotLine("- separator")).toEqual({ role: "separator", name: "" });
    expect(parseSnapshotLine("")).toBeUndefined();
    expect(parseSnapshotLine("text: loose")).toBeUndefined();
  });
});

describe("accessibility lab coverage minimum", () => {
  const found = [
    { key: "shell", kind: "shell" },
    { key: "palette", kind: "dialog" },
    { key: "window:chat", kind: "window", windowType: "chat" },
    { key: "window:coding", kind: "window", windowType: "coding" },
    { key: "window:editor", kind: "window", windowType: "editor" },
    { key: "window:governedGit", kind: "window", windowType: "governedGit" },
    { key: "window:files>dialog:x", kind: "dialog", windowType: "files", name: "Delete file?" },
    { key: "update-notice", kind: "notice" },
  ];

  it("passes when every contract surface of the axe smoke was reached", () => {
    const coverage = checkCoverage(found);
    expect(coverage.missing).toEqual([]);
    expect(coverage.rows).toHaveLength(A11Y_SURFACES.length);
  });

  it("names each missing contract surface, including one without a matcher", () => {
    expect(
      checkCoverage(found.filter((surface) => surface.key !== "window:editor")).missing,
    ).toEqual(["editor"]);
    expect(
      checkCoverage(
        found.map((surface) =>
          surface.windowType === "files" ? { ...surface, name: "Rename file" } : surface,
        ),
      ).missing,
    ).toEqual(["delete-confirm"]);
    expect(checkCoverage(found, [{ id: "new-surface", label: "x" }]).missing).toEqual([
      "new-surface",
    ]);
    expect(checkCoverage([]).missing).toHaveLength(A11Y_SURFACES.length);
  });

  it("joins languages by key and reports a surface reached in one language only", () => {
    const en = {
      surfaces: [
        { key: "a", name: "A" },
        { key: "b", name: "B" },
      ],
    };
    const de = { surfaces: [{ key: "a", name: "A de" }] };
    const joined = matchLanguages({ en, de });
    expect(
      joined.surfaces.map((surface) => [surface.key, surface.name, surface.languages]),
    ).toEqual([
      ["a", "A", ["de", "en"]],
      ["b", "B", ["en"]],
    ]);
    expect(joined.oneLanguage).toEqual([{ key: "b", languages: ["en"] }]);
    expect(joined.surfaces[0].byLanguage.de.name).toBe("A de");
  });
});
