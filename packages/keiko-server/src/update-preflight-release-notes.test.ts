import { readFileSync } from "node:fs";
import type {
  UpdatePreflightImpactSummary,
  UpdatePreflightReleaseSummary,
  UpdatePreflightReport,
} from "@oscharko-dev/keiko-contracts";
import { describe, expect, it } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { checkProperty } from "../../../tests/support/property-testing.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { buildRedactor, createInMemoryUiStore, createRunRegistry } from "./index.js";
import type { UiHandlerDeps } from "./deps.js";
import { fallbackReleaseFromImpact, validateGitHubRelease } from "./update-preflight-registry.js";
import { recordReleaseNotesProjection } from "./update-preflight-activity.js";
import { reportBase, updateAvailableReportFromOutcomes } from "./update-preflight-report.js";
import { runUpdatePreflight } from "./update-preflight.js";

const TARGET = "1.10.0";
const CORRELATION = "release-note-projection";
const RELEASE_NOTES = new URL("../../../CHANGELOG.md", import.meta.url);

async function preflight(body: string): Promise<{
  readonly report: UpdatePreflightReport;
  readonly activity: ReturnType<typeof createBufferedServerLogSink>;
}> {
  const activity = createBufferedServerLogSink();
  const store = createInMemoryUiStore();
  const deps: UiHandlerDeps = {
    config: undefined,
    configPresent: false,
    env: {},
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    activityLog: activity,
    gatewayReadinessFetch: (request) =>
      Promise.resolve(
        Response.json(
          typeof request === "string" && request.startsWith("https://api.github.com/")
            ? { tag_name: `v${TARGET}`, body }
            : { latest: TARGET },
        ),
      ),
  };
  try {
    const report = await runUpdatePreflight(
      deps,
      {
        currentVersion: TARGET,
        installMode: () => ({
          schemaVersion: "1",
          status: "unsupported",
          packageName: "@oscharko-dev/keiko",
        }),
      },
      CORRELATION,
    );
    return { report, activity };
  } finally {
    store.close();
  }
}

function publishedChangeList(): string {
  const changelog = readFileSync(RELEASE_NOTES, "utf8");
  const heading = `## ${TARGET}\n`;
  const start = changelog.indexOf(heading);
  const end = changelog.indexOf("\n## ", start + heading.length);
  return changelog.slice(start + heading.length, end);
}

