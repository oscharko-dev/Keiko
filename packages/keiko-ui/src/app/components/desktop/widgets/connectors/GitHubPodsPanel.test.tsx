import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type {
  GitHubConnectionView,
  GitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { listGitHubConnections } from "@/lib/github-connectors-api";
import { createGitHubPod, listGitHubPods, listGitHubRepositories } from "@/lib/github-pods-api";
import { GitHubPodsPanel } from "./GitHubPodsPanel";

vi.mock("@/lib/github-connectors-api", () => ({ listGitHubConnections: vi.fn() }));
vi.mock("@/lib/github-pods-api", async (original) => ({
  ...(await original<typeof import("@/lib/github-pods-api")>()),
  createGitHubPod: vi.fn(),
  listGitHubPods: vi.fn(),
  listGitHubRepositories: vi.fn(),
}));

const CONNECTION = {
  id: "github:ce709380-30d3-4f4a-9c44-507157a34269",
  generation: 1,
  baseUrl: "https://github.com",
  deployment: "github-com",
  accountLogin: "synthetic-github",
  permissions: { state: "not-yet-verified" },
  verifiedAt: 1,
} satisfies GitHubConnectionView;
const ONE: GitHubRepositoryIdentity = { id: 1, owner: "org", name: "one" };
const TWO: GitHubRepositoryIdentity = { id: 2, owner: "org", name: "two" };

describe("GitHub Pods hub", () => {
  it("keeps the typed name when choosing a connection and submits the selected paged scope", async () => {
    vi.mocked(listGitHubPods).mockResolvedValue([]);
    vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [CONNECTION] });
    vi.mocked(listGitHubRepositories)
      .mockResolvedValueOnce({ status: "listed", repositories: [ONE], nextPage: 2 })
      .mockResolvedValueOnce({ status: "listed", repositories: [TWO] });
    vi.mocked(createGitHubPod).mockResolvedValue({
      status: "failed",
      reason: "repository-unavailable",
    });
    const user = userEvent.setup();
    render(<GitHubPodsPanel />);
    await user.click(screen.getByRole("button", { name: "Create GitHub Pod" }));
    const form = await screen.findByRole("form", { name: "Create GitHub Pod" });
    const edit = within(form);
    await user.type(edit.getByLabelText("Name"), "Release review");
    await user.selectOptions(edit.getByLabelText("GitHub connection"), CONNECTION.id);
    expect(edit.getByLabelText("Name")).toHaveValue("Release review");
    await user.click(await edit.findByRole("checkbox", { name: "org/one" }));
    await user.click(edit.getByRole("button", { name: "Load more repositories" }));
    await user.click(await edit.findByRole("checkbox", { name: "org/two" }));
    await user.selectOptions(edit.getByLabelText("Default repository"), String(TWO.id));
    await user.selectOptions(edit.getByLabelText("Review template source"), String(ONE.id));
    await user.click(edit.getByRole("button", { name: "Save GitHub Pod" }));
    expect(createGitHubPod).toHaveBeenCalledExactlyOnceWith({
      displayName: "Release review",
      connection: { id: CONNECTION.id, generation: 1 },
      repositories: [ONE, TWO],
      defaultRepositoryId: TWO.id,
      templateSource: { kind: "organization-repository", repositoryId: ONE.id },
    });
    expect(await edit.findByRole("alert")).toBeVisible();
  });
});
