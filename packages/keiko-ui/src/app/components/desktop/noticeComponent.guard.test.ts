import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// design-system/messages.html: a message in Chat or Coding Workbench is one of the shared pieces
// (InlineMessage, Banner, ErrorNotice), never markup of its own. An element of its own that
// announces itself as an alert, assertively, or as an <output> is such markup. These are the ones
// that existed when the rule was written; a number here only goes down. The check reads literal
// attributes: it catches the usual way of writing a message, not every possible one.
const HAND_MADE: Readonly<Record<string, number>> = {
  "ChatContextMeter.tsx": 1,
  "ChatDraftStatus.tsx": 1,
  "ChatProcessingPipeline.tsx": 1,
  "ChatWindow.tsx": 11,
  "widgets/coding-workbench/CodingHistoryPanel.tsx": 6,
  "widgets/coding-workbench/CodingRunContextNotice.tsx": 2,
  "widgets/coding-workbench/CodingTaskForkNotice.tsx": 2,
  "widgets/coding-workbench/CodingTaskSessionBar.tsx": 8,
  "widgets/coding-workbench/CodingWorkbenchChanges.tsx": 2,
  "widgets/coding-workbench/CodingWorkbenchCiReadiness.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchCommitResult.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchComposerMenu.tsx": 2,
  "widgets/coding-workbench/CodingWorkbenchDraftDelivery.tsx": 2,
  "widgets/coding-workbench/CodingWorkbenchFileReferences.tsx": 2,
  "widgets/coding-workbench/CodingWorkbenchInbox.tsx": 2,
  "widgets/coding-workbench/CodingWorkbenchInboxPanel.tsx": 2,
  "widgets/coding-workbench/CodingWorkbenchIssueIntake.tsx": 3,
  "widgets/coding-workbench/CodingWorkbenchJiraIssueHint.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchJourneyOutcome.tsx": 6,
  "widgets/coding-workbench/CodingWorkbenchLocationNotices.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchMcpServers.tsx": 2,
  "widgets/coding-workbench/CodingWorkbenchModelActivation.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchQuestions.tsx": 2,
  "widgets/coding-workbench/CodingWorkbenchRepositoryRemove.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchRepositorySelector.tsx": 5,
  "widgets/coding-workbench/CodingWorkbenchRevert.tsx": 2,
  // The wait of a retry, moved here with the recovery notice from CodingWorkbenchWindow.tsx.
  "widgets/coding-workbench/CodingWorkbenchRunNote.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchSchedules.tsx": 3,
  "widgets/coding-workbench/CodingWorkbenchSetup.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchTimeline.tsx": 2,
  "widgets/coding-workbench/CodingWorkbenchToolCheck.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchTranscriptFind.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchTrustAffordance.tsx": 1,
  "widgets/coding-workbench/CodingWorkbenchWindow.tsx": 9,
  "widgets/coding-workbench/_JourneyDetails.tsx": 1,
};

const DESKTOP = __dirname;

function surfaceFiles(): readonly string[] {
  const chat = readdirSync(DESKTOP).filter((name) =>
    /^(?:Chat|BrowserSessionWait).*\.tsx$/u.test(name),
  );
  const workbench = readdirSync(join(DESKTOP, "widgets", "coding-workbench"), { recursive: true })
    .map((name) => join("widgets", "coding-workbench", String(name)))
    .filter((name) => name.endsWith(".tsx"));
  return [...chat, ...workbench].filter((name) => !name.includes(".test."));
}

const ANNOUNCES: Readonly<Record<string, RegExp>> = {
  role: /["']alert["']/u,
  "aria-live": /["']assertive["']/u,
};

function isAlertAttribute(attribute: ts.JsxAttributeLike): boolean {
  if (!ts.isJsxAttribute(attribute)) return false;
  const value = attribute.initializer;
  return value !== undefined && ANNOUNCES[attribute.name.getText()]?.test(value.getText()) === true;
}

function isHandMadeAlert(node: ts.Node): boolean {
  if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return false;
  const tag = node.tagName.getText();
  if (tag === "output") return true;
  return /^[a-z]/u.test(tag) && node.attributes.properties.some(isAlertAttribute);
}

function countHandMade(source: string): number {
  const file = ts.createSourceFile("surface.tsx", source, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (isHandMadeAlert(node)) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
}

describe("messages in Chat and Coding Workbench use the shared components", () => {
  it("adds no alert markup of its own", () => {
    const over = surfaceFiles()
      .map((name) => [name, countHandMade(readFileSync(join(DESKTOP, name), "utf8"))] as const)
      .filter(([name, count]) => count > (HAND_MADE[name] ?? 0));

    expect(over).toEqual([]);
  });

  it("recognises markup of its own and lets the shared component pass", () => {
    expect(countHandMade('const a = <div className="x" role="alert">no</div>;')).toBe(1);
    expect(countHandMade('const a = <span role={failed ? "alert" : "status"} />;')).toBe(1);
    expect(countHandMade("const a = <output>waiting</output>;")).toBe(1);
    expect(countHandMade('const a = <div aria-live="assertive">no</div>;')).toBe(1);
    expect(countHandMade('const a = <InlineMessage role="alert" title="t" icon={i} />;')).toBe(0);
    expect(countHandMade('const a = <p role="status">quiet</p>;')).toBe(0);
  });
});
