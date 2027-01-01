import { expectDiagnosticWireAccepted } from "@/test-utils/diagnostic-wire";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import KeikoSelect from "./KeikoSelect";

interface CapturedDiagnostic {
  readonly message: string;
  readonly meta: ClientDiagnosticMeta | undefined;
}

function captureDiagnostics(): CapturedDiagnostic[] {
  const diagnostics: CapturedDiagnostic[] = [];
  setClientDiagnosticWriter((message, meta) => diagnostics.push({ message, meta }));
  return diagnostics;
}

describe("KeikoSelect menu geometry", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  it("keeps a long composer model list inside a small viewport with every option reachable", async () => {
    const user = userEvent.setup();
    const commit = vi.fn();
    vi.stubGlobal("innerWidth", 420);
    vi.stubGlobal("innerHeight", 360);
    render(
      <KeikoSelect
        ariaLabel="Models"
        menuTitle="Models"
        attached={false}
        menuPlacement="up"
        menuPopoverMinWidth={300}
        searchPlaceholder="Search models"
        value="model-20"
        onValueChange={commit}
        sections={[
          {
            options: Array.from({ length: 20 }, (_, i) => ({
              value: `model-${i + 1}`,
              label: `Customer model ${i + 1}`,
            })),
          },
        ]}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "Models" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(280, 300, 110, 36));
    await user.click(trigger);
    const menu = document.querySelector(".ksel-menu");
    expect(menu?.parentElement).toBe(document.body);
    expect(menu).toHaveClass("ksel-menu-open-up");
    expect(menu).toHaveStyle({ left: "104px", top: "16px", width: "300px" });
    expect(screen.getAllByRole("option")).toHaveLength(20);
    await user.keyboard("{ArrowDown}{End}");
    expect(screen.getByRole("option", { name: "Customer model 20" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(commit).toHaveBeenCalledWith("model-20");
    await user.click(trigger);
    await user.type(screen.getByRole("searchbox"), "model 19");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await user.keyboard("{Enter}");
    expect(commit).toHaveBeenLastCalledWith("model-19");
  });

  it("matches the trigger width and exposes trigger-height option sizing", async () => {
    const user = userEvent.setup();
    render(
      <KeikoSelect
        ariaLabel="Policy profile"
        menuMinWidth={420}
        menuTitle="Policy profile"
        onValueChange={vi.fn()}
        sections={[
          {
            options: [
              { value: "regression", label: "Regression" },
              { value: "banking", label: "Banking" },
            ],
          },
        ]}
        value="regression"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Policy profile" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      bottom: 142,
      height: 42,
      left: 64,
      right: 304,
      top: 100,
      width: 240,
      x: 64,
      y: 100,
      toJSON: () => ({}),
    });

    await user.click(trigger);

    expect(screen.getByRole("listbox", { name: "Policy profile" })).toBeInTheDocument();

    const menu = document.querySelector(".ksel-menu");
    expect(menu).not.toBeNull();
    expect(menu).toHaveStyle({
      left: "64px",
      top: "141px",
      width: "240px",
    });
    expect(menu?.getAttribute("style")).toContain("--ksel-option-height: 30px");
    expect(menu).toHaveClass("ksel-menu-open-down");
    expect(trigger).toHaveClass("ksel-trigger-open-down");
  });

  it("uses a readable popover width for icon-sized triggers", async () => {
    const user = userEvent.setup();
    render(
      <KeikoSelect
        ariaLabel="Models"
        menuMinWidth={280}
        menuTitle="Models"
        onValueChange={vi.fn()}
        sections={[
          {
            options: [
              { value: "gpt-4.1", label: "gpt-4.1" },
              { value: "gpt-4.1-mini", label: "gpt-4.1-mini" },
            ],
          },
        ]}
        value="gpt-4.1"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Models" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      bottom: 82,
      height: 34,
      left: 24,
      right: 58,
      top: 48,
      width: 34,
      x: 24,
      y: 48,
      toJSON: () => ({}),
    });

    await user.click(trigger);

    const menu = document.querySelector(".ksel-menu");
    expect(menu).not.toBeNull();
    expect(menu).toHaveStyle({
      left: "24px",
      top: "88px",
      width: "280px",
    });
    expect(menu).not.toHaveClass("ksel-menu-attached");
    expect(trigger).not.toHaveClass("ksel-trigger-open-down");
  });

  it("can use the normal model pill width for icon-sized model triggers", async () => {
    const user = userEvent.setup();
    render(
      <KeikoSelect
        ariaLabel="Models"
        menuMinWidth={184}
        menuTitle="Models"
        onValueChange={vi.fn()}
        sections={[
          {
            options: [
              { value: "gpt-3.5-turbo", label: "gpt-3.5-turbo" },
              { value: "gpt-4", label: "gpt-4" },
            ],
          },
        ]}
        value="gpt-3.5-turbo"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Models" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      bottom: 82,
      height: 34,
      left: 24,
      right: 58,
      top: 48,
      width: 34,
      x: 24,
      y: 48,
      toJSON: () => ({}),
    });

    await user.click(trigger);

    const menu = document.querySelector(".ksel-menu");
    expect(menu).not.toBeNull();
    expect(menu).toHaveStyle({
      left: "24px",
      top: "88px",
      width: "184px",
    });
    expect(menu).not.toHaveClass("ksel-menu-attached");
  });

  it("shows full option labels only after a delayed hover when text is truncated", async () => {
    const user = userEvent.setup();
    render(
      <KeikoSelect
        ariaLabel="Models"
        menuTitle="Models"
        onValueChange={vi.fn()}
        sections={[
          {
            options: [
              {
                value: "gpt-4o-mini-search-preview-2025-03-11",
                label: "gpt-4o-mini-search-preview-2025-03-11",
              },
            ],
          },
        ]}
        value="gpt-4o-mini-search-preview-2025-03-11"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Models" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      bottom: 82,
      height: 34,
      left: 24,
      right: 208,
      top: 48,
      width: 184,
      x: 24,
      y: 48,
      toJSON: () => ({}),
    });

    await user.click(trigger);
    vi.useFakeTimers();
    const option = screen.getByRole("option", {
      name: "gpt-4o-mini-search-preview-2025-03-11",
    });
    vi.spyOn(option, "getBoundingClientRect").mockReturnValue({
      bottom: 130,
      height: 24,
      left: 32,
      right: 152,
      top: 106,
      width: 120,
      x: 32,
      y: 106,
      toJSON: () => ({}),
    });
    const label = screen.getAllByText("gpt-4o-mini-search-preview-2025-03-11")[1]!;
    Object.defineProperties(label, {
      clientWidth: { configurable: true, value: 120 },
      scrollWidth: { configurable: true, value: 280 },
    });

    fireEvent.pointerEnter(option);
    act(() => {
      vi.advanceTimersByTime(1499);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("gpt-4o-mini-search-preview-2025-03-11");
    expect(tooltip).toHaveAttribute("data-placement", "top-left");
    expect(tooltip).toHaveStyle({ left: "160px", top: "100px" });

    fireEvent.pointerLeave(option);
    expect(screen.queryByRole("tooltip")).toBeNull();
    vi.useRealTimers();
  });

  it("mirrors long-label tooltips to the option's top-left edge near the viewport edge", async () => {
    const user = userEvent.setup();
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 360 });
    try {
      render(
        <KeikoSelect
          ariaLabel="Models"
          menuTitle="Models"
          onValueChange={vi.fn()}
          sections={[
            {
              options: [
                {
                  value: "gpt-4o-mini-search-preview-2025-03-11",
                  label: "gpt-4o-mini-search-preview-2025-03-11",
                },
              ],
            },
          ]}
          value="gpt-4o-mini-search-preview-2025-03-11"
        />,
      );

      const trigger = screen.getByRole("combobox", { name: "Models" });
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
        bottom: 82,
        height: 34,
        left: 180,
        right: 340,
        top: 48,
        width: 160,
        x: 180,
        y: 48,
        toJSON: () => ({}),
      });

      await user.click(trigger);
      vi.useFakeTimers();
      const option = screen.getByRole("option", {
        name: "gpt-4o-mini-search-preview-2025-03-11",
      });
      vi.spyOn(option, "getBoundingClientRect").mockReturnValue({
        bottom: 130,
        height: 24,
        left: 220,
        right: 336,
        top: 106,
        width: 116,
        x: 220,
        y: 106,
        toJSON: () => ({}),
      });
      const label = screen.getAllByText("gpt-4o-mini-search-preview-2025-03-11")[1]!;
      Object.defineProperties(label, {
        clientWidth: { configurable: true, value: 100 },
        scrollWidth: { configurable: true, value: 280 },
      });

      fireEvent.pointerEnter(option);
      act(() => {
        vi.advanceTimersByTime(1500);
      });

      const tooltip = screen.getByRole("tooltip");
      expect(tooltip).toHaveAttribute("data-placement", "top-right");
      expect(tooltip).toHaveStyle({ left: "212px", top: "100px" });
    } finally {
      vi.useRealTimers();
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
    }
  });
});