describe("update release notes", () => {
  it("carries every section and change from the 1.10.0 release through preflight", async () => {
    const body = publishedChangeList();
    const counts = [...body.matchAll(/^### (.+)$/gmu)].map(([, heading]) => heading);
    const entries = body.split("\n").filter((line) => line.startsWith("- "));
    const { report, activity } = await preflight(body);

    const sections = report.patchNotes?.sections ?? [];
    expect(sections.map(({ title }) => title)).toEqual(counts);
    expect(sections.flatMap(({ bullets }) => bullets)).toEqual(
      entries.map((line) => line.slice(2)),
    );
    expect(report.release?.notes).toHaveLength(entries.length);
    expect(report.release?.notesTruncated).toBeUndefined();
    const event = activity.events.find(({ op }) => op === "update.release-notes.projected");
    if (event === undefined) throw new Error("Missing release-notes projection evidence");
    const persisted = expectActivityLogProof(
      "update.release-notes.projected.body-free",
      formatActivityLogProofLine(event),
    );
    expect(persisted).toMatchObject({
      correlationId: CORRELATION,
      noteCount: entries.length,
      sectionCount: counts.length,
      truncated: false,
    });
    expect(JSON.stringify(persisted)).not.toContain(entries[0]);
  });

  it("keeps a repeated preface bullet in its named section", async () => {
    await checkProperty({
      name: "release notes prefer a repeated bullet's named section",
      generate: (random) => ({
        marker: random.pick(["*", "-"]),
        spacing: " ".repeat(random.integer(1, 5)),
        separator: random.pick(["\n", "\r\n"]),
        preface: random.pick(["Initial check", "INITIAL CHECK", "initial check"]),
      }),
      property: ({ marker, spacing, separator, preface }) => {
        const body = [
          `${marker}${spacing}${preface}`,
          "### Before you update",
          "- Initial check",
        ].join(separator);
        const release = validateGitHubRelease({ tag_name: `v${TARGET}`, body }, TARGET);
        expect(release?.noteSections).toEqual([
          { title: "Before you update", bullets: ["Initial check"] },
        ]);
      },
    });
  });

  it.each(["bullets", "paragraphs"] as const)(
    "reports when a long release exceeds its display limit (%s)",
    async (kind) => {
      const body = Array.from({ length: 513 }, (_, index) =>
        kind === "bullets" ? `- Change ${String(index + 1)}` : `Change ${String(index + 1)}`,
      ).join(kind === "bullets" ? "\n" : "\n\n");
      const { report, activity } = await preflight(body);

      expect(report.release?.notes).toHaveLength(512);
      expect(report.release?.notesTruncated).toBe(true);
      expect(report.patchNotes?.bullets.at(-1)).toBe("Change 512");
      const projected = activity.events.find(({ op }) => op === "update.release-notes.projected");
      expect(projected?.correlationId).toBe(CORRELATION);
      expect(projected?.extra).toMatchObject({ noteCount: 512, sectionCount: 0, truncated: true });
    },
  );
});

function fallbackReport(
  targetNotes: readonly string[],
  cumulativeNotes: readonly string[],
): UpdatePreflightReport {
  const impact: UpdatePreflightImpactSummary = {
    affectedStateStores: [],
    userActionRequired: false,
    remediations: [],
    stateImpact: [],
    releaseNoteBullets: cumulativeNotes,
    entries: [
      {
        packageVersion: TARGET,
        releaseTag: `v${TARGET}`,
        releaseNoteBullets: targetNotes,
        summary: "Release catalog summary",
        remediation: "no-action-required",
        userActionRequired: false,
        stateImpact: [],
      },
    ],
  };
  return updateAvailableReportFromOutcomes(
    reportBase("1.9.1", "2026-12-26T00:00:00.000Z"),
    TARGET,
    { status: "ok" },
    { status: "unavailable" },
    fallbackReleaseFromImpact(TARGET, impact),
    { targetReviewed: true, severity: "normal", blockers: [], impact },
  );
}

describe("release-note truncation flags", () => {
  const impactWith = (entries: number): UpdatePreflightImpactSummary => ({
    affectedStateStores: [],
    userActionRequired: false,
    remediations: [],
    stateImpact: [],
    releaseNoteBullets: [],
    entries: Array.from({ length: entries }, (_, index) => ({
      packageVersion: `1.0.${String(index)}`,
      releaseTag: `v1.0.${String(index)}`,
      releaseNoteBullets: [],
      summary: "Release catalog summary",
      remediation: "no-action-required",
      userActionRequired: false,
      stateImpact: [],
    })),
  });
  const release = {
    source: "github-release",
    tag: `v${TARGET}`,
    title: `Keiko ${TARGET}`,
    summary: "Summary",
    notes: ["A change"],
  } as const;
  const report = (
    summary: UpdatePreflightReleaseSummary,
    impact?: UpdatePreflightImpactSummary,
  ): UpdatePreflightReport =>
    updateAvailableReportFromOutcomes(
      reportBase("1.9.1", "2026-12-26T00:00:00.000Z"),
      TARGET,
      { status: "ok" },
      { status: "unavailable" },
      summary,
      { targetReviewed: true, severity: "normal", blockers: [], ...(impact ? { impact } : {}) },
    );

  it("bounds the catalog entry details and says so", () => {
    const patch = report(release, impactWith(513)).patchNotes;

    expect(patch?.details).toHaveLength(512);
    expect(patch?.truncated).toBe(true);
  });

  it("reports a summary too long to show", () => {
    const patch = report({ ...release, summary: "é".repeat(128_001) }).patchNotes;

    expect(patch?.truncated).toBe(true);
  });

  it("does not flag a long flat list while every section is shown", () => {
    const notes = Array.from({ length: 513 }, (_, index) => `Change ${String(index + 1)}`);
    const patch = report({
      ...release,
      notes,
      noteSections: [{ title: "Fixed", bullets: ["Change 1"] }],
    }).patchNotes;

    expect(patch?.bullets).toHaveLength(512);
    expect(patch?.truncated).toBeUndefined();
  });
});

describe("release-note projection line", () => {
  const patchNotes = { collapsed: true, summary: "s", bullets: [], details: [] } as const;

  it("names the bundled catalog as the source", () => {
    const sink = createBufferedServerLogSink();

    recordReleaseNotesProjection(
      sink,
      {
        release: {
          source: "bundled-catalog",
          tag: `v${TARGET}`,
          title: `Keiko ${TARGET}`,
          summary: "s",
          notes: ["A change"],
        },
        patchNotes,
      },
      CORRELATION,
    );

    expect(sink.events.map(({ extra }) => extra)).toEqual([
      expect.objectContaining({ source: "bundled-catalog", noteCount: 1 }),
    ]);
  });

  it("writes no line without a release", () => {
    const sink = createBufferedServerLogSink();

    recordReleaseNotesProjection(sink, { patchNotes }, CORRELATION);

    expect(sink.events).toEqual([]);
  });
});

describe("catalog fallback release notes", () => {
  it("bounds both the target and the cumulative display", () => {
    const older = Array.from({ length: 510 }, (_, index) => `Earlier change ${String(index + 1)}`);
    const cumulative = fallbackReport(
      ["First target change", "Second target change", "Third target change"],
      older,
    );
    expect(cumulative.patchNotes?.bullets).toHaveLength(512);
    expect(cumulative.patchNotes?.bullets.at(-1)).toBe("Earlier change 509");
    expect(cumulative.patchNotes?.truncated).toBe(true);
    const target = fallbackReport([...older, "A", "B", "C"], []);
    expect(target.release?.notes).toHaveLength(512);
    expect(target.patchNotes?.truncated).toBe(true);
  });

  it("bounds the size of one large catalog entry", () => {
    const report = fallbackReport(["Change", "é".repeat(128_000)], ["Older change"]);
    expect(report.release?.notes).toHaveLength(1);
    expect(report.release?.notes[0]).toBe("Change");
    expect(report.patchNotes?.truncated).toBe(true);
  });
});
