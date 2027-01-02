import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BRAND_AS_STATE_LEFT,
  brandAsStateRules,
  fileTypeIconFindings,
  findingsInSource,
  GENERIC_FILE_ICON_USES,
  glyphForThingFindings,
  NAMED_WITHOUT_ICON,
  unmarkedFindings,
} from "../check-file-type-icons.mjs";
import {
  assertOneMeaning,
  FILE_TYPE_OUTPUTS,
  loadFileTypes,
  main,
  parseColours,
  renderFileTypes,
} from "../generate-file-types.mjs";
import { LOCAL_KNOWLEDGE_FILE_FILTERS } from "../../packages/keiko-contracts/src/local-knowledge-file-selection.ts";
import { fileTypeOf } from "../../packages/keiko-ui/src/app/components/desktop/files/file-types.ts";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const CHAT = "packages/keiko-ui/src/app/components/desktop/ChatWindow.tsx";
const CARD = "packages/keiko-ui/src/app/components/desktop/files/FileCard.tsx";
const rulesOf = (path, text) => findingsInSource(path, text).map(({ rule }) => rule);

describe("one family of file icons", () => {
  it("finds nothing in this tree", () => {
    expect(fileTypeIconFindings(REPO_ROOT)).toEqual([]);
  });

  it("writes the generated files the repository holds", () => {
    const rendered = renderFileTypes(REPO_ROOT);
    expect([...rendered.keys()].sort()).toEqual(Object.values(FILE_TYPE_OUTPUTS).sort());
    for (const [path, text] of rendered) {
      expect(readFileSync(resolve(REPO_ROOT, path), "utf8"), path).toBe(text);
    }
  });

  it.each([
    ["second-icon-set", CHAT, '<img src="/assets/icons/typescript.svg" />'],
    ["second-icon-set", "design-system/keiko-editor-views.css", ".ev-ft.ts {"],
    ["raw-sprite", CHAT, '<use href="/assets/file-types.svg#pdf" />'],
    ["generic-file-icon", CHAT, "const FileIcon = Icons.file;"],
    ["raw-file-name", CHAT, "<li>{attachment.name}</li>"],
    ["raw-file-name", CHAT, "  {sentImage.fileName}"],
    ["raw-file-name", CHAT, "<li>{props.attachment.name}</li>"],
    ["raw-file-name", CHAT, "<li>{attachment?.name}</li>"],
    ["raw-file-name", CHAT, "<li>{item.attachment.name}</li>"],
    ["raw-file-name", CHAT, "<li>{file.name}</li>"],
  ])("refuses %s in %s", (rule, path, text) => {
    expect(rulesOf(path, text)).toEqual([rule]);
  });

  it("lets a name be handed on, a label be built and the shared parts draw", () => {
    expect(rulesOf(CHAT, "<FileTypeIcon name={attachment.name} />")).toEqual([]);
    expect(rulesOf(CHAT, "aria-label={`Remove ${attachment.name}`}")).toEqual([]);
    expect(rulesOf(CARD, '<use href="/assets/file-types.svg#pdf" />')).toEqual([]);
    expect(rulesOf(CARD, "<span>{attachment.name}</span>")).toEqual([]);
    const [allowed] = Object.keys(GENERIC_FILE_ICON_USES);
    expect(rulesOf(allowed, "const FileIcon = Icons.file;")).toEqual([]);
  });

  it("never answers with another tree's table", () => {
    loadFileTypes(REPO_ROOT);
    const root = mkdtempSync(join(tmpdir(), "keiko-file-types-"));
    try {
      mkdirSync(join(root, "design-system"));
      writeFileSync(join(root, "design-system/file-types.js"), "// publishes nothing\n");
      expect(loadFileTypes(root)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads every ending, whole name and family as the design system does", () => {
    const { TYPES, typeOf } = loadFileTypes(REPO_ROOT);
    const names = [
      ...TYPES.flatMap(({ endings = [], names: whole = [] }) => [
        ...endings.map((ending) => `folder.x/A.B.${ending.toUpperCase()}`),
        ...whole,
      ]),
      ".env.local",
      "Dockerfile.build",
      "C:\\work\\Report.PDF",
      "noending",
      "strange.zzz",
      "",
      ".",
      "ends.",
    ];
    expect(names.length).toBeGreaterThan(80);
    for (const name of names) {
      const { key, tone } = typeOf(name);
      expect(fileTypeOf(name), name).toEqual({ key, tone });
    }
  });
});

describe("the table of file types", () => {
  const design = loadFileTypes(REPO_ROOT);
  const withType = (type) => ({
    ...design,
    TYPES: [...design.TYPES, { ...design.TYPES[0], ...type }],
  });
  const NEW = { key: "new", mark: "NEW", endings: ["new"], names: [] };

  it("knows every format the Knowledge Pods accept", () => {
    const accepted = LOCAL_KNOWLEDGE_FILE_FILTERS.flatMap(({ extensions }) => extensions);
    expect(accepted.length).toBeGreaterThan(50);
    expect(accepted.filter((ending) => design.typeOf(`a.${ending}`) === design.OTHER)).toEqual([]);
  });

  it("knows a file whose name has no ending, and a path in either writing", () => {
    const keyOf = (name) => design.typeOf(name).key;
    expect(["Dockerfile", "Makefile", "Jenkinsfile", ".gitignore", "README"].map(keyOf)).toEqual([
      "container",
      "build",
      "pipeline",
      "git",
      "text",
    ]);
    expect(keyOf("C:\\bank\\KONTO.CBL")).toBe("cobol");
    expect(keyOf("trailing.")).toBe("other");
  });

  it.each([
    ["the ending pdf belongs to pdf and new", { ...NEW, endings: ["pdf"] }],
    ["the label PDF belongs to pdf and new", { ...NEW, mark: "PDF" }],
    ["the file name dockerfile belongs to container and new", { ...NEW, names: ["dockerfile"] }],
    ["the label N3 has a letter that is not drawn", { ...NEW, mark: "N3" }],
  ])("refuses a new type when %s", (problem, type) => {
    expect(() => assertOneMeaning(withType(type))).toThrow(problem);
  });

  it("takes a new type of its own", () => {
    expect(() => assertOneMeaning(withType(NEW))).not.toThrow();
  });

  it("puts every type into one group", () => {
    expect(design.GROUPS.flatMap(({ types }) => types)).toEqual(design.TYPES);
  });
});

describe("one meaning per colour", () => {
  const PAGE = "design-system/patterns.html";
  const glyphLines = (text) => glyphForThingFindings(PAGE, text).map(({ line }) => line);
  const selectors = (css) => brandAsStateRules("a.css", css).map(({ selector }) => selector);

  it.each([
    '<span class="ico" data-licon="layers" data-size="14"></span>\n<b>Knowledge Pod</b>',
    '<span data-licon="link"></span><span class="t">Jira DEMO-12</span>',
    '<span data-licon="link"></span> Confluence',
    '<span data-licon="files"></span>\n README.md',
    '<span data-licon="terminal"></span><b>Chat</b>',
    '<span\n class="ico" data-licon="code"\n></span\n><div><b>export.ts</b></div>',
    '<span data-licon="check"></span><span data-licon="layers"></span> Knowledge Pod',
    '<b data-licon="chevron"></b> <i data-licon="link"></i>Jira',
  ])("refuses a control's glyph beside the thing it stands for: %s", (html) => {
    expect(glyphLines(`<p>\n${html}`)).toHaveLength(1);
  });

  it("lets a glyph name an action, and other files show their own", () => {
    expect(glyphLines('<span data-licon="layers"></span> Queue')).toEqual([]);
    expect(glyphLines('<span data-licon="link"></span> Connect Jira')).toEqual([]);
    expect(glyphLines('<span data-licon="external"></span> export.ts')).toEqual([]);
    expect(glyphLines('<span data-mark="pod"></span> Knowledge Pod')).toEqual([]);
    // A composer's own button is not beside the heading of the part that follows its form.
    expect(glyphLines('<form><i data-licon="plug"></i></form>\n<h3>Coding Workbench</h3>')).toEqual(
      [],
    );
    expect(glyphForThingFindings("docs/a.html", '<i data-licon="code"></i> a.ts')).toEqual([]);
  });

  it.each([
    [".badge.ready { color: var(--accent); }", ".badge.ready"],
    ['.badge[data-state="ready"] { color: var(--accent-text) }', '.badge[data-state="ready"]'],
    [".gw-success { border-color: var(--accent-line); }", ".gw-success"],
    ["@media print { .row .ok { color: var(--accent); } }", ".row .ok"],
  ])("refuses the brand colour for a good state: %s", (css, selector) => {
    expect(selectors(css)).toEqual([selector]);
  });

  it("lets a state have its own colour and a thing the brand colour", () => {
    expect(selectors(".badge.ready { color: var(--feedback-success); }")).toEqual([]);
    expect(selectors(".pod { color: var(--accent-text); }")).toEqual([]);
    expect(selectors(".already-open, .token { color: var(--accent); }")).toEqual([]);
    expect(selectors("/* .ok { color: var(--accent); } */")).toEqual([]);
    expect(brandAsStateRules("a.ts", ".ok { color: var(--accent); }")).toEqual([]);
  });
});

describe("in a tree with a defect", () => {
  let root;
  const allowed = Object.keys(GENERIC_FILE_ICON_USES);
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "keiko-file-types-"));
    for (const path of ["design-system/file-types.js", "design-system/file-types.css"]) {
      mkdirSync(join(root, "design-system"), { recursive: true });
      cpSync(join(REPO_ROOT, path), join(root, path));
    }
    for (const path of new Set([...allowed, ...Object.keys(NAMED_WITHOUT_ICON)])) {
      const icon = allowed.includes(path) ? "const FileIcon = Icons.file;\n" : "";
      const rows = Object.entries(NAMED_WITHOUT_ICON[path] ?? {})
        .map(([name, why]) => `<li>{${name}}</li>`.repeat(Array.isArray(why) ? why[1] : 1))
        .join("");
      write(path, `${icon}export const Rows = () => <ul>${rows}</ul>;\n`);
    }
    for (const [path, text] of renderFileTypes(root)) write(path, text);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("starts without a finding", () => {
    expect(fileTypeIconFindings(root)).toEqual([]);
  });

  it.each(Object.values(FILE_TYPE_OUTPUTS))("names a stale %s, and writes it again", (path) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    write(path, "old");
    expect(fileTypeIconFindings(root)).toMatchObject([{ rule: "stale-generated", path }]);
    expect(main(["--check"], root)).toBe(1);
    expect(error.mock.calls[0]?.[0]).toContain(path);
    expect(main([], root)).toBe(0);
    expect(main(["--check"], root)).toBe(0);
  });

  it.each(["packages/keiko-ui/public/assets/icons", "design-system/assets/file-icons"])(
    "names a second set in %s",
    (path) => {
      write(`${path}/pdf.svg`, "<svg/>");
      expect(fileTypeIconFindings(root)).toMatchObject([{ rule: "second-icon-set", path }]);
    },
  );

  it("names the page or the style that breaks the colour rule", () => {
    write("design-system/new.html", '<p>\n<i data-licon="layers"></i> Knowledge Pod</p>');
    write("design-system/new.css", "\n.row.passed { color: var(--accent); }\n");
    expect(fileTypeIconFindings(root)).toMatchObject([
      { rule: "brand-as-state", path: "design-system/new.css", line: 2 },
      { rule: "glyph-for-a-thing", path: "design-system/new.html", line: 2 },
    ]);
  });

  it("asks for a line of the shrinking list to go once its rule is cured", () => {
    const [path, [selector]] = Object.entries(BRAND_AS_STATE_LEFT)[0];
    write(path, ".other { color: red; }\n");
    expect(fileTypeIconFindings(root)).toContainEqual({
      rule: "brand-as-state",
      path,
      line: 1,
      fix: `remove "${selector}" from BRAND_AS_STATE_LEFT`,
    });
  });

  it("names an allowance nobody uses any more", () => {
    write(allowed[0], "export {};\n");
    expect(fileTypeIconFindings(root)).toMatchObject([
      { rule: "generic-file-icon", path: allowed[0] },
    ]);
  });
});