describe("KeikoSelect searchable menus", () => {
  it("keeps exact matches ahead of partial branch matches", async () => {
    const user = userEvent.setup();
    render(
      <KeikoSelect
        ariaLabel="Branch"
        onValueChange={vi.fn()}
        searchPlaceholder="Search branches"
        sections={[
          {
            options: [
              { value: "task", label: "keiko/task/master-work" },
              { value: "master", label: "master" },
              { value: "dev", label: "dev" },
            ],
          },
        ]}
        value="master"
      />,
    );

    await user.click(screen.getByRole("combobox", { name: "Branch" }));
    await user.type(screen.getByRole("searchbox", { name: "Search branches" }), "master");
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "master",
      "keiko/task/master-work",
    ]);
  });

  // PR #3625 review: a query whose first match is disabled activates the first enabled match.
  it("activates the first enabled match after a query", async () => {
    const user = userEvent.setup();
    render(
      <KeikoSelect
        ariaLabel="Repository"
        onValueChange={vi.fn()}
        searchPlaceholder="Search repositories"
        sections={[
          {
            options: [
              { value: "other", label: "other" },
              { value: "repo-a", label: "repo-a", disabled: true },
              { value: "repo-b", label: "repo-b" },
            ],
          },
        ]}
        value="other"
      />,
    );

    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.type(screen.getByRole("searchbox", { name: "Search repositories" }), "repo");
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["repo-a", "repo-b"]);
    expect(options[0]).not.toHaveClass("ksel-option-active");
    expect(options[1]).toHaveClass("ksel-option-active");
  });

  it("says in the caller's copy when a search matches nothing", async () => {
    const user = userEvent.setup();
    render(
      <KeikoSelect
        ariaLabel="Branch"
        onValueChange={vi.fn()}
        searchPlaceholder="Search branches"
        searchEmptyLabel="No matching branches."
        sections={[{ options: [{ value: "dev", label: "dev" }] }]}
        value="dev"
      />,
    );

    await user.click(screen.getByRole("combobox", { name: "Branch" }));
    await user.type(screen.getByRole("searchbox", { name: "Search branches" }), "zzz");
    expect(screen.queryAllByRole("option")).toEqual([]);
    expect(screen.getByText("No matching branches.")).toBeInTheDocument();
  });

  it("closes the previous menu when another select opens", async () => {
    const user = userEvent.setup();
    render(
      <>
        <KeikoSelect
          ariaLabel="Repository"
          onValueChange={vi.fn()}
          sections={[{ options: [{ value: "repo", label: "Repository" }] }]}
          value="repo"
        />
        <KeikoSelect
          ariaLabel="Branch"
          onValueChange={vi.fn()}
          sections={[{ options: [{ value: "dev", label: "dev" }] }]}
          value="dev"
        />
      </>,
    );

    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    await user.click(screen.getByRole("combobox", { name: "Branch" }));
    expect(screen.queryByRole("listbox", { name: "Repository" })).toBeNull();
    expect(screen.getByRole("listbox", { name: "Branch" })).toBeInTheDocument();
  });
});

