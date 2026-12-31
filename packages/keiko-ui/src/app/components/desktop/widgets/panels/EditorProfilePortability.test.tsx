import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import type {
  EditorM11ProfileSummary,
  EditorM11SettingsSnapshot,
  WorkspaceProfileImportPreview,
} from "@oscharko-dev/keiko-contracts";
import {
  EDITOR_M7_SCHEMA_VERSION,
  EDITOR_M7_SETTING_REGISTRY,
} from "@oscharko-dev/keiko-contracts/runtime/editor-m7";
import {
  EDITOR_M11_DEFAULT_PROFILE_REF,
  resolveEditorM11Settings,
} from "@oscharko-dev/keiko-contracts/runtime/editor-m11-settings";
import { I18nProvider } from "@/lib/i18n";
import type { EditorSettingsView } from "../cards/useEditorSettings";
import { EditorProfilePortability } from "./EditorProfilePortability";

const api = vi.hoisted(() => ({
  apply: vi.fn(),
  export: vi.fn(),
  preview: vi.fn(),
}));

vi.mock("../../../../../lib/api", () => ({
  ApiError: class ApiError extends Error {
    readonly code = "INVALID_MANIFEST";
  },
  applyEditorProfileImport: api.apply,
  exportEditorProfile: api.export,
  previewEditorProfileImport: api.preview,
}));

const profileRef = "profile-focus" as EditorM11ProfileSummary["profileRef"];
const selected: EditorM11ProfileSummary = {
  profileRef,
  displayName: "Focus",
  revision: 1,
  settingCount: 1,
  builtIn: false,
};

const preview: WorkspaceProfileImportPreview = {
  kind: "ok",
  schemaVersion: 1,
  expectedRevision: 3,
  sourceDisplayName: "Focus",
  proposedDisplayName: "Focus (Imported)",
  collisionRenamed: true,
  previewDigest: "a".repeat(64),
  rows: [
    { settingId: "tabSize", disposition: "add", value: 4 },
    { settingId: "fontSize", disposition: "rejected", reasonCode: "VALUE_OUT_OF_BOUNDS" },
  ],
};

function view(): EditorSettingsView {
  const snapshot: EditorM11SettingsSnapshot = {
    schemaVersion: EDITOR_M7_SCHEMA_VERSION,
    storeState: "ready",
    userRevision: 0,
    workspaceRevision: 0,
    revision: 0,
    etag: '"edm7-0-0-test"',
    definitions: EDITOR_M7_SETTING_REGISTRY,
    settings: resolveEditorM11Settings({}),
    eventSequence: 0,
    profiles: {
      schemaVersion: 1,
      storeState: "ready",
      revision: 3,
      etag: '"edp-3"',
      activeProfileRef: EDITOR_M11_DEFAULT_PROFILE_REF,
      profiles: [selected],
    },
  };
  return {
    snapshot,
    applied: {
      fontSize: 13,
      tabSize: 2,
      insertSpaces: true,
      wordWrap: "off",
      renderWhitespace: "selection",
      minimap: false,
      formatOnSave: false,
      externalReload: "prompt",
      largeFileMode: "default",
      keybindingOverrides: [],
      modelRetentionCount: 32,
      modelRetentionBytes: 64 * 1024 * 1024,
    },
    loading: false,
    mutating: false,
    issue: undefined,
    announcement: "",
    refresh: vi.fn(),
    setValue: vi.fn(),
    reset: vi.fn(),
    createProfile: vi.fn(),
    renameProfile: vi.fn(),
    duplicateProfile: vi.fn(),
    deleteProfile: vi.fn(),
    switchProfile: vi.fn(),
    resetProfile: vi.fn(),
  };
}

