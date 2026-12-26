import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  fetchStartupUpdatePreflight,
  fetchUpdateRemediationStatus,
  fetchUpdateSessionStatus,
} from "@/lib/api";
import type { UpdatePreflightReport } from "@/lib/types";
import { UpdateWindow } from "./UpdateWindow";

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  fetchStartupUpdatePreflight: vi.fn(),
  fetchUpdateRemediationStatus: vi.fn(),
  fetchUpdateSessionStatus: vi.fn(),
}));

const REPORT: UpdatePreflightReport = {
  schemaVersion: 1,
  checkedAt: "2026-12-26T00:00:00.000Z",
  currentVersion: "1.10.0",
  targetVersion: "1.10.0",
  status: "current",
  availabilityState: "current",
  updateAvailable: false,
  severity: "none",
  registryStatus: "ok",
  releaseMetadataStatus: "fallback",
  userActionRequired: false,
  affectedStateStores: [],
  blockers: [],
  manualUpdateRequired: false,
  oneClickEligible: false,
  warnings: [],
  patchNotes: {
    collapsed: true,
    summary: "Release notes",
    bullets: ["An update"],
    details: [],
    truncated: true,
  },
};

function showReleaseNotes(report: UpdatePreflightReport): void {
  vi.mocked(fetchStartupUpdatePreflight).mockResolvedValue(report);
  vi.mocked(fetchUpdateSessionStatus).mockResolvedValue({
    schemaVersion: "1",
    installMode: { schemaVersion: "1", status: "unsupported", packageName: "@oscharko-dev/keiko" },
    policy: { enabled: true, source: "default" },
  });
  vi.mocked(fetchUpdateRemediationStatus).mockResolvedValue({
    schemaVersion: 1,
    checkedAt: report.checkedAt,
    overallStatus: "not-required",
    updateCanComplete: true,
    warnings: [],
    actions: [],
    affectedFeatures: [],
  });
  render(<UpdateWindow />);
}

const RELEASE = {
  source: "github-release",
  tag: "v1.10.0",
  title: "Keiko 1.10.0",
  summary: "Release notes",
  notes: ["An update"],
} as const;

describe("patch note groups", () => {
  it("shows the entries outside a section in their own group", async () => {
    showReleaseNotes({
      ...REPORT,
      releaseMetadataStatus: "live",
      release: {
        ...RELEASE,
        notes: ["A preface entry", "A sectioned entry"],
        noteSections: [{ title: "Fixed", bullets: ["A sectioned entry"] }],
      },
      patchNotes: {
        collapsed: true,
        summary: "Release notes",
        bullets: ["A preface entry", "A sectioned entry"],
        details: [],
      },
    });
    fireEvent.click(await screen.findByText("Patch notes"));
    fireEvent.click(screen.getByRole("button", { name: /Other changes/u }));
    expect(screen.getByText("A preface entry")).toBeVisible();
    expect(screen.getByText("A preface entry").closest("ul")).toHaveAttribute("lang", "en");
  });

  it("offers no version link for a target version that is no product version", async () => {
    showReleaseNotes({
      ...REPORT,
      releaseMetadataStatus: "live",
      targetVersion: "not-a-version",
      release: { ...RELEASE, notesTruncated: true },
    });
    fireEvent.click(await screen.findByText("Patch notes"));
    expect(screen.queryByRole("link", { name: "Open full release notes" })).toBeNull();
  });
});

describe("overflow in update release notes", () => {
  it("offers release history when the omitted changes can include earlier versions", async () => {
    showReleaseNotes(REPORT);
    fireEvent.click(await screen.findByText("Patch notes"));
    expect(screen.getByText("The in-app list shows only part of the changes.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open release history" })).toHaveAttribute(
      "href",
      "https://github.com/oscharko-dev/Keiko/releases",
    );
  });

  it("links to the version page when more of the published release is available there", async () => {
    showReleaseNotes({
      ...REPORT,
      releaseMetadataStatus: "live",
      release: {
        source: "github-release",
        tag: "v1.10.0",
        title: "Keiko 1.10.0",
        summary: "Release notes",
        notes: ["An update"],
        notesTruncated: true,
      },
    });
    fireEvent.click(await screen.findByText("Patch notes"));
    expect(screen.getByRole("link", { name: "Open full release notes" })).toHaveAttribute(
      "href",
      "https://github.com/oscharko-dev/Keiko/releases/tag/v1.10.0",
    );
  });
});
