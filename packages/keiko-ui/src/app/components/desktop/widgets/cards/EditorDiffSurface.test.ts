import { createElement } from "react";
import { render } from "@testing-library/react";
import { type I18nTranslate, loadLocaleMessages, translate } from "@/lib/i18n";
import { describe, expect, it, vi } from "vitest";
import type { PatchPreviewSource } from "@oscharko-dev/keiko-editor";
import type {
  WorkspaceReplacePreviewFileEdit,
  WorkspaceReplacePreviewResponse,
} from "@oscharko-dev/keiko-contracts";

import type { EditorRuntimeStatus, KeikoEditorLoadState } from "@oscharko-dev/keiko-editor";
import EditorDiffSurface, {
  type EditorDiffSurfaceProps,
  buildWorkspaceReplacePatchModel,
  diffLanguageLoadNotice,
  resolveLoadState,
} from "./EditorDiffSurface";

// `EditorDiffSurface.tsx` imports `./editorMonacoRuntime` for its side-effecting, browser-only Monaco
// bootstrap (real `monaco-editor` value imports, documented as reachable only via a client-only
// dynamic import — never usable under jsdom). Only the default-exported component uses it; the pure
// `buildWorkspaceReplacePatchModel` under test does not. Mock it out so the module loads without it.
vi.mock("./editorMonacoRuntime", () => ({
  areMonacoLanguagesReady: (): boolean => true,
  ensureMonacoLanguages: (): Promise<void> => Promise.resolve(),
  ensureMonacoRuntime: (): EditorRuntimeStatus => ({
    supported: false,
    reason: "web-workers-unavailable",
    message: "unsupported in tests",
  }),
}));

const host = vi.hoisted(() => ({
  locale: "en" as "de" | "en",
  render: vi.fn<(props: EditorDiffSurfaceProps) => null>(() => null),
}));
vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useTranslate: (): I18nTranslate => translate.bind(null, host.locale),
}));
vi.mock("@oscharko-dev/keiko-editor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@oscharko-dev/keiko-editor")>()),
  KeikoDiffEditor: host.render,
}));

it.each([
  ["en", "Original", "Modified"],
  ["de", "Originalfassung", "Geänderte Fassung"],
] as const)("names both diff panes in %s", async (locale, original, modified) => {
  host.locale = locale;
  await loadLocaleMessages(locale);
  const model = buildWorkspaceReplacePatchModel(response({ files: [] }), {});
  render(createElement(EditorDiffSurface, { model, loadState: { status: "loading" } }));
  expect(host.render.mock.calls.at(-1)?.[0]).toMatchObject({ paneLabels: { original, modified } });
});

function source(relativePath: string, text: string): PatchPreviewSource {
  return {
    content: {
      relativePath,
      sizeBytes: new TextEncoder().encode(text).length,
      text,
      truncated: false,
    },
  };
}

function fileEdit(
  overrides: Partial<WorkspaceReplacePreviewFileEdit> & { readonly path: string },
): WorkspaceReplacePreviewFileEdit {
  return {
    baseContentHash: "a".repeat(64),
    edits: [],
    ...overrides,
  };
}

function response(
  overrides: Partial<WorkspaceReplacePreviewResponse> & {
    readonly files: readonly WorkspaceReplacePreviewFileEdit[];
  },
): WorkspaceReplacePreviewResponse {
  return {
    fileCount: overrides.files.length,
    editCount: overrides.files.reduce((count, file) => count + file.edits.length, 0),
    truncated: false,
    omittedFileCount: 0,
    searchTruncationReasons: [],
    ...overrides,
  };
}

describe("buildWorkspaceReplacePatchModel — range conversion", () => {
  it("converts a mid-file, multi-line/column 1-indexed edit range to the correct 0-indexed edit", () => {
    const original = "const x = 1;\n    parseConfig(cfg);\nconst y = 2;";
    const model = buildWorkspaceReplacePatchModel(
      response({
        files: [
          fileEdit({
            path: "src/app.ts",
            edits: [
              {
                range: { startLine: 2, startColumn: 5, endLine: 2, endColumn: 16 },
                originalText: "parseConfig",
                newText: "readConfig",
              },
            ],
          }),
        ],
      }),
      { "src/app.ts": source("src/app.ts", original) },
    );

    expect(model.files[0]?.original).toBe(original);
    expect(model.files[0]?.modified).toBe("const x = 1;\n    readConfig(cfg);\nconst y = 2;");
  });

  it("converts a match at the very start of a file's content (line 1, column 1)", () => {
    const original = "foo(bar);\nbaz();";
    const model = buildWorkspaceReplacePatchModel(
      response({
        files: [
          fileEdit({
            path: "src/start.ts",
            edits: [
              {
                range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 4 },
                originalText: "foo",
                newText: "qux",
              },
            ],
          }),
        ],
      }),
      { "src/start.ts": source("src/start.ts", original) },
    );

    expect(model.files[0]?.original).toBe(original);
    expect(model.files[0]?.modified).toBe("qux(bar);\nbaz();");
  });

  it("converts a match at the very end of a file's last line", () => {
    const original = "alpha\nbeta";
    const model = buildWorkspaceReplacePatchModel(
      response({
        files: [
          fileEdit({
            path: "src/end.ts",
            edits: [
              {
                range: { startLine: 2, startColumn: 1, endLine: 2, endColumn: 5 },
                originalText: "beta",
                newText: "gamma",
              },
            ],
          }),
        ],
      }),
      { "src/end.ts": source("src/end.ts", original) },
    );

    expect(model.files[0]?.original).toBe(original);
    expect(model.files[0]?.modified).toBe("alpha\ngamma");
  });
});

