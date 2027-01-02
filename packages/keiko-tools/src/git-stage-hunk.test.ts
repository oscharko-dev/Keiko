import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createNodeGitMutationAdapter } from "./git-mutation-node.js";
import { selectHunkBytes } from "./git-stage-hunk.js";

const before = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\n";
const edited = before.replace("a\n", "a1\na2\n").replace("l\n", "last\n");
const diff = [
  "diff --git a/x b/x",
  "index abcdef0..abcdef1 100644",
  "--- a/x",
  "+++ b/x",
  "@@ -1,4 +1,5 @@",
  "-a",
  "+a1",
  "+a2",
  " b",
  " c",
  " d",
  "@@ -9,4 +10,4 @@ h",
  " i",
  " j",
  " k",
  "-l",
  "+last",
  "",
].join("\n");
const digest = createHash("sha256").update(diff).digest("hex");
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

it("takes only the chosen hunk over the existing index, including a shifted second change", () => {
  expect(selectHunkBytes(diff, digest + ":1", bytes(before), bytes(edited))).toEqual(
    bytes(edited.replace("last", "l")),
  );
  expect(selectHunkBytes(diff, digest + ":9", bytes(before), bytes(edited))).toEqual(
    bytes(before.replace("l\n", "last\n")),
  );
});

it("refuses a stale preview, changed index or worktree, unknown range and malformed lines", () => {
  expect(selectHunkBytes(diff + "x", digest + ":1", bytes(before), bytes(edited))).toBeUndefined();
  expect(selectHunkBytes(diff, digest + ":1", bytes("x" + before), bytes(edited))).toBeUndefined();
  expect(selectHunkBytes(diff, digest + ":1", bytes(before), bytes("x" + edited))).toBeUndefined();
  expect(selectHunkBytes(diff, digest + ":7", bytes(before), bytes(edited))).toBeUndefined();
  const broken = diff.replace(" b\n", "?b\n");
  expect(
    selectHunkBytes(
      broken,
      createHash("sha256").update(broken).digest("hex") + ":1",
      bytes(before),
      bytes(edited),
    ),
  ).toBeUndefined();
});

it("keeps the original EOF and BOM across a CRLF change", () => {
  const changes = [
    "@@ -1,2 +1,2 @@",
    " \uFEFFstart\r",
    "-old",
    "\\ No newline at end of file",
    "+new",
    "\\ No newline at end of file",
    "",
  ].join("\n");
  const selector = createHash("sha256").update(changes).digest("hex") + ":1";
  expect(
    selectHunkBytes(changes, selector, bytes("\uFEFFstart\r\nold"), bytes("\uFEFFstart\r\nnew")),
  ).toEqual(bytes("\uFEFFstart\r\nnew"));
  expect(selectHunkBytes(changes, selector, bytes("\0"), bytes("new"))).toBeUndefined();
});

it("handles an empty original file without taking a neighboring insertion", () => {
  const addition = "@@ -0,0 +1 @@\n+first\n";
  const selector = createHash("sha256").update(addition).digest("hex") + ":0";
  expect(selectHunkBytes(addition, selector, bytes(""), bytes("first\n"))).toEqual(
    bytes("first\n"),
  );
});

