import { Buffer } from "node:buffer";
import { expect } from "@playwright/test";
import {
  WORKSPACE_SEARCH_MAX_RESULTS,
  validateWorkspaceReplacePreviewRequest,
  WORKSPACE_REPLACE_MAX_FILES,
} from "@oscharko-dev/keiko-contracts/runtime/workspace-search";
import { check, mustReject } from "../desktop/proof.mjs";
import { button, disk, edit, headers, openEditor, register } from "./driver.mjs";
import { searchRoute, previewRoute, applyRoute, search, preview } from "./replace.mjs";
import { assertFiles, assertLimit, assertPaths } from "./proof.mjs";

const replacementByteLimit = 64 * 1024;
const exact = "query".repeat(40);
const needle = "BucketEntry";
const changed = "ConfirmedEntry";
const target = "query.txt";
const name = (i) => "document-" + String(i).padStart(3, "0") + ".txt";

function request(root) {
  return {
    root,
    mode: "literal",
    caseSensitive: false,
    includeGlobs: [],
    excludeGlobs: [],
    query: exact,
  };
}
function limits(offset) {
  return [
    { query: exact + "x".repeat(offset) },
    { excludeGlobs: ["x".repeat(200 + offset)] },
    {
      includeGlobs: [
        "*.txt",
        ...Array.from({ length: 31 + offset }, (_, n) => "not-" + String(n) + ".txt"),
      ],
    },
    { maxResults: WORKSPACE_SEARCH_MAX_RESULTS + offset },
  ];
}

async function observe(page, route, data) {
  const response = await page.request.post(route, { headers, data });
  const body = await response.json();
  return {
    status: response.status(),
    code: body.error?.code,
    paths: (body.results ?? body.files)?.map((item) => item.path),
  };
}

async function validate(page, route, data, offset) {
  const reply = await observe(page, route, data);
  if (offset === 0) assertLimit(reply, 200, [target]);
  else {
    assertLimit(reply, 400, []);
    await mustReject("editor-boundary-status", () => assertLimit(reply, 200, [target]));
  }
}

async function serverLimits(page, root) {
  for (const offset of [0, 1]) {
    const base = request(root);
    for (const item of limits(offset)) {
      await validate(
        page,
        searchRoute,
        { ...base, maxResults: WORKSPACE_SEARCH_MAX_RESULTS, ...item },
        offset,
      );
    }
    const maxFiles = WORKSPACE_REPLACE_MAX_FILES + offset;
    await validate(page, previewRoute, { ...base, replacement: changed, maxFiles }, offset);
  }
}

async function replacementLimit(editor, offset) {
  const { root, page } = editor;
  const content = "界" + "x".repeat(replacementByteLimit + offset - 3);
  check(Buffer.byteLength(content) === replacementByteLimit + offset, "editor-replacement-shape");
  const reply = await preview(page, root, content);
  const data = reply.request().postDataJSON();
  check(data.query === exact && data.replacement === content, "editor-replacement-trim");
  check(
    validateWorkspaceReplacePreviewRequest(data).ok === offset <= 0,
    "editor-replacement-contract",
  );
  if (offset <= 0) {
    check(reply.status() === 200, "editor-replacement-at-limit-" + String(reply.status()));
    const { files } = await reply.json();
    assertPaths(
      [target],
      files.map((item) => item.path),
    );
    check(
      files[0].edits.length === 1 && files[0].edits[0].newText === content,
      "editor-replacement-preview",
    );
    await expect(button(page, "Apply reviewed replace")).toBeEnabled();
  } else {
    const status = reply.status();
    const code = (await reply.json()).error?.code;
    check(
      (status === 400 && code === "INVALID_REQUEST") ||
        (status === 413 && code === "PAYLOAD_TOO_LARGE"),
      "editor-replacement-over-limit",
    );
    await expect(button(page, "Apply reviewed replace")).toHaveCount(0);
    await mustReject("editor-replacement-rejected", () =>
      check(status === 200, "editor-replacement-rejected"),
    );
  }
  check(disk(root, target) === exact, "unconfirmed-replace");
}