describe("buildWorkspaceReplacePatchModel — omitted file count merge", () => {
  it("folds the response's omittedFileCount into the model's omittedFileCount/totalFileCount/truncated", () => {
    const original = "const a = 1;";
    const model = buildWorkspaceReplacePatchModel(
      response({
        files: [
          fileEdit({
            path: "src/only.ts",
            edits: [
              {
                range: { startLine: 1, startColumn: 11, endLine: 1, endColumn: 12 },
                originalText: "1",
                newText: "2",
              },
            ],
          }),
        ],
        omittedFileCount: 2,
        searchTruncationReasons: [],
      }),
      { "src/only.ts": source("src/only.ts", original) },
    );

    expect(model.omittedFileCount).toBe(2);
    expect(model.totalFileCount).toBe(3);
    expect(model.truncated).toBe(true);
  });

  it("leaves omittedFileCount/truncated unaffected when the response omits no files", () => {
    const original = "const a = 1;";
    const model = buildWorkspaceReplacePatchModel(
      response({
        files: [fileEdit({ path: "src/only.ts", edits: [] })],
      }),
      { "src/only.ts": source("src/only.ts", original) },
    );

    expect(model.omittedFileCount).toBe(0);
    expect(model.totalFileCount).toBe(1);
    expect(model.truncated).toBe(false);
  });

  // #2906 round-3 review: response.truncated can be true even with omittedFileCount === 0 -- the
  // upstream search hit its own bound (e.g. "match-cap" mid-file) without this preview's own
  // maxFiles cap dropping a distinct file. Before this fix the model's `truncated` only looked at
  // omittedFileCount, so this exact response shape read as a complete preview and could be applied
  // without warning even though search did not scan every match.
  it("marks the model truncated when the response is search-truncated with zero omitted files", () => {
    const original = "const a = 1;";
    const model = buildWorkspaceReplacePatchModel(
      response({
        files: [fileEdit({ path: "src/only.ts", edits: [] })],
        truncated: true,
        omittedFileCount: 0,
        searchTruncationReasons: ["match-cap"],
      }),
      { "src/only.ts": source("src/only.ts", original) },
    );

    expect(model.omittedFileCount).toBe(0);
    expect(model.truncated).toBe(true);
  });
});

describe("resolveLoadState", () => {
  const readyHostState: KeikoEditorLoadState = { status: "ready" };

  it("reports the runtime's own error when the runtime is unsupported, regardless of host state", () => {
    const unsupportedRuntime: EditorRuntimeStatus = {
      supported: false,
      reason: "web-workers-unavailable",
      message: "This browser cannot run the Monaco diff editor.",
    };

    const state = resolveLoadState(unsupportedRuntime, false, readyHostState);

    expect(state).toEqual({
      status: "error",
      message: "This browser cannot run the Monaco diff editor.",
    });
  });

  it("reports loading when the runtime is supported but diff languages are not ready yet", () => {
    const supportedRuntime: EditorRuntimeStatus = { supported: true };

    const state = resolveLoadState(supportedRuntime, false, readyHostState);

    expect(state).toEqual({ status: "loading" });
  });

  it("defers to the host-provided load state once the runtime is supported and languages are ready", () => {
    const supportedRuntime: EditorRuntimeStatus = { supported: true };
    const hostError: KeikoEditorLoadState = { status: "error", message: "host-reported failure" };

    const state = resolveLoadState(supportedRuntime, true, hostError);

    expect(state).toBe(hostError);
  });
});

// F29: the notice is code-owned, because the activity log admits exactly this shape.
describe("diffLanguageLoadNotice", () => {
  it("names the language count and the error class, never the error's message", () => {
    expect(diffLanguageLoadNotice(2, new TypeError("/Users/alice/.env unreadable"))).toBe(
      "diff-language-load-failed (count=2, error=TypeError)",
    );
    expect(diffLanguageLoadNotice(1, "opaque")).toBe(
      "diff-language-load-failed (count=1, error=string)",
    );
  });
});