it("stages one hunk in a real index and refuses replay without changing the working file", async () => {
  const root = realpathSync(mkdtempSync(join(process.cwd(), "keiko-stage-hunk-")));
  const env = {
    PATH: process.env.PATH ?? "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "no-local-preferences"),
  };
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
  try {
    git("init", "-q");
    const file = join(root, "x.txt");
    writeFileSync(file, before);
    git("add", "--", "x.txt");
    writeFileSync(file, edited);
    const patch = git(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--ours",
      "--",
      ":(literal)x.txt",
    );
    const hunkId = createHash("sha256").update(patch).digest("hex") + ":1";
    const deps: Parameters<typeof createNodeGitMutationAdapter>[0] = {
      workspace: {
        root,
        selectedRoot: root,
        name: "test",
        version: undefined,
        testFramework: "vitest",
        sourceDirs: [],
        testDirs: [],
        languages: [],
        ignoreLines: [],
      },
      processEnv: env,
    };
    const adapter = createNodeGitMutationAdapter(deps);
    const request = { hunkId, pathspecs: ["x.txt"] };
    expect((await adapter.stage({ ...request, pathspecs: ["x.txt", "unknown.txt"] })).outcome).toBe(
      "failed",
    );
    expect(git("show", ":x.txt")).toBe(before);
    expect((await adapter.stage({ ...request, hunkId: "invalid" })).outcome).toBe("failed");
    expect(git("show", ":x.txt")).toBe(before);
    let checks = 0;
    const revoked = createNodeGitMutationAdapter({
      ...deps,
      beforeIndexUpdate: () => ++checks === 1,
    });
    expect((await revoked.stage(request)).outcome).toBe("failed");
    expect(checks).toBeGreaterThan(1);
    expect(git("show", ":x.txt")).toBe(before);
    expect((await adapter.stage(request)).outcome).toBe("succeeded");
    const index = git("show", ":x.txt");
    expect(index).toBe(edited.replace("last", "l"));
    expect((await adapter.stage(request)).outcome).toBe("failed");
    expect(git("show", ":x.txt")).toBe(index);
    expect(readFileSync(file, "utf8")).toBe(edited);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Git for Windows sets core.autocrlf=true for the whole system, so this is the ordinary checkout there.
it.each([
  { name: "a CRLF checkout", config: "true", attributes: "", eol: "\r\n" },
  { name: "a line-feed file under autocrlf", config: "true", attributes: "", eol: "\n" },
  { name: "autocrlf=input", config: "input", attributes: "", eol: "\n" },
  { name: "a text=auto attribute", config: "false", attributes: "* text=auto\n", eol: "\n" },
  { name: "an eol=crlf attribute", config: "false", attributes: "* text eol=crlf\n", eol: "\r\n" },
])("stages one hunk of $name as Git itself would store it", async ({ config, attributes, eol }) => {
  const root = realpathSync(mkdtempSync(join(process.cwd(), "keiko-stage-hunk-")));
  const env = {
    PATH: process.env.PATH ?? "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "no-local-preferences"),
  };
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
  const onDisk = (text: string): string => text.replaceAll("\n", eol);
  try {
    git("init", "-q");
    git("config", "core.autocrlf", config);
    if (attributes !== "") writeFileSync(join(root, ".gitattributes"), attributes);
    const file = join(root, "x.txt");
    writeFileSync(file, onDisk(before));
    git("add", "--", "x.txt");
    writeFileSync(file, onDisk(edited));
    const patch = git(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--ours",
      "--",
      ":(literal)x.txt",
    );
    const hunkId = createHash("sha256").update(patch).digest("hex") + ":1";
    const adapter = createNodeGitMutationAdapter({
      workspace: {
        root,
        selectedRoot: root,
        name: "test",
        version: undefined,
        testFramework: "vitest",
        sourceDirs: [],
        testDirs: [],
        languages: [],
        ignoreLines: [],
      },
      processEnv: env,
    });
    expect((await adapter.stage({ hunkId, pathspecs: ["x.txt"] })).outcome).toBe("succeeded");
    expect(git("show", ":x.txt")).toBe(edited.replace("last", "l"));
    expect(readFileSync(file, "utf8")).toBe(onDisk(edited));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("still refuses a hunk of a file whose checkout Git could not give back", async () => {
  const root = realpathSync(mkdtempSync(join(process.cwd(), "keiko-stage-hunk-")));
  const env = {
    PATH: process.env.PATH ?? "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "no-local-preferences"),
  };
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
  try {
    git("init", "-q");
    git("config", "core.autocrlf", "true");
    const file = join(root, "x.txt");
    writeFileSync(file, before);
    git("add", "--", "x.txt");
    // Mixed line breaks: staging would rewrite the file's own endings.
    const mixed = edited.replace("a1\n", "a1\r\n");
    writeFileSync(file, mixed);
    const patch = git(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--ours",
      "--",
      ":(literal)x.txt",
    );
    const hunkId = createHash("sha256").update(patch).digest("hex") + ":1";
    const adapter = createNodeGitMutationAdapter({
      workspace: {
        root,
        selectedRoot: root,
        name: "test",
        version: undefined,
        testFramework: "vitest",
        sourceDirs: [],
        testDirs: [],
        languages: [],
        ignoreLines: [],
      },
      processEnv: env,
    });
    expect((await adapter.stage({ hunkId, pathspecs: ["x.txt"] })).outcome).toBe("failed");
    expect(git("show", ":x.txt")).toBe(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps the line breaks of a file the index already holds with carriage returns", async () => {
  const root = realpathSync(mkdtempSync(join(process.cwd(), "keiko-stage-hunk-")));
  const env = {
    PATH: process.env.PATH ?? "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "no-local-preferences"),
  };
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
  try {
    git("init", "-q");
    const file = join(root, "x.txt");
    const crlf = (text: string): string => text.replaceAll("\n", "\r\n");
    writeFileSync(file, crlf(before));
    git("add", "--", "x.txt");
    // Git leaves such a path unconverted under autocrlf: the hunk must keep its carriage returns.
    git("config", "core.autocrlf", "true");
    writeFileSync(file, crlf(edited));
    const patch = git(
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--ours",
      "--",
      ":(literal)x.txt",
    );
    const hunkId = createHash("sha256").update(patch).digest("hex") + ":1";
    const adapter = createNodeGitMutationAdapter({
      workspace: {
        root,
        selectedRoot: root,
        name: "test",
        version: undefined,
        testFramework: "vitest",
        sourceDirs: [],
        testDirs: [],
        languages: [],
        ignoreLines: [],
      },
      processEnv: env,
    });
    expect((await adapter.stage({ hunkId, pathspecs: ["x.txt"] })).outcome).toBe("succeeded");
    expect(git("show", ":x.txt")).toBe(crlf(edited.replace("last", "l")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
