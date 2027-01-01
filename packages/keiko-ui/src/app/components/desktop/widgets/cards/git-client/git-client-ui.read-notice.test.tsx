import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GitReadNotice } from "./git-client-ui";

describe("Git status contrast", () => {
  const css = readFileSync(join(__dirname, "GitClient.module.css"), "utf8");

  it.each(["success", "warning", "danger", "info", "accent"])(
    "keeps %s text on the primary foreground",
    (tone) => {
      const rule = css.split(`.cmpPill[data-tone="${tone}"] {`)[1]?.split("}")[0] ?? "";
      expect(rule).toContain("color: var(--text-primary);");
      expect(rule).toContain("--pill-tone: var(");
    },
  );
});

describe("GitReadNotice", () => {
  // design-system/messages.html: only a failure interrupts a screen reader.
  it.each([
    ["a failed read", {}, "alert"],
    ["a read that is only not allowed", { note: "Open the task in the Workbench." }, "status"],
    ["a read that ran out of time", { timedOut: true }, "status"],
  ] as const)("announces %s as %s", (_case, over, role) => {
    render(
      <GitReadNotice
        read="gitHistory"
        message="No history"
        timedOut={false}
        busy={false}
        onRetry={vi.fn()}
        {...over}
      />,
    );
    expect(screen.getByRole(role)).toBeInTheDocument();
    expect(screen.queryByRole(role === "alert" ? "status" : "alert")).not.toBeInTheDocument();
  });
});