describe("KeikoSelect interactions", () => {
  const sections = [
    {
      label: "Strategy",
      options: [
        { value: "model", label: "Model only" },
        { value: "files", label: "Live Files context" },
        { value: "disabled", label: "Disabled option", disabled: true },
      ],
    },
  ];

  it.each(["keyboard", "mouse"] as const)(
    "announces an empty picker as unavailable and opens on the first %s activation after choices arrive",
    async (input) => {
      const user = userEvent.setup();
      const onOpen = vi.fn();
      const props = {
        ariaLabel: "Coding model",
        onOpen,
        onValueChange: vi.fn(),
        value: "",
      };
      const { rerender } = render(<KeikoSelect {...props} sections={[]} />);
      const trigger = screen.getByRole("combobox", { name: "Coding model" });
      const activate = async (): Promise<void> => {
        if (input === "mouse") await user.click(trigger);
        else await user.keyboard("{Enter}");
      };
      expect(trigger).toHaveAttribute("aria-disabled", "true");
      trigger.focus();
      await activate();
      expect(onOpen).not.toHaveBeenCalled();

      rerender(<KeikoSelect {...props} sections={sections} />);
      expect(screen.getByRole("combobox", { name: "Coding model" })).toBe(trigger);
      expect(trigger).toHaveFocus();
      expect(trigger).not.toHaveAttribute("aria-disabled");
      await activate();
      expect(onOpen).toHaveBeenCalledOnce();
      expect(screen.getByRole("listbox", { name: "Coding model" })).toBeVisible();
    },
  );

  it("stays announced but does not open while busy", async () => {
    const onOpen = vi.fn();
    const user = userEvent.setup();
    render(
      <KeikoSelect
        ariaLabel="Strategy"
        busy
        menuTitle="Strategy"
        onOpen={onOpen}
        onValueChange={vi.fn()}
        sections={sections}
        value="model"
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "Strategy" });
    expect(trigger).toHaveAttribute("aria-disabled", "true");
    expect(trigger).toHaveAttribute("aria-busy", "true");
    expect(trigger).not.toBeDisabled();
    await user.click(trigger);
    trigger.focus();
    expect(trigger).toHaveFocus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyDown(trigger, { key: " " });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.queryByRole("option")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("closes an open menu when the control becomes busy", async () => {
    const user = userEvent.setup();
    const props = {
      ariaLabel: "Strategy",
      menuTitle: "Strategy",
      onValueChange: vi.fn(),
      sections,
      value: "model",
    };
    const { rerender } = render(<KeikoSelect {...props} />);
    await user.click(screen.getByRole("combobox", { name: "Strategy" }));
    expect(screen.getByRole("listbox", { name: "Strategy" })).toBeInTheDocument();
    rerender(<KeikoSelect {...props} busy />);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Strategy" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("returns focus to the trigger when the control becomes busy with focus inside the menu", async () => {
    const user = userEvent.setup();
    const props = {
      ariaLabel: "Strategy",
      menuTitle: "Strategy",
      onValueChange: vi.fn(),
      searchPlaceholder: "Search",
      sections,
      value: "model",
    };
    const { rerender } = render(<KeikoSelect {...props} />);
    await user.click(screen.getByRole("combobox", { name: "Strategy" }));
    const search = screen.getByPlaceholderText("Search");
    search.focus();
    expect(search).toHaveFocus();
    rerender(<KeikoSelect {...props} busy />);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Strategy" })).toHaveFocus();
  });

  it("commits the active option with keyboard navigation and returns focus to the trigger", async () => {
    const onValueChange = vi.fn();
    render(
      <KeikoSelect
        ariaLabel="Strategy"
        menuTitle="Strategy"
        onValueChange={onValueChange}
        sections={sections}
        value="model"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Strategy" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await screen.findByRole("option", { name: "Model only" });

    fireEvent.keyDown(screen.getByRole("option", { name: "Model only" }), { key: "ArrowDown" });
    const filesOption = screen.getByRole("option", { name: "Live Files context" });
    await waitFor(() => expect(filesOption).toHaveFocus());

    fireEvent.keyDown(filesOption, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("files");
    expect(screen.queryByRole("option", { name: "Live Files context" })).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  // The release smoke caught this: with focus still on the trigger, the workspace's Escape shortcut
  // (which stops propagation once it clears a window selection) swallowed the key before the
  // menu's window listener saw it, so the open menu never closed. An open menu owns the key.
  it("closes an open menu on Escape from the trigger and keeps the key from its ancestors", async () => {
    const ancestorKeyDown = vi.fn();
    document.body.addEventListener("keydown", ancestorKeyDown);
    try {
      render(
        <KeikoSelect
          ariaLabel="Strategy"
          menuTitle="Strategy"
          onValueChange={vi.fn()}
          sections={sections}
          value="model"
        />,
      );

      const trigger = screen.getByRole("combobox", { name: "Strategy" });
      fireEvent.click(trigger);
      await screen.findByRole("option", { name: "Model only" });
      trigger.focus();
      fireEvent.keyDown(trigger, { key: "Escape" });

      expect(screen.queryByRole("option", { name: "Model only" })).toBeNull();
      expect(trigger).toHaveFocus();
      expect(ancestorKeyDown).not.toHaveBeenCalled();
    } finally {
      document.body.removeEventListener("keydown", ancestorKeyDown);
    }
  });

  it("leaves Escape to its ancestors while the menu is closed, and reports nothing", () => {
    const diagnostics = captureDiagnostics();
    const ancestorKeyDown = vi.fn();
    document.body.addEventListener("keydown", ancestorKeyDown);
    try {
      render(
        <KeikoSelect
          ariaLabel="Strategy"
          menuTitle="Strategy"
          onValueChange={vi.fn()}
          sections={sections}
          value="model"
        />,
      );

      fireEvent.keyDown(screen.getByRole("combobox", { name: "Strategy" }), { key: "Escape" });

      expect(ancestorKeyDown).toHaveBeenCalledTimes(1);
      expect(diagnostics).toEqual([]);
    } finally {
      document.body.removeEventListener("keydown", ancestorKeyDown);
      resetClientDiagnosticWriter();
    }
  });

  // PR #3625 review: the changed Escape behaviour above (which surface stays open) has no other
  // trace in the log, so each of the three reachable call sites must report body-free evidence of
  // the dismissal — never a label or option text — and only when it actually closed an open menu.
  describe("Escape dismissal evidence", () => {
    afterEach(() => {
      resetClientDiagnosticWriter();
    });

    it("reports the trigger focus location when Escape closes the menu from the trigger", async () => {
      const diagnostics = captureDiagnostics();
      render(
        <KeikoSelect
          ariaLabel="Strategy"
          menuTitle="Strategy"
          onValueChange={vi.fn()}
          sections={sections}
          value="model"
        />,
      );

      const trigger = screen.getByRole("combobox", { name: "Strategy" });
      fireEvent.click(trigger);
      await screen.findByRole("option", { name: "Model only" });
      trigger.focus();
      fireEvent.keyDown(trigger, { key: "Escape" });

      expect(diagnostics).toEqual([
        {
          message: "[keiko] select menu dismissed by Escape (focus=trigger)",
          meta: { kind: "other", selectDismissal: { reason: "escape", focus: "trigger" } },
        },
      ]);
      await expectDiagnosticWireAccepted(diagnostics);
    });

    it("reports the option focus location when Escape closes the menu from an option", async () => {
      const diagnostics = captureDiagnostics();
      render(
        <KeikoSelect
          ariaLabel="Strategy"
          menuTitle="Strategy"
          onValueChange={vi.fn()}
          sections={sections}
          value="model"
        />,
      );

      fireEvent.click(screen.getByRole("combobox", { name: "Strategy" }));
      const option = await screen.findByRole("option", { name: "Model only" });
      fireEvent.keyDown(option, { key: "Escape" });

      expect(diagnostics).toEqual([
        {
          message: "[keiko] select menu dismissed by Escape (focus=option)",
          meta: { kind: "other", selectDismissal: { reason: "escape", focus: "option" } },
        },
      ]);
    });

    it("reports the search focus location when Escape closes the menu from the search field", async () => {
      const diagnostics = captureDiagnostics();
      render(
        <KeikoSelect
          ariaLabel="Branch"
          onValueChange={vi.fn()}
          searchPlaceholder="Search branches"
          sections={[{ options: [{ value: "dev", label: "dev" }] }]}
          value="dev"
        />,
      );

      fireEvent.click(screen.getByRole("combobox", { name: "Branch" }));
      const search = await screen.findByRole("searchbox", { name: "Search branches" });
      fireEvent.keyDown(search, { key: "Escape" });

      expect(diagnostics).toEqual([
        {
          message: "[keiko] select menu dismissed by Escape (focus=search)",
          meta: { kind: "other", selectDismissal: { reason: "escape", focus: "search" } },
        },
      ]);
    });
  });

  it("notifies callers for each deliberate opening, including keyboard operation", async () => {
    const onOpen = vi.fn();
    render(
      <KeikoSelect
        ariaLabel="Strategy"
        menuTitle="Strategy"
        onOpen={onOpen}
        onValueChange={vi.fn()}
        sections={sections}
        value="model"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Strategy" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await screen.findByRole("option", { name: "Model only" });
    expect(onOpen).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(screen.getByRole("option", { name: "Model only" }), { key: "Escape" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    await screen.findByRole("option", { name: "Model only" });
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("supports typeahead, Home, End, Tab, and Escape without entering disabled options", async () => {
    const user = userEvent.setup();
    render(
      <KeikoSelect
        ariaLabel="Strategy"
        menuTitle="Strategy"
        onValueChange={vi.fn()}
        sections={sections}
        value="model"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Strategy" });
    await user.click(trigger);

    fireEvent.keyDown(window, { key: "l" });
    expect(screen.getByRole("option", { name: "Live Files context" })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("option", { name: "Live Files context" }), { key: "End" });
    expect(screen.getByRole("option", { name: "Live Files context" })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("option", { name: "Live Files context" }), { key: "Home" });
    expect(screen.getByRole("option", { name: "Model only" })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("option", { name: "Model only" }), { key: "Tab" });
    expect(screen.queryByRole("option", { name: "Model only" })).toBeNull();

    await user.click(trigger);
    fireEvent.keyDown(screen.getByRole("option", { name: "Model only" }), { key: "Escape" });
    expect(screen.queryByRole("option", { name: "Model only" })).toBeNull();
    expect(trigger).toHaveFocus();
  });

  // GEN-UI-A11Y-008 / test-plan #32 — aria-selected reflects the committed value,
  // independently of roving focus, and a labelled section exposes role=group with
  // its label so listbox->option ownership and group semantics survive.
  it("keeps committed aria-selected stable while roving focus moves through a named group", async () => {
    const onValueChange = vi.fn();
    render(
      <KeikoSelect
        ariaLabel="Strategy"
        menuTitle="Strategy"
        onValueChange={onValueChange}
        sections={sections}
        value="model"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Strategy" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    // Menu opens with the committed value (Model only) as the roving focus.
    const modelOption = await screen.findByRole("option", { name: "Model only" });
    expect(modelOption).toHaveAttribute("aria-selected", "true");

    // A labelled section is a named group so its options stay owned by the listbox.
    const group = screen.getByRole("group", { name: "Strategy" });
    expect(group).toBeInTheDocument();
    expect(group).toContainElement(modelOption);

    // ArrowDown moves roving focus only. It must not announce a new selection
    // until an explicit Enter, Space, or pointer commit changes the controlled value.
    fireEvent.keyDown(modelOption, { key: "ArrowDown" });
    const filesOption = screen.getByRole("option", { name: "Live Files context" });
    await waitFor(() => expect(filesOption).toHaveFocus());
    expect(filesOption).toHaveClass("ksel-option-active");
    expect(filesOption).toHaveAttribute("aria-selected", "false");
    expect(modelOption).toHaveAttribute("aria-selected", "true");
    expect(onValueChange).not.toHaveBeenCalled();

    fireEvent.keyDown(filesOption, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("files");
  });

  it("ignores disabled triggers and disabled option commits", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    const { rerender } = render(
      <KeikoSelect
        ariaLabel="Strategy"
        disabled
        onValueChange={onValueChange}
        sections={sections}
        value="model"
      />,
    );

    await user.click(screen.getByRole("combobox", { name: "Strategy" }));
    expect(screen.queryByRole("option", { name: "Model only" })).toBeNull();

    rerender(
      <KeikoSelect
        ariaLabel="Strategy"
        onValueChange={onValueChange}
        sections={sections}
        value="disabled"
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "Strategy" });
    await user.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "Disabled option" }));
    expect(onValueChange).not.toHaveBeenCalled();
    expect(screen.getByRole("option", { name: "Disabled option" })).toBeVisible();
  });

  it.each([
    ["en", 1, "1 option"],
    ["en", 3, "3 options"],
    ["de", 1, "1 Option"],
    ["de", 3, "3 Optionen"],
  ] as const)(
    "counts the menu's options in the interface language (%s, %i)",
    async (locale, count, label) => {
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      await loadLocaleMessages(locale);
      const user = userEvent.setup();
      render(
        <I18nProvider>
          <KeikoSelect
            ariaLabel="Strategy"
            menuTitle="Strategy"
            onValueChange={vi.fn()}
            sections={[
              {
                options: Array.from({ length: count }, (_, index) => ({
                  value: String(index),
                  label: `Choice ${String(index)}`,
                })),
              },
            ]}
            value="0"
          />
        </I18nProvider>,
      );
      await user.click(screen.getByRole("combobox", { name: "Strategy" }));
      expect(await screen.findByText(label)).toBeVisible();
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    },
  );

  it("closes on outside pointer and window blur while keeping optional chrome removable", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <button type="button">Outside</button>
        <KeikoSelect
          ariaLabel="Strategy"
          menuCountLabel="2 choices"
          onValueChange={vi.fn()}
          sections={sections}
          showMenuHeader={false}
          value="model"
        />
      </div>,
    );

    const trigger = screen.getByRole("combobox", { name: "Strategy" });
    await user.click(trigger);
    expect(screen.queryByText("2 choices")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Outside" }));
    expect(screen.queryByRole("option", { name: "Model only" })).toBeNull();

    await user.click(trigger);
    fireEvent.blur(window);
    expect(screen.queryByRole("option", { name: "Model only" })).toBeNull();
  });
});

describe("KeikoSelect native modal ownership", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetClientDiagnosticWriter();
  });

  it("keeps overflow tooltips inside the active native modal", async () => {
    const diagnostics = captureDiagnostics();
    const user = userEvent.setup();
    render(
      <dialog open aria-label="Modal choice">
        <KeikoSelect
          ariaLabel="Long choice"
          value="long"
          onValueChange={vi.fn()}
          sections={[{ options: [{ value: "long", label: "A long selectable option" }] }]}
        />
      </dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Modal choice" });
    await user.click(screen.getByRole("combobox", { name: "Long choice" }));
    vi.useFakeTimers();
    const option = screen.getByRole("option", { name: "A long selectable option" });
    const label = option.querySelector(".ksel-option-label");
    if (label === null) throw new Error("Missing option label");
    Object.defineProperties(label, {
      clientWidth: { configurable: true, value: 80 },
      scrollWidth: { configurable: true, value: 240 },
    });
    fireEvent.pointerEnter(option);
    act(() => vi.advanceTimersByTime(1_500));
    expect(screen.getByRole("tooltip").closest("dialog")).toBe(dialog);
    expect(diagnostics).toEqual([]);
    fireEvent.keyDown(option, { key: "Escape" });
    expect(diagnostics).toEqual([
      {
        message: "[keiko] select menu dismissed by Escape (focus=option)",
        meta: { kind: "other", selectDismissal: { reason: "escape", focus: "option" } },
      },
    ]);
  });
});

describe("select capture Escape ownership", () => {
  afterEach(() => resetClientDiagnosticWriter());
  it.each(["trigger", "search", "option"] as const)(
    "consumes %s Escape before target bubble handlers and dialog dismissal",
    async (focus) => {
      const diagnostics = captureDiagnostics();
      const dialogKeyDown = vi.fn();
      render(
        <dialog open aria-label="Select host">
          <KeikoSelect
            ariaLabel="Choice"
            value="one"
            onValueChange={vi.fn()}
            searchPlaceholder="Filter"
            sections={[{ options: [{ value: "one", label: "One" }] }]}
          />
        </dialog>,
      );
      screen
        .getByRole("dialog", { name: "Select host" })
        .addEventListener("keydown", dialogKeyDown);
      const trigger = screen.getByRole("combobox", { name: "Choice" });
      fireEvent.click(trigger);
      const search = await screen.findByRole("searchbox");
      const target =
        focus === "trigger"
          ? trigger
          : focus === "search"
            ? search
            : screen.getByRole("option", { name: "One" });
      target.focus();
      target.addEventListener("keydown", (event) => event.stopPropagation(), { once: true });
      fireEvent.keyDown(target, { key: "Escape" });
      expect(screen.queryByRole("option", { name: "One" })).toBeNull();
      expect(screen.getByRole("dialog", { name: "Select host" })).toBeInTheDocument();
      expect(dialogKeyDown).not.toHaveBeenCalled();
      expect(trigger).toHaveFocus();
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.meta?.selectDismissal).toEqual({ reason: "escape", focus });
    },
  );
  it("reports menu chrome focus without misclassifying it as an option", async () => {
    const diagnostics = captureDiagnostics();
    render(
      <KeikoSelect
        ariaLabel="Choice"
        value="one"
        onValueChange={vi.fn()}
        sections={[{ options: [{ value: "one", label: "One" }] }]}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "Choice" }));
    await screen.findByRole("option", { name: "One" });
    const menu = document.querySelector(".ksel-menu");
    if (!(menu instanceof HTMLElement)) throw new Error("Missing menu.");
    menu.tabIndex = -1;
    menu.focus();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(diagnostics[0]?.meta?.selectDismissal).toEqual({ reason: "escape", focus: "menu" });
  });
});

describe("KeikoSelect option descriptions", () => {
  const sections = [
    {
      options: [
        { value: "ask", label: "Ask", description: "Asks before every change" },
        { value: "full", label: "Full", description: "Works without asking" },
      ],
    },
  ];

  it("keeps a word boundary between each visible option part", async () => {
    const user = userEvent.setup();
    const option = { value: "ask", label: "Ask", description: "Asks first", badge: "Default" };
    render(
      <KeikoSelect
        ariaLabel="Mode"
        value="ask"
        sections={[{ options: [option] }]}
        onValueChange={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("combobox", { name: "Mode" }));
    const row = screen.getByRole("option", { name: "Ask, Asks first, Default" });
    expect(row).toHaveTextContent("Ask Asks first Default");
  });

  it("repeats the selected description under the trigger label by default", async () => {
    const user = userEvent.setup();
    render(
      <KeikoSelect ariaLabel="Mode" value="ask" sections={sections} onValueChange={vi.fn()} />,
    );

    expect(screen.getByRole("combobox", { name: "Mode" })).toHaveTextContent(
      "Asks before every change",
    );
    await user.click(screen.getByRole("combobox", { name: "Mode" }));
    expect(screen.getByRole("option", { name: "Full, Works without asking" })).toBeInTheDocument();
  });

  // A compact control whose menu already explains each option keeps its trigger to one line.
  it("keeps the trigger to its label when showTriggerDescription is false, the menu unchanged", async () => {
    const user = userEvent.setup();
    render(
      <KeikoSelect
        ariaLabel="Mode"
        value="ask"
        sections={sections}
        showTriggerDescription={false}
        onValueChange={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Mode" });
    expect(trigger).toHaveTextContent("Ask");
    expect(trigger).not.toHaveTextContent("Asks before every change");
    await user.click(trigger);
    expect(
      screen.getByRole("option", { name: "Ask, Asks before every change" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Full, Works without asking" })).toBeInTheDocument();
  });
});

// Only a menu that outlasts waits is closed by `disabled`. The chat's grounding picker turns
// disabled from its own opening, while it refreshes, and must not close itself.
it("keeps an ordinary menu open when the control turns disabled", async () => {
  const user = userEvent.setup();
  const props = {
    value: "a",
    ariaLabel: "Pick one",
    sections: [{ options: [{ value: "a", label: "A" }] }],
    onValueChange: (): void => undefined,
  };
  const view = render(<KeikoSelect {...props} />);
  await user.click(screen.getByRole("combobox", { name: "Pick one" }));
  view.rerender(<KeikoSelect {...props} disabled />);

  expect(screen.getByRole("listbox")).toBeVisible();
});

describe("KeikoSelect option removal", () => {
  function renderRepositories(onRemoveOption?: (value: string) => void): {
    readonly onValueChange: ReturnType<typeof vi.fn>;
  } {
    const onValueChange = vi.fn();
    render(
      <KeikoSelect
        ariaLabel="Repository"
        menuTitle="Repository"
        value="alpha"
        onValueChange={onValueChange}
        onRemoveOption={onRemoveOption}
        sections={[
          {
            options: [
              { value: "alpha", label: "alpha", removeLabel: "Remove alpha" },
              { value: "add", label: "Add repository" },
            ],
          },
        ]}
      />,
    );
    return { onValueChange };
  }

  it("removes with the pointer without choosing, and hands the focus to the trigger", async () => {
    const user = userEvent.setup();
    const removed = vi.fn();
    const { onValueChange } = renderRepositories(removed);
    const trigger = screen.getByRole("combobox", { name: "Repository" });
    await user.click(trigger);
    const control = document.querySelector<HTMLElement>('[data-option-remove="alpha"]');
    if (control === null) throw new Error("no remove control");
    // A listbox owns only options: the control stays out of the accessibility tree.
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(control).toHaveAttribute("aria-hidden", "true");
    await user.click(control);
    expect(removed).toHaveBeenCalledExactlyOnceWith("alpha");
    expect(onValueChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("removes the focused option with Delete, and only one that can be removed", async () => {
    const user = userEvent.setup();
    const removed = vi.fn();
    renderRepositories(removed);
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    const add = screen.getByRole("option", { name: "Add repository" });
    expect(add).not.toHaveAttribute("aria-keyshortcuts");
    act(() => add.focus());
    await user.keyboard("{Delete}");
    expect(removed).not.toHaveBeenCalled();
    const alpha = screen.getByRole("option", { name: "alpha" });
    expect(alpha).toHaveAttribute("aria-keyshortcuts", "Delete");
    act(() => alpha.focus());
    await user.keyboard("{Delete}");
    expect(removed).toHaveBeenCalledExactlyOnceWith("alpha");
  });

  it("offers nothing to remove without a handler", async () => {
    const user = userEvent.setup();
    renderRepositories();
    await user.click(screen.getByRole("combobox", { name: "Repository" }));
    expect(document.querySelector("[data-option-remove]")).toBeNull();
    expect(screen.getByRole("option", { name: "alpha" })).not.toHaveAttribute("aria-keyshortcuts");
  });

  it("opens a menu of second choices alone on the chosen one, so that two presses change nothing", async () => {
    const user = userEvent.setup();
    const onRights = vi.fn();
    const options = ["ask", "supervised", "full"].map((value) => ({ value, label: value }));
    render(
      <KeikoSelect
        ariaLabel="Rights"
        value="build"
        triggerLabel="full"
        sections={[{ options, choice: { value: "full", onValueChange: onRights } }]}
        onValueChange={vi.fn()}
      />,
    );
    screen.getByRole("combobox", { name: "Rights" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("option", { name: "full" })).toHaveFocus());
    await user.keyboard("{Enter}");
    expect(onRights.mock.calls.filter(([value]) => value !== "full")).toEqual([]);
  });
});
