import { render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { validateSkillDiscoveryResultV1 } from "@oscharko-dev/keiko-contracts/runtime/coding-skill-discovery";
import { WorkbenchSlotProvider } from "@/lib/workbench-slot";
import { ApprovedSkillsDisclosure } from "./CodingWorkbenchApprovedSkills";
import { CodingWorkbenchIssueIntake } from "./CodingWorkbenchIssueIntake";
import { McpServersView } from "./CodingWorkbenchMcpServers";
import { ResearchGrantChip } from "./CodingWorkbenchResearchGrant";
import { RunMemoriesView } from "./CodingWorkbenchRunMemories";

// #4681: several Coding Workbenches share one document. A fixed DOM id would make one Workbench's
// label or description name another Workbench's element, so every id is the Workbench's own.

function twoWorkbenches(content: () => ReactNode): readonly [HTMLElement, HTMLElement] {
  const workbench = (slot: number): ReactNode => (
    <WorkbenchSlotProvider slot={slot}>
      <section aria-label={`Workbench ${String(slot + 1)}`}>{content()}</section>
    </WorkbenchSlotProvider>
  );
  render(
    <>
      {workbench(0)}
      {workbench(1)}
    </>,
  );
  return [
    screen.getByRole("region", { name: "Workbench 1" }),
    screen.getByRole("region", { name: "Workbench 2" }),
  ];
}

function expectUniqueIds(): void {
  const ids = [...document.querySelectorAll("[id]")].map((element) => element.id);
  expect(ids.length).toBeGreaterThan(0);
  expect(new Set(ids).size).toBe(ids.length);
}

/** Each id reference inside a Workbench resolves to an element of that same Workbench. */
function expectReferencesStayInside(workbench: HTMLElement): void {
  const references = workbench.querySelectorAll("[aria-labelledby], [aria-describedby]");
  expect(references.length).toBeGreaterThan(0);
  for (const element of references) {
    const ids = [
      ...(element.getAttribute("aria-labelledby")?.split(" ") ?? []),
      ...(element.getAttribute("aria-describedby")?.split(" ") ?? []),
    ];
    for (const id of ids) expect(workbench.contains(document.getElementById(id))).toBe(true);
  }
}

function skills(): ReturnType<typeof validateSkillDiscoveryResultV1> {
  return validateSkillDiscoveryResultV1({
    schemaVersion: 1,
    catalogDigest: "a".repeat(64),
    skills: [
      {
        skillId: "skl_repo-structure-summary@1",
        version: "1",
        sourceDigest: "b".repeat(64),
        category: "repository-analysis",
        capabilities: ["keiko.workspace.read"],
        compatibility: { profile: "opencode", minVersion: 1, maxVersion: 1 },
        readiness: { state: "ready" },
      },
    ],
  });
}

describe("Coding Workbench DOM ids with several Workbenches open (#4681)", () => {
  it("labels each Workbench's approved skills by its own summary", () => {
    const listing = skills();
    if (!listing.ok) throw new Error("fixture is not a listing");
    const workbenches = twoWorkbenches(() => (
      <ApprovedSkillsDisclosure status="ready" skills={listing.value} retry={vi.fn()} />
    ));
    expectUniqueIds();
    for (const workbench of workbenches) expectReferencesStayInside(workbench);
  });

  it("labels each Workbench's MCP servers by its own summary", () => {
    const workbenches = twoWorkbenches(() => (
      <McpServersView
        mcp={{
          status: "ready",
          servers: [{ name: "docs", status: "connected", authorization: "none" }],
          authorization: undefined,
          authorize: vi.fn(),
          cancel: vi.fn(),
          retry: vi.fn(),
        }}
      />
    ));
    expectUniqueIds();
    for (const workbench of workbenches) expectReferencesStayInside(workbench);
  });

  it("names each Workbench's research grant by its own chip label", () => {
    const workbenches = twoWorkbenches(() => (
      <ResearchGrantChip
        grant={{
          grantId: "grant-1",
          domains: ["nodejs.org"],
          expiresAt: "2026-07-13T12:30:00.000Z",
        }}
        busy={false}
        onRevoke={vi.fn()}
      />
    ));
    expectUniqueIds();
    for (const workbench of workbenches) {
      expectReferencesStayInside(workbench);
      expect(
        within(workbench).getByRole("group", { name: "Internet · Research only" }),
      ).toBeVisible();
    }
  });

  it("gives each Workbench's issue failure its own alert id", () => {
    twoWorkbenches(() => (
      <CodingWorkbenchIssueIntake
        state={{ kind: "failed", failure: "read-transient-failure", correlationId: undefined }}
        repositoryPath="/repos/keiko-checkout"
        onCancel={vi.fn()}
        onRetry={vi.fn()}
      />
    ));
    expectUniqueIds();
  });

  it("labels each Workbench's used memories by its own summary", () => {
    const workbenches = twoWorkbenches(() => (
      <RunMemoriesView
        memories={[{ memoryId: "mem-1", bodyExcerpt: "Formats with Prettier.", via: "start" }]}
      />
    ));
    expectUniqueIds();
    for (const workbench of workbenches) expectReferencesStayInside(workbench);
  });
});