describe("a file named on a surface carries its icon", () => {
  const PANE = "packages/keiko-ui/src/app/components/desktop/NewPane.tsx";
  const inRow = (jsx) => `export const Row = () => <ul><li>${jsx}</li></ul>;`;

  it.each([
    "{path}",
    "{file.path}",
    "{doc.safeDisplayName}",
    "{doc.displayName}",
    "{entry.name}",
    "{files[0].name}",
    "{selectedFile.name}",
    "{document.filename}",
    "{change.relativePath}",
    "{basename(props.filePath)}",
    "{sourceTitle(src)}",
    "{open ? file.path : label}",
    "{`${title}: ${props.path}`}",
    "<code>{path}</code>",
  ])("refuses %s without an icon", (jsx) => {
    expect(unmarkedFindings(PANE, inRow(jsx))).toMatchObject([{ rule: "unmarked-file-name" }]);
  });

  it("refuses a name split off a path, whatever it is called", () => {
    const text =
      "function Row({ path }) { const { name } = splitPath(path); return <b>{name}</b>; }";
    expect(unmarkedFindings(PANE, text)).toHaveLength(1);
  });

  it.each([
    "<FileTypeIcon name={file.path} />{file.path}",
    "<FileTypeIcon name={path} /><span><code>{path}</code></span>",
    "<FileOfFolder path={file.path} />",
    "{count}",
    "{pod.displayName}",
    '{t("scope.pill.file", { name })}',
    "<input value={path} />",
  ])("accepts %s", (jsx) => {
    expect(unmarkedFindings(PANE, inRow(jsx))).toEqual([]);
  });

  it("accepts a surface's own wrapper around the shared icon", () => {
    const text = `function RowIcon({ path }) { return <FileTypeIcon name={path} />; }
      export const Row = ({ path }) => <li><RowIcon path={path} />{path}</li>;`;
    expect(unmarkedFindings(PANE, text)).toEqual([]);
  });

  it("does not take a name ending in Icon for the shared icon", () => {
    const text = `function RowIcon() { return <svg />; }
      export const Row = ({ path }) => <li><RowIcon />{path}</li>;`;
    expect(unmarkedFindings(PANE, text)).toHaveLength(1);
  });

  it.each([
    "<li><FileTypeIcon name={a.path} />{a.path}</li><li>{b.path}</li>",
    "<div><FileTypeIcon name={a.path} />{a.path}</div><div><b>{b.path}</b></div>",
    "<li><FileOfFolder path={a.path} /></li><li>{b.path}</li>",
    "<li><FileTypeIcon name={a.p} />{a.name}</li><li>{b.path}</li>",
  ])("does not lend one row's icon to the next: %s", (jsx) => {
    const text = `export const Rows = () => <ul>${jsx}</ul>;`;
    expect(unmarkedFindings(PANE, text)).toHaveLength(1);
  });

  it.each(["{item.changedPath}", "{pathTail(state.path)}", "{fallback || file.path}"])(
    "refuses %s as well",
    (jsx) => {
      expect(unmarkedFindings(PANE, inRow(jsx))).toHaveLength(1);
    },
  );

  it.each(["{file.oldPath !== undefined && <b />}", "{repo.rootPath}", '{path === "" ? null : 1}'])(
    "leaves %s alone",
    (jsx) => {
      expect(unmarkedFindings(PANE, inRow(jsx))).toEqual([]);
    },
  );

  it("asks for the icon of a dialog headed by a file's name", () => {
    const dialog = (icon) => `export const D = () => <Viewer title={state.path} icon={${icon}} />;`;
    expect(unmarkedFindings(PANE, dialog("<DiffIcon />"))).toHaveLength(1);
    expect(unmarkedFindings(PANE, dialog("<FileTypeIcon name={state.path} />"))).toEqual([]);
  });

  it("judges a further use of an allowed name", () => {
    const path = Object.keys(NAMED_WITHOUT_ICON).find((key) => key.endsWith("FilesWidget.tsx"));
    const rows = "<li>{entry.name}</li><li>{entry.name}</li>";
    expect(unmarkedFindings(path, `export const R = () => <ul>${rows}</ul>;`)).toHaveLength(1);
  });

  it("asks for an allowance to go once its name is gone", () => {
    const [path] = Object.keys(NAMED_WITHOUT_ICON);
    expect(unmarkedFindings(path, "export {};")).toMatchObject([
      { fix: expect.stringContaining("NAMED_WITHOUT_ICON") },
    ]);
  });

  it.each(['Icons["file"]', "const { file: Plain } = Icons;"])("refuses %s", (text) => {
    expect(rulesOf(CHAT, text)).toEqual(["generic-file-icon"]);
  });
});

describe("parseColours", () => {
  const css = (light) =>
    `:root { --ft-red: #aa0000; --ft-red-fill: #110000; }\n:root[data-theme="light"] { ${light} }`;

  it("reads a pen and a fill for each theme", () => {
    const { light } = parseColours(css("--ft-red: #bb0000; --ft-red-fill: #220000;"));
    expect(light.get("red")).toEqual({ pen: "#bb0000", fill: "#220000" });
  });

  it.each([
    ["a short colour", "--ft-red: #b00; --ft-red-fill: #220000;"],
    ["a missing fill", "--ft-red: #bb0000;"],
    ["a tone of one theme only", "--ft-red: #bb0000; --ft-red-fill: #220000; --ft-blue: #0000bb;"],
    ["no light theme", ""],
  ])("refuses %s", (_label, light) => {
    expect(() => parseColours(css(light))).toThrow("needs a pen and a fill");
  });

  it("refuses a file without any tone", () => {
    expect(() => parseColours(':root {}\n:root[data-theme="light"] {}')).toThrow("needs a pen");
  });
});
