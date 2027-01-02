import { render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";
import type { CodingWorkbenchNativeActionReview as NativeActionReview } from "@oscharko-dev/keiko-contracts";

import { translateCodingWorkbench, type CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import {
  CodingWorkbenchNativeActionReview,
  nativeActionLabel,
  nativeActionTitle,
  nativePermissionLabel,
} from "./CodingWorkbenchNativeActionReview";
import styles from "./CodingWorkbenchWindow.module.css";

const en: CodingWorkbenchTranslate = (key, values) => translateCodingWorkbench("en", key, values);
const de: CodingWorkbenchTranslate = (key, values) => translateCodingWorkbench("de", key, values);

function review(action: NativeActionReview, t: CodingWorkbenchTranslate = en): ReactElement {
  return <CodingWorkbenchNativeActionReview action={action} t={t} />;
}

describe("CodingWorkbenchNativeActionReview", () => {
  // #4359 F27: the relayed Jira write read "Native action | jira_jira_create | *". It now reads as
  // Chat's approval of the same write does, from the call and the names the run's reads gave.
  describe("a Jira write of the run's Pod", () => {
    const action: NativeActionReview = {
      permission: "jira_jira_create",
      resources: ["*"],
      jira: {
        tool: "jira.create",
        input: {
          projectId: "10002",
          issueTypeId: "10003",
          fields: { summary: "Workbench-Freigabe Probe 4359", description: "Details" },
        },
        names: {
          projects: [["10002", "Anforderungen (REQ)"]],
          issueTypes: [["10003", "Task"]],
          fields: [],
        },
      },
    };

    it("shows a proposed field choice before any explicit metadata read", async () => {
      await loadOptionalWidgetMessages("en");
      const jira = action.jira;
      if (!jira) throw new Error("Missing test approval");
      const { container } = render(
        review({
          ...action,
          jira: {
            ...jira,
            input: {
              ...jira.input,
              fields: { summary: "Selected team", customfield_5: { id: "502" } },
            },
            names: { ...jira.names, choices: [["customfield_5", "502", "Logistics"]] },
          },
        }),
      );
      expect(container).toHaveTextContent("Logistics");
    });

    it("names the operation, the project by name and key, the issue type and the summary", async () => {
      await loadOptionalWidgetMessages("en");
      render(review(action));

      expect(screen.getByText("Create Jira issue")).toBeInTheDocument();
      expect(screen.getByText("Anforderungen (REQ)")).toBeInTheDocument();
      expect(screen.getByText("Task")).toBeInTheDocument();
      expect(screen.getByText("Workbench-Freigabe Probe 4359")).toBeInTheDocument();
      expect(screen.getByText("Makes exactly this change in Jira, once.")).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("jira_jira_create");
      expect(document.body.textContent).not.toContain("Native action");
      expect(nativeActionTitle(action, en)).toBe("Jira change");
    });

    it("puts the project, the issue type and the summary before a long description", async () => {
      await loadOptionalWidgetMessages("en");
      const { container } = render(
        review({
          ...action,
          jira: {
            ...action.jira!,
            input: {
              fields: { description: "A very long description", summary: "Probe" },
              issueTypeId: "10003",
              projectId: "10002",
            },
          },
        }),
      );
      const text = container.textContent ?? "";
      const order = ["Anforderungen (REQ)", "Task", "Probe", "A very long description"].map(
        (fact) => text.indexOf(fact),
      );
      expect(order.every((position) => position >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    });

    it("keeps the ordinary title for every other native action", () => {
      expect(nativeActionTitle({ permission: "shell", resources: ["npm test"] }, en)).toBe(
        nativePermissionLabel("shell", en),
      );
    });
  });

  // #4612: the Workbench card for a GitHub review read "Native action" while Chat asks "Publish
  // this review?". A review, a reply and a thread resolution of the run's GitHub Pod are named as
  // Chat names them, in both languages; any other action keeps its permission's title.
  describe("a GitHub write of the run's Pod", () => {
    const githubReview = {
      repository: "fixture/project",
      repositoryId: 7,
      number: 33,
      head: "a".repeat(40),
      digest: "b".repeat(64),
      event: "COMMENT",
      body: "Synthetic review",
      comments: [],
    } as const;
    const replyTo = { id: 9, author: "reviewer", path: "src/a.ts", line: 3, excerpt: "Why?" };
    const permission = "keiko-github_github_submit_review";
    const githubThread = { repository: "fixture/project", number: 33, threadId: "PRRT_fixture" };
    const threadResources = ["github.resolve-thread", "fixture/project#33", "PRRT_fixture"];

    it.each([
      [
        "a review",
        { permission, resources: ["*"], githubReview },
        "Publish this review?",
        "Review veröffentlichen?",
      ],
      [
        "a reply",
        { permission, resources: ["*"], githubReview: { ...githubReview, replyTo } },
        "Publish this reply?",
        "Antwort veröffentlichen?",
      ],
      [
        "a thread resolution",
        { permission, resources: threadResources, githubThread },
        "Resolve review thread",
        "Review-Diskussion erledigen",
      ],
    ] as const)("names %s as Chat does", (_label, action, english, german) => {
      expect(nativeActionTitle(action, en)).toBe(english);
      expect(nativeActionTitle(action, de)).toBe(german);
      expect(nativeActionTitle(action, en)).not.toBe(nativePermissionLabel(permission, en));
    });

    it("keeps the permission's title for a GitHub tool Keiko did not preview", () => {
      expect(nativeActionTitle({ permission, resources: ["*"] }, en)).toBe("Native action");
    });

    it("shows the file, line and opening comment of a thread so it can be recognised", () => {
      const { container } = render(
        review({
          permission,
          resources: threadResources,
          githubThread: {
            ...githubThread,
            path: "src/a.ts",
            line: 12,
            author: "fixture-reviewer",
            excerpt: "Please rename this.",
            excerptTruncated: true,
          },
        }),
      );
      const text = container.textContent;
      expect(text).toContain("src/a.ts");
      expect(text).toContain("12");
      expect(text).toContain("Author");
      expect(text).toContain("fixture-reviewer");
      expect(text).toContain("Please rename this.");
      expect(text).toContain("The comment is shortened here.");
    });

    it.each([
      ["en", en, "Start of the first comment"],
      ["de", de, "Anfang des ersten Kommentars"],
    ] as const)(
      "gives the focusable excerpt of a thread a role and a name (%s)",
      async (_locale, t, name) => {
        const { container } = render(
          review(
            {
              permission,
              resources: threadResources,
              githubThread: { ...githubThread, excerpt: "Please rename this." },
            },
            t,
          ),
        );
        const excerpt = screen.getByRole("region", { name });
        expect(excerpt).toHaveTextContent("Please rename this.");
        expect(excerpt).toHaveAttribute("tabindex", "0");
        expect(await axe(container)).toHaveNoViolations();
      },
    );

    // The thread card listed "github.resolve-thread", "fixture/project#33" and the raw permission:
    // it now names the repository, the pull request and the thread as facts, in both languages.
    it.each([
      [en, ["Repository", "Pull request", "Review thread"], "Marks exactly this review thread"],
      [
        de,
        ["Repository", "Pull Request", "Review-Diskussion"],
        "Markiert genau diese Review-Diskussion",
      ],
    ] as const)("shows a thread resolution as named facts", async (t, labels, help) => {
      const { container } = render(
        review({ permission, resources: threadResources, githubThread }, t),
      );
      const facts = [...container.querySelectorAll("dl > div")].map((fact) => [
        fact.querySelector("dt")?.textContent,
        fact.querySelector("dd")?.textContent,
      ]);
      expect(facts).toEqual([
        [labels[0], "fixture/project"],
        [labels[1], "#33"],
        [labels[2], "PRRT_fixture"],
      ]);
      expect(container.textContent).toContain(help);
      expect(container.textContent).not.toContain("github.resolve-thread");
      expect(container.textContent).not.toContain(permission);
      expect(await axe(container)).toHaveNoViolations();
    });
  });

  // #3897 review: the command rendered collapsed into one line (no pre-wrap), and a long list of
  // resources pushed Approve off screen. Model-selected text keeps its line breaks and scrolls in
  // one bounded, keyboard-focusable block that reuses the commit-message block pattern.
  it("shows a shell command that arrives in pieces as one command", () => {
    render(review({ permission: "shell", resources: ["touch a\ntouch b", "touch c"] }));

    const block = screen.getByRole("list", { name: "Requested command, paths, or addresses" });
    const entries = within(block).getAllByRole("listitem");
    expect(entries).toHaveLength(1);
    expect(entries[0]?.textContent).toBe("touch a\ntouch b\ntouch c");
  });

  it("keeps each resource's line breaks inside one bounded, focusable block", () => {
    const command = "npm run build\n  && npm test -- --run\n# done";
    render(review({ permission: "webfetch", resources: [command, "second command"] }));

    const block = screen.getByRole("list", { name: "Requested command, paths, or addresses" });
    expect(block).toHaveAttribute("tabindex", "0");
    expect(block).toHaveClass(styles["cmp-approval-commit-message"]!);
    const entries = within(block).getAllByRole("listitem");
    expect(entries).toHaveLength(2);
    expect(entries[0]?.textContent).toBe(command);
    expect(entries[1]).toHaveTextContent("second command");
  });

  it("renders a hostile resource as text, never as markup", () => {
    render(review({ permission: "webfetch", resources: ['<img src=x onerror="alert(1)">'] }));

    expect(screen.getByRole("listitem")).toHaveTextContent('<img src=x onerror="alert(1)">');
    expect(document.querySelector("img")).toBeNull();
  });

  it.each([
    ["shell", "Runs this command once in the task workspace."],
    ["webfetch", "Internet access exists only in Full access."],
    ["websearch", "Internet access exists only in Full access."],
    ["execute", "Runs this Code Mode program once"],
    ["opencode_worktree_create", "Creates a new task workspace on its own branch"],
    ["opencode_worktree_remove", "Deletes this worktree folder once"],
    ["external_directory", "Allows exactly this action once."],
  ])("states what approving a %s ask does, per permission", (permission, expected) => {
    render(review({ permission, resources: ["x"] }));

    const help = screen.getByText(new RegExp(expected.replaceAll(".", "\\."), "u"));
    expect(help).toBeInTheDocument();
    // A native ask must never claim its command, prompt or file contents are hidden: the command
    // is the visible subject of the card.
    expect(screen.queryByText(/remain hidden/u)).toBeNull();
  });

  it.each(["edit", "write", "patch"])(
    "never says what approving a %s without its change does",
    (permission) => {
      render(review({ permission, resources: ["src/a.ts"] }));

      expect(screen.getByRole("listitem")).toHaveTextContent("src/a.ts");
      expect(screen.queryByText(/once/u)).toBeNull();
    },
  );

  // #3897 review: a Code Mode program asks before it runs; the human reviews its own text, and the
  // help says what approving it can do (script sandbox, loopback only below Full access).
  it("shows a Code Mode program as the reviewed resource with its own help", () => {
    const program = "const files = await tools.opencode.worktree_list({});\nreturn files;";
    const { unmount } = render(review({ permission: "execute", resources: [program] }));
    const block = screen.getByRole("list", { name: "Requested command, paths, or addresses" });
    expect(within(block).getByRole("listitem").textContent).toBe(program);
    expect(screen.getByText(/Code Mode program once in OpenCode's script sandbox/u)).toBeVisible();
    expect(screen.queryByText(/task workspace/u)).toBeNull();
    unmount();
    render(review({ permission: "execute", resources: [program] }, de));
    expect(screen.getByText(/Code-Mode-Programm einmal/u)).toBeVisible();
  });

  // #3903 AC4: a Code Mode worktree is a new managed task workspace the human names and approves.
  // #3907: the permission titles the approval card, so the block itself carries the name and help.
  it("names a new task workspace by its requested name, in both languages", () => {
    expect(nativePermissionLabel("opencode_worktree_create", en)).toBe("New task workspace");
    expect(nativePermissionLabel("opencode_worktree_create", de)).toBe("Neuer Task-Workspace");
    const { unmount } = render(
      review({ permission: "opencode_worktree_create", resources: ["feature-x"] }),
    );
    expect(screen.getByRole("listitem")).toHaveTextContent("feature-x");
    unmount();
    render(review({ permission: "opencode_worktree_create", resources: ["feature-x"] }, de));
    expect(screen.getByText(/neuen Aufgaben-Workspace auf eigenem Branch/u)).toBeVisible();
  });

  it("claims the task workspace only for the shell command, never for web access", () => {
    render(review({ permission: "webfetch", resources: ["https://example.test"] }));

    expect(screen.queryByText(/task workspace/u)).toBeNull();
  });

  // A permission name is model-adjacent text (`[a-z][a-z_]{0,31}`): `constructor` must fall back to
  // the generic wording instead of resolving to an inherited Object member.
  it.each(["constructor", "toString", "hasOwnProperty"])(
    "falls back to the generic wording for the prototype name %s",
    (permission) => {
      render(review({ permission, resources: ["x"] }));

      expect(nativePermissionLabel(permission, en)).toBe("Native action");
      expect(screen.getByText(/Allows exactly this action once/u)).toBeInTheDocument();
    },
  );

  it("localizes the per-permission help and the empty-resource sentence in German", () => {
    const { unmount } = render(review({ permission: "shell", resources: ["ls"] }, de));
    expect(
      screen.getByText(/Führt diesen Befehl einmal im Aufgaben-Workspace aus/u),
    ).toBeInTheDocument();
    unmount();

    render(review({ permission: "shell", resources: [] }, de));
    expect(
      screen.getByText("Weder Befehl noch Pfad noch Adresse wurde genannt."),
    ).toBeInTheDocument();
  });

  it("states that nothing was named instead of rendering an empty block", () => {
    render(review({ permission: "shell", resources: [] }));

    expect(screen.getByText("No command, path, or address was named.")).toBeInTheDocument();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("has no axe violations with a multi-line command", async () => {
    const { container } = render(
      review({ permission: "shell", resources: ["echo one\necho two", "src/a.ts"] }),
    );

    expect(await axe(container)).toHaveNoViolations();
  });

  // FU-1221-31.19: the ask of a read-only MCP tool read "Native action", listed the runtime's "*"
  // under "Requested command, paths, or addresses" and showed the raw label `native-mcp`.
  it.each([
    [en, "MCP action", "Requested MCP tool", "Calls this MCP tool once.", "Native MCP action"],
    [
      de,
      "MCP-Aktion",
      "Angefordertes MCP-Tool",
      "Ruft dieses MCP-Tool einmal auf.",
      "Native MCP-Aktion",
    ],
  ] as const)("names an MCP tool as an MCP action", async (t, title, list, help, label) => {
    const action = { permission: "docs_lookup", resources: ["*"] };
    const { container } = render(<CodingWorkbenchNativeActionReview action={action} mcp t={t} />);

    expect(nativeActionTitle(action, t, true)).toBe(title);
    const entries = within(screen.getByRole("list", { name: list })).getAllByRole("listitem");
    expect(entries.map((entry) => entry.textContent)).toEqual(["docs_lookup"]);
    expect(screen.getByText(help)).toBeInTheDocument();
    expect(nativeActionLabel("native-mcp", t)).toBe(label);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("keeps the resource an MCP action names beside its tool", () => {
    const action = { permission: "opencode_read_mcp_resource", resources: ["docs:guide://start"] };
    render(<CodingWorkbenchNativeActionReview action={action} mcp t={en} />);
    expect(screen.getAllByRole("listitem").map((entry) => entry.textContent)).toEqual([
      "opencode_read_mcp_resource",
      "docs:guide://start",
    ]);
  });

  it("localizes only the closed native labels and passes anything else through", () => {
    expect(nativeActionLabel("native-shell", en)).toBe("Native shell command");
    expect(nativeActionLabel("native-shell", de)).toBe("Nativer Shell-Befehl");
    expect(nativeActionLabel("constructor", en)).toBe("constructor");
  });
});