function contents(root, files) {
  return Object.fromEntries(Object.keys(files).map((file) => [file, disk(root, file)]));
}

async function previewSet(page, root) {
  const [reply] = await Promise.all([
    page.waitForResponse(
      (item) => item.url().endsWith(searchRoute) && item.request().postDataJSON().query === needle,
    ),
    page.getByRole("searchbox", { name: "Search files and symbols" }).fill(needle),
  ]);
  check(reply.ok(), "editor-search");
  const result = await reply.json();
  check(
    result.truncated === true && result.results.length === WORKSPACE_SEARCH_MAX_RESULTS,
    "editor-results",
  );
  await expect(page.getByText(/Results were capped/u).first()).toBeVisible();
  const response = await preview(page, root, changed);
  check(response.ok(), "editor-set-preview");
  const { files, truncated } = await response.json();
  check(truncated === true && files.length === WORKSPACE_REPLACE_MAX_FILES, "editor-files");
  const paths = files.map((file) => file.path);
  assertPaths(
    result.results.map((item) => item.path),
    paths,
  );
  await expect(page.getByTestId("keiko-diff-file")).toHaveCount(paths.length);
  return paths;
}

async function exactChanges(editor, source) {
  const { page, root } = editor;
  const paths = await previewSet(page, root);
  const open = name(0);
  check(paths.includes(open), "editor-dirty-missing");
  assertFiles(source, contents(root, source));
  const [response] = await Promise.all([
    page.waitForResponse((item) => item.url().endsWith(applyRoute)),
    button(page, "Apply reviewed replace").click(),
  ]);
  check(response.ok(), "editor-apply");
  const closed = paths.filter((path) => path !== open);
  assertPaths(
    closed,
    response
      .request()
      .postDataJSON()
      .files.map((file) => file.path),
  );
  await expect(page.getByText(String(paths.length) + " files applied.").first()).toBeVisible();
  const expected = { ...source };
  for (const file of closed) expected[file] = changed;
  assertFiles(expected, contents(root, source));
  await expect(editor.pane.locator(".view-line", { hasText: changed + "Dirty" })).toBeVisible();
  await mustReject("reviewed-file-changed", () =>
    assertFiles({ ...expected, [open]: changed }, contents(root, source)),
  );
}

function inventory() {
  const files = Array.from({ length: WORKSPACE_REPLACE_MAX_FILES + 1 }, (_, i) => [
    name(i),
    needle,
  ]);
  return { ...Object.fromEntries(files), [target]: exact };
}

async function matrix(page, root, theme, source, label) {
  const editor = await openEditor(page, root, theme, [name(0)], label);
  await edit(editor, name(0), needle + "Dirty");
  await search(page, exact);
  await serverLimits(page, root);
  // First establish the complete UI preview on the same transport below its envelope limit.
  // Exercise refusals and reviewed writes even when a permitted replacement cannot cross it.
  const failures = [];
  for (const offset of [60000 - replacementByteLimit, 1, -1, 0]) {
    try {
      await replacementLimit(editor, offset);
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await exactChanges(editor, source);
  } catch (error) {
    failures.push(error);
  }
  check(failures.length === 0, "editor-matrix", {
    cause: new AggregateError(failures, "Editor limits"),
  });
}

export async function boundaries({ page, root, theme, desktop }) {
  const source = inventory();
  const failures = [];
  for (const label of ["first-boundary", "second-boundary"]) {
    const current = await register(page, root, label, source);
    const targetPage = label === "first-boundary" ? page : await desktop.context.newPage();
    try {
      await matrix(targetPage, current, theme, source, label);
    } catch (error) {
      failures.push(error);
    }
  }
  check(failures.length === 0, "editor-boundaries", {
    cause: new AggregateError(failures, "Editor boundaries"),
  });
}
