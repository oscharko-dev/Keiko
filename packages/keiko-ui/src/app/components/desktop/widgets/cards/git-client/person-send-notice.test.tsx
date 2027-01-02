// The words of every refusal (design-system/git-window.html#send leads): both catalogs say what the
// page says, each reason has a level and a next step this window can take.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GIT_PERSON_SEND_REFUSALS } from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import {
  gitPullRequestReadinessFor,
  gitPullRequestRecommendationFor,
} from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import { ConnectorWindowsProvider } from "../../../connector-windows-context";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import {
  knownRefusal,
  PersonSendNotice,
  pushRejectionReason,
  type PersonSendReason,
} from "./person-send-notice";

const PAGE = join("design-system", "git-window.html");

function designPage(): string {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const candidate = join(dir, PAGE);
    if (existsSync(candidate)) return plainText(readFileSync(candidate, "utf8"));
    if (dirname(dir) === dir) throw new Error(`${PAGE} not found above the working directory`);
  }
}

function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/gu, " ")
    .replace(/&amp;/gu, "&")
    .replace(/\s+/gu, " ");
}

const REASONS: readonly PersonSendReason[] = [
  ...GIT_PERSON_SEND_REFUSALS,
  "branch-differs",
  "server-unreachable",
  "transport-unusable",
  "sign-in-waiting",
  "no-answer",
  "push-refused",
  "pr-exists",
  "pr-refused",
  "server-busy",
  "keiko-busy",
  "not-created",
  "not-updated",
  "unconfirmed",
  "no-preview",
];
const PAGE_BRANCHES = ["main", "feature-x", "release/1"];
const PAGE_COUNTS = ["3", "2", "12"];

/** The text with the names and numbers the page shows it with. */
function asOnPage(text: string): readonly string[] {
  return PAGE_BRANCHES.flatMap((branch) =>
    PAGE_COUNTS.map((count) =>
      text
        .replace("{branch}", branch)
        .replace("{target}", "team-x")
        .replace("{number}", "7")
        .replace("{count}", count),
    ),
  );
}

describe("the words of a send", () => {
  it.each([
    ["en", OPTIONAL_WIDGET_EN_MESSAGES],
    ["de", OPTIONAL_WIDGET_DE_MESSAGES],
  ] as const)("the %s catalog says what the design system says", (_language, catalog) => {
    const page = designPage();
    const words = Object.entries(catalog).filter(([key]) =>
      /^gitClientWindow\.(?:send|confirm\.push|confirm\.pr)\./u.test(key),
    );
    expect(words.length).toBeGreaterThan(REASONS.length * 2);
    const missing = words.filter(
      ([, text]) => !asOnPage(text).some((shown) => page.includes(shown)),
    );
    expect(missing).toEqual([]);
  });
});

describe("the pull request readiness example", () => {
  it.each([
    ["en", OPTIONAL_WIDGET_EN_MESSAGES],
    ["de", OPTIONAL_WIDGET_DE_MESSAGES],
  ] as const)("pairs a failed check with the recommended action in %s", (_language, catalog) => {
    const readiness = gitPullRequestReadinessFor({
      headBranchName: "feature-x",
      baseBranchName: "main",
      headPublished: true,
      baseExists: true,
      checks: { total: 1, passing: 0, failing: 1, pending: 0, overallStatus: "failing" },
    });
    const recommended = gitPullRequestRecommendationFor(readiness, {
      riskClass: "protected-or-merge",
      riskSeverity: 3,
      policyOutcome: "allowed",
      isDraft: false,
    });
    const action = catalog["governedDelivery.ui.recommendation"].replace(
      "{value}",
      catalog[`governedDelivery.prRecommendation.${recommended}`],
    );
    const failed = catalog["governedDelivery.prBlocker.required-checks-failing"];
    const example = `${action}. ${failed}`;
    expect(designPage().includes(example), example).toBe(true);
  });
});

describe("PersonSendNotice", () => {
  it.each(
    REASONS.flatMap((reason) => [
      [reason, "push"] as const,
      [reason, "pr"] as const,
      [reason, "pr-update"] as const,
    ]),
  )("%s has words for a %s and shows no code", (reason, operation) => {
    render(<PersonSendNotice reason={reason} operation={operation} branch="topic" steps={{}} />);
    expect(document.body).not.toHaveTextContent(/gitClientWindow\.|\{branch\}/u);
    expect(document.body.textContent).not.toBe("");
    if (reason.includes("-")) expect(document.body).not.toHaveTextContent(reason);
  });

  it("offers a step only where this window can take it", () => {
    const { rerender } = render(
      <PersonSendNotice reason="protected-branch" operation="push" branch="main" steps={{}} />,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    const createBranch = vi.fn();
    rerender(
      <PersonSendNotice
        reason="protected-branch"
        operation="push"
        branch="main"
        steps={{ createBranch }}
      />,
    );
    screen.getByRole("button", { name: "Create a branch" }).click();
    expect(createBranch).toHaveBeenCalledWith(screen.getByRole("button"));
  });

  it("offers another branch for a push the rules refuse, never for a pull request", () => {
    const steps = { createBranch: vi.fn() };
    const { rerender } = render(
      <PersonSendNotice reason="not-allowed" operation="push" branch="x" steps={steps} />,
    );
    expect(screen.getByRole("button", { name: "Create a branch" })).toBeInTheDocument();
    rerender(<PersonSendNotice reason="not-allowed" operation="pr" branch="x" steps={steps} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it.each([
    ["push", 1],
    ["pr", 0],
    ["pr-update", 0],
  ] as const)("offers the fetch after a missing answer only for a push: %s", (operation, count) => {
    const steps = { fetch: vi.fn() };
    render(<PersonSendNotice reason="no-answer" operation={operation} branch="x" steps={steps} />);
    expect(screen.queryAllByRole("button")).toHaveLength(count);
  });

  it("opens the Knowledge Pods hub for a missing GitHub connection", () => {
    const managePods = vi.fn();
    render(
      <ConnectorWindowsProvider value={{ managePods, manageServers: vi.fn() }}>
        <PersonSendNotice reason="github-not-connected" operation="push" branch="x" steps={{}} />
      </ConnectorWindowsProvider>,
    );
    screen.getByRole("button", { name: "Open Knowledge Pods" }).click();
    expect(managePods).toHaveBeenCalledWith(true);
  });

  it("maps only the rejections that have a next step, and never drops an unknown refusal", () => {
    expect(pushRejectionReason("protected-ref")).toBe("push-refused");
    expect(pushRejectionReason("fetch-first")).toBe("server-ahead");
    expect(pushRejectionReason("destination-changed")).toBe("changed");
    expect(pushRejectionReason("no-answer")).toBe("no-answer");
    expect(pushRejectionReason("remote-unavailable")).toBe("server-unreachable");
    expect(pushRejectionReason("transport-unavailable")).toBe("transport-unusable");
    expect(pushRejectionReason("sign-in-waiting")).toBe("sign-in-waiting");
    expect(pushRejectionReason("auth-failed")).toBeUndefined();
    expect(pushRejectionReason(undefined)).toBeUndefined();
    expect(knownRefusal("checkout-busy")).toBe("checkout-busy");
    expect(knownRefusal("something-new")).toBe("not-allowed");
  });
});
