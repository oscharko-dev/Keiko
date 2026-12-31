import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type {
  GitHubPodView,
  GitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { I18nProvider } from "@/lib/i18n";
import { ConnectorMessage } from "./ConnectorMessage";
import { GitHubPodCard } from "./GitHubPodCard";

const ONE: GitHubRepositoryIdentity = { id: 1, owner: "org", name: "one" };
const TWO: GitHubRepositoryIdentity = { id: 2, owner: "org", name: "two" };
const PERMISSIONS = {
  metadata: "verified-read",
  pull_requests: "verified-read",
  contents: "not-yet-verified",
  checks: "not-yet-verified",
  statuses: "not-yet-verified",
  pullRequestWrite: "not-yet-verified",
} as const;
const POD: GitHubPodView = {
  id: "ce709380-30d3-4f4a-9c44-507157a34269",
  generation: 1,
  revision: 3,
  displayName: "Alpha",
  connection: { id: "github:ce709380-30d3-4f4a-9c44-507157a34269", generation: 1 },
  connectionCurrent: true,
  repositories: [ONE, TWO].map((repo) => ({ ...repo, permissions: PERMISSIONS })),
  defaultRepositoryId: ONE.id,
  templateSource: { kind: "repository" },
};

it("names the affected Pod on a missing connection notice even beside a second Pod", () => {
  render(
    <I18nProvider>
      <ul>
        {[POD, { ...POD, id: "other", displayName: "Beta" }].map((pod) => (
          <GitHubPodCard
            key={pod.id}
            pod={pod}
            connection={undefined}
            connectionsKnown
            onEdit={vi.fn()}
          />
        ))}
      </ul>
    </I18nProvider>,
  );
  const messages = screen.getAllByRole("region").filter((region) => region.dataset.tone === "warn");
  expect(messages).toHaveLength(2);
  expect(messages[0]).toHaveAccessibleName(/^Alpha: .+/u);
  expect(messages[1]).toHaveAccessibleName(/^Beta: .+/u);
});

it.each([
  ["at once", { urgent: true }, "alert"],
  ["politely", { announce: true }, "status"],
] as const)("announces a Pod's message %s with the Pod's name", (_how, spoken, role) => {
  render(
    <ConnectorMessage tone="warn" subject="Alpha" {...spoken}>
      The token was replaced in part.
    </ConnectorMessage>,
  );
  expect(screen.getByRole(role)).toHaveTextContent("Alpha: The token was replaced in part.");
});

it("shows a quiet message without the Pod's name in its words", () => {
  render(
    <ConnectorMessage tone="hint" subject="Alpha">
      No connection yet.
    </ConnectorMessage>,
  );
  expect(screen.getByRole("region", { name: "Alpha: No connection yet." })).toHaveTextContent(
    /^No connection yet\.$/u,
  );
});