describe("EditorProfilePortability", () => {
  it("exports the selected profile, reports redactions, and surfaces an export failure", async () => {
    api.export.mockResolvedValueOnce({
      kind: "ok",
      manifest: { profileRef },
      serializedManifest: JSON.stringify({ kind: "workspace-profile" }),
      redactions: [{ settingId: "fontSize", rejectedCount: 2 }],
    });
    const clicks: string[] = [];
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicks.push(this.download);
    });
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:mock"),
      revokeObjectURL: vi.fn(),
    });

    render(
      <I18nProvider>
        <EditorProfilePortability root="/repo" selected={selected} view={view()} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Export selected profile" }));
    expect(await screen.findByText(/profile exported/iu)).toBeInTheDocument();
    expect(clicks).toEqual([`keiko-${profileRef}.json`]);

    api.export.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "Export selected profile" }));
    await waitFor(() => {
      expect(screen.queryByText(/profile exported/iu)).toBeNull();
    });
    anchorClick.mockRestore();
    vi.unstubAllGlobals();
  });

  it("rejects an oversized import file before any network call", async () => {
    render(
      <I18nProvider>
        <EditorProfilePortability root="/repo" selected={selected} view={view()} />
      </I18nProvider>,
    );
    const big = new File(["x"], "big.json", { type: "application/json" });
    Object.defineProperty(big, "size", { value: 5 * 1024 * 1024 });
    fireEvent.change(screen.getByLabelText("Import profile file"), { target: { files: [big] } });
    await waitFor(() => {
      expect(api.preview).not.toHaveBeenCalled();
    });
  });

  it("surfaces a preview failure as an invalid-manifest issue", async () => {
    api.preview.mockRejectedValueOnce(new Error("bad json"));
    render(
      <I18nProvider>
        <EditorProfilePortability root="/repo" selected={selected} view={view()} />
      </I18nProvider>,
    );
    const manifest = "{broken";
    const file = new File([manifest], "broken.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: () => Promise.resolve(manifest) });
    fireEvent.change(screen.getByLabelText("Import profile file"), { target: { files: [file] } });
    await waitFor(() => expect(api.preview).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Apply import" })).toBeNull();
  });

  it.each([
    [{ settingId: "wordWrap", disposition: "add", value: "off" }, "Word wrap", "Off"],
    [{ settingId: "insertSpaces", disposition: "add", value: true }, "Insert spaces", "On"],
    [{ settingId: "insertSpaces", disposition: "add", value: false }, "Insert spaces", "Off"],
    [{ settingId: "tabSize", disposition: "add", value: 4 }, "Tab size", "4"],
    [
      { settingId: "watcherExclusions", disposition: "add", value: ["dist", "out"] },
      "Folders not watched",
      "dist, out",
    ],
    [{ settingId: "wordWrap", disposition: "add", value: "newMode" }, "Word wrap", "newMode"],
    [{ settingId: "tabSize", disposition: "add" }, "Tab size", "null"],
    [
      { settingId: "newSetting", disposition: "rejected", reasonCode: "UNKNOWN_SETTING" },
      "newSetting",
      "Keiko cannot use this setting here.",
    ],
    [
      { settingId: "tabSize", disposition: "rejected" },
      "Tab size",
      "Keiko cannot use this setting here.",
    ],
  ] as const)("shows an imported setting in words: %o", async (row, label, value) => {
    api.preview.mockResolvedValue({ ...preview, rows: [row] });
    render(
      <I18nProvider>
        <EditorProfilePortability root="/repo" selected={selected} view={view()} />
      </I18nProvider>,
    );
    const file = new File(["{}"], "focus.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: () => Promise.resolve("{}") });
    fireEvent.change(screen.getByLabelText("Import profile file"), { target: { files: [file] } });
    const heading = await screen.findByRole("rowheader", { name: label });
    expect(heading.closest("tr")?.lastElementChild).toHaveTextContent(value);
  });

  it("requires a server preview before applying a new profile", async () => {
    api.preview.mockResolvedValue(preview);
    api.apply.mockResolvedValue({ kind: "ok" });
    const currentView = view();
    const { container } = render(
      <I18nProvider>
        <EditorProfilePortability root="/repo" selected={selected} view={currentView} />
      </I18nProvider>,
    );
    const manifest = JSON.stringify({ kind: "workspace-profile", schemaVersion: 1 });
    const file = new File([manifest], "focus.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: () => Promise.resolve(manifest) });

    fireEvent.change(screen.getByLabelText("Import profile file"), { target: { files: [file] } });
    expect(await screen.findByText("New profile: Focus (Imported)")).toBeInTheDocument();
    expect(screen.getByText("The value is outside the allowed range.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply import" })).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Switch after import" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply import" }));

    await waitFor(() => expect(api.apply).toHaveBeenCalledOnce());
    expect(api.apply).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 3,
        manifest: { kind: "workspace-profile", schemaVersion: 1 },
        previewDigest: "a".repeat(64),
        root: "/repo",
        switchAfterImport: true,
      }),
      '"edp-3"',
      expect.any(String),
    );
    expect(currentView.refresh).toHaveBeenCalledOnce();
    expect(await axe(container)).toHaveNoViolations();
  });
});
